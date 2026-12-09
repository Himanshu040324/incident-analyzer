from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from features import NUMERIC_FEATURES, NUMERIC_FEATURES_V1, FeatureExtractor
from serving.app import create_app
from serving.scorer import SchemaMismatch, Scorer

MODELS = Path(__file__).resolve().parent.parent / "models"


class FakeModel:
    """Score = share of a feature's value, so tests don't depend on the trained model."""

    def predict_proba(self, X):
        v = np.clip(np.asarray(X["err_60"], dtype=float) / 10.0, 0, 1)
        return np.column_stack([1 - v, v])


def meta(**over):
    m = {
        "modelVersion": "t1",
        "featureSchemaVersion": 2,
        "features": list(NUMERIC_FEATURES),
        "threshold": 0.5,
        "reference": {c: 0.0 for c in NUMERIC_FEATURES},
    }
    m.update(over)
    return m


def log(i, level="ERROR", service="svc", ts=None):
    return {"service": service, "level": level, "message": f"boom {i}", "traceId": f"t{i}", "timestamp": ts or f"2026-01-01T00:00:{i:02d}.000Z"}


def test_non_errors_return_none_and_errors_return_a_prediction():
    s = Scorer(FakeModel(), meta())
    out = s.observe([log(0, "INFO"), log(1, "WARN"), log(2)])
    assert out[0] is None and out[1] is None
    assert out[2]["modelVersion"] == "t1" and 0 <= out[2]["probability"] <= 1


def test_state_carries_over_between_calls():
    s = Scorer(FakeModel(), meta())
    for i in range(7):
        s.observe([log(i)])
    p = s.observe([log(8)])[0]
    assert p["probability"] == pytest.approx(0.8)  # 8 errors in the last 60 s, 8/10
    assert p["label"] is True


def test_same_input_gives_same_output():
    a, b = Scorer(FakeModel(), meta()), Scorer(FakeModel(), meta())
    logs = [log(i, "ERROR" if i % 2 else "INFO") for i in range(20)]
    assert a.observe(logs) == b.observe(logs)


def test_matches_training_feature_extractor_exactly():
    """The service must compute the same features as the code that built the training data."""
    logs = [log(i, "WARN" if i % 3 == 0 else "ERROR") for i in range(30)]
    ref = FeatureExtractor()
    expected = [ref.update(l) for l in logs]
    s = Scorer(FakeModel(), meta())
    captured = []
    orig = s._proba
    s._proba = lambda X: (captured.append(np.array(X)), orig(X))[1]
    s.observe(logs)
    first_call = captured[0]
    rows = [e for e in expected if e is not None]
    for got, want in zip(first_call, rows):
        assert got == pytest.approx([want[c] for c in NUMERIC_FEATURES])


def test_out_of_order_log_is_clamped_not_crashing():
    s = Scorer(FakeModel(), meta())
    s.observe([log(10)])
    out = s.observe([log(5)])  # older than the newest log seen
    assert out[0] is not None and s.stats["clamped"] == 1


def test_top_features_are_the_ones_that_raised_the_score():
    s = Scorer(FakeModel(), meta())
    for i in range(6):
        s.observe([log(i)])
    top = s.observe([log(7)])[0]["topFeatures"]
    assert top and top[0]["feature"] == "err_60" and top[0]["contribution"] > 0
    assert set(top[0]) == {"feature", "value", "normal", "contribution"}


def test_unflagged_errors_skip_the_explanation():
    s = Scorer(FakeModel(), meta())
    p = s.observe([log(0)])[0]  # 1 error -> probability 0.1, below the 0.5 threshold
    assert p["label"] is False and p["topFeatures"] == []


def test_schema_version_mismatch_is_rejected_at_load():
    with pytest.raises(SchemaMismatch):
        Scorer(FakeModel(), meta(featureSchemaVersion=99))


def test_schema_1_model_still_loads_with_its_own_feature_list():
    s = Scorer(FakeModel(), meta(featureSchemaVersion=1, features=list(NUMERIC_FEATURES_V1)))
    assert s.schema == 1 and s.features == list(NUMERIC_FEATURES_V1)
    assert s.observe([log(0)])[0]["probability"] >= 0


def test_schema_1_label_with_schema_2_features_is_rejected():
    with pytest.raises(SchemaMismatch):
        Scorer(FakeModel(), meta(featureSchemaVersion=1, features=list(NUMERIC_FEATURES)))


def test_changed_feature_list_is_rejected_at_load():
    with pytest.raises(SchemaMismatch):
        Scorer(FakeModel(), meta(features=list(NUMERIC_FEATURES)[:-1]))


def test_prune_does_not_change_features():
    """Dropping history older than an hour must not change any value."""
    logs = []
    for i in range(0, 200):
        logs.append({"service": "svc", "level": "ERROR" if i % 4 else "INFO", "message": f"m{i % 5}", "traceId": f"t{i % 17}", "timestamp": f"2026-01-01T{i // 60 + 0:02d}:{i % 60:02d}:00.000Z"})
    # 200 minutes of data: well past the 1 h memory
    a, b = FeatureExtractor(), FeatureExtractor()
    for n, l in enumerate(logs):
        fa = a.update(l)
        fb = b.update(l)
        if n % 10 == 0:
            from features import _parse_ms

            b.prune(int(_parse_ms(l["timestamp"])))
        assert fa == fb


def test_prune_actually_frees_memory():
    e = FeatureExtractor()
    from features import _parse_ms

    for i in range(0, 300):
        e.update({"service": "svc", "level": "ERROR", "message": "m", "traceId": f"t{i}", "timestamp": f"2026-01-01T{i // 60:02d}:{i % 60:02d}:00.000Z"})
    e.prune(int(_parse_ms("2026-01-01T04:59:00.000Z")))
    assert len(e.err["svc"].t) <= 61 and len(e.trace_errors) <= 61 and len(e.msg_times["svc"]) <= 61


# ---- HTTP -------------------------------------------------------------------------------------


def client(**over):
    return TestClient(create_app(Scorer(FakeModel(), meta(**over))))


def test_http_predict_roundtrip():
    c = client()
    r = c.post("/predict", json={"featureSchemaVersion": 2, "logs": [log(0, "INFO"), log(1)]})
    assert r.status_code == 200
    body = r.json()
    assert body["modelVersion"] == "t1" and body["predictions"][0] is None and body["predictions"][1]["probability"] >= 0


def test_http_rejects_schema_mismatch_from_the_caller():
    r = client().post("/predict", json={"featureSchemaVersion": 99, "logs": [log(0)]})
    assert r.status_code == 409


def test_http_schema_check_is_against_the_served_model():
    v1 = TestClient(create_app(Scorer(FakeModel(), meta(featureSchemaVersion=1, features=list(NUMERIC_FEATURES_V1)))))
    assert v1.post("/predict", json={"featureSchemaVersion": 1, "logs": [log(0)]}).status_code == 200
    assert v1.post("/predict", json={"featureSchemaVersion": 2, "logs": [log(0)]}).status_code == 409
    assert v1.get("/healthz").json()["featureSchemaVersion"] == 1
    assert client().post("/predict", json={"featureSchemaVersion": 1, "logs": [log(0)]}).status_code == 409


def test_http_rejects_malformed_log():
    assert client().post("/predict", json={"logs": [{"service": "x"}]}).status_code == 422


def test_http_healthz_reports_model():
    assert client().get("/healthz").json()["modelVersion"] == "t1"


@pytest.mark.skipif(not (MODELS / "model-v1.joblib").exists(), reason="trained model not present")
def test_shipped_model_loads_and_is_schema_compatible():
    s = Scorer.load(MODELS)
    assert s.version == "v1" and s.threshold > 0
    out = s.observe([log(i) for i in range(10)])
    assert all(0 <= p["probability"] <= 1 for p in out)


# ---- warm-up (chunk 16b) ------------------------------------------------------------------------

def test_warm_up_leaves_live_state_and_stats_untouched():
    warmed, fresh = Scorer(FakeModel(), meta()), Scorer(FakeModel(), meta())
    assert warmed.warm_up() >= 0
    assert warmed.stats == {"logs": 0, "scored": 0, "flagged": 0, "clamped": 0}
    assert dict(warmed.extractor.first_seen) == {}
    stream = [log(i) for i in range(12)]
    assert warmed.observe(stream) == fresh.observe(stream)


def test_warm_up_does_not_move_the_clock_used_for_clamping():
    s = Scorer(FakeModel(), meta())
    s.warm_up()
    s.observe([log(5)])
    assert s.stats["clamped"] == 0


def test_app_warms_the_model_before_serving():
    with TestClient(create_app(Scorer(FakeModel(), meta()))) as c:  # 'with' runs the lifespan
        h = c.get("/healthz").json()
        assert h["warmupMs"] is not None and h["warmupMs"] >= 0
        assert c.get("/stats").json()["logs"] == 0


@pytest.mark.skipif(not (MODELS / "model-v1.joblib").exists(), reason="trained model not present")
def test_native_libraries_run_single_threaded_after_the_model_is_loaded():
    """Plan item 33: one thread per CPU per call made the service slow and CPU-hungry under load."""
    import threading

    from threadpoolctl import threadpool_info

    with TestClient(create_app()) as c:  # no scorer given: the lifespan loads the real model
        assert c.get("/healthz").json()["nativeThreads"] == 1
        # and on a thread that the app never touched, scoring through /predict limits that thread too
        seen = {}

        def worker():
            from serving import app as app_module

            app_module._limit_this_thread()
            seen["threads"] = max(i["num_threads"] for i in threadpool_info())

        t = threading.Thread(target=worker)
        t.start()
        t.join()
        assert seen["threads"] == 1


def test_startup_objects_are_frozen_out_of_the_garbage_collector():
    """Plan item 33: a full collection re-scanning the model and imports stalled requests for seconds."""
    import gc

    with TestClient(create_app(Scorer(FakeModel(), meta()))) as c:
        frozen = c.get("/healthz").json()["gcFrozen"]
        assert frozen == gc.get_freeze_count() and frozen > 1000
    gc.unfreeze()  # leave the test process as it was
