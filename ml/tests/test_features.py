import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from features import ALL_FEATURES, NUMERIC_FEATURES, FeatureExtractor, iter_scenario_rows, normalize_message

T0 = datetime(2026, 1, 1, tzinfo=timezone.utc)


def log(sec, service="svc", level="ERROR", message="boom", trace="t", scenario="s"):
    ts = (T0 + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")
    return {"service": service, "level": level, "message": message, "timestamp": ts, "traceId": trace, "scenarioId": scenario, "scenarioType": "x", "label": "noise" if level in ("ERROR", "CRITICAL") else None}


def run(logs):
    ex = FeatureExtractor()
    return [f for f in (ex.update(l) for l in logs) if f is not None]


def test_normalizer_matches_the_node_implementation():
    golden = json.loads((Path(__file__).parent / "normalize_golden.json").read_text(encoding="utf8"))
    for raw, expected in golden:
        assert normalize_message(raw) == expected, raw


def test_only_errors_produce_rows():
    rows = run([log(0, level="INFO"), log(1, level="WARN"), log(2), log(3, level="CRITICAL")])
    assert len(rows) == 2
    assert rows[1]["level_critical"] == 1.0 and rows[0]["level_critical"] == 0.0


def test_every_row_has_every_feature_exactly():
    (row,) = run([log(0)])
    assert set(row) == set(ALL_FEATURES)
    assert len(ALL_FEATURES) == len(set(ALL_FEATURES))


def test_counts_include_the_current_error_and_are_per_service():
    rows = run([log(0, service="a"), log(1, service="a"), log(2, service="b"), log(3, service="a")])
    assert [r["err_60"] for r in rows] == [1, 2, 1, 3]


def test_window_boundary_is_inclusive_like_the_detector():
    # an error exactly 60 s old still counts, 60.001 s does not
    rows = run([log(0), log(60)])
    assert rows[1]["err_60"] == 2
    ex = FeatureExtractor()
    ex.update(log(0))
    late = log(60)
    late["timestamp"] = (T0 + timedelta(seconds=60, milliseconds=1)).isoformat().replace("+00:00", "Z")
    assert ex.update(late)["err_60"] == 1
    assert ex.update(log(61))["err_300"] == 3  # the longer window still has them all


def test_causal_future_logs_never_change_earlier_rows():
    logs = [log(i * 3, message=f"m{i % 3}") for i in range(40)] + [log(200, level="WARN"), log(210)]
    full = run(logs)
    for cut in (1, 7, 25):
        assert run(logs[:cut]) == full[:cut]


def test_features_do_not_depend_on_other_rows_after_them_in_other_services():
    base = [log(0, service="a"), log(5, service="a")]
    noisy_future = base + [log(6, service="b"), log(7, service="a", level="INFO")]
    assert run(base) == run(noisy_future)[:2]


def test_rate_and_ratios():
    logs = [log(0, level="INFO"), log(1, level="WARN"), log(2, level="WARN"), log(3)]
    (row,) = run(logs)
    assert row["err_rate_30"] == pytest.approx(1 / 4)
    assert row["warn_to_err_30"] == pytest.approx(2)


def test_rate_change_compares_with_the_previous_minute():
    prev = [log(10 + i) for i in range(4)]  # 4 errors in the minute before
    now = [log(80 + i) for i in range(2)]
    rows = run(prev + now)
    assert rows[-1]["err_prev_60"] == 4
    assert rows[-1]["rate_change_60"] == pytest.approx((2 - 4) / 5)


def test_message_features_use_the_normalised_text():
    rows = run([log(0, message="timeout after 100ms"), log(10, message="timeout after 250ms"), log(20, message="other")])
    assert rows[1]["msg_count_300"] == 2  # numbers do not make a new message
    assert rows[1]["secs_since_msg"] == pytest.approx(10)
    assert rows[0]["secs_since_msg"] == 3600  # never seen before
    assert rows[2]["distinct_msgs_300"] == 2
    assert rows[2]["msg_share_300"] == pytest.approx(1 / 3)


def test_trace_features_count_services_in_the_same_trace_so_far():
    rows = run([log(0, service="pay", trace="T"), log(1, service="order", trace="T"), log(2, service="gw", trace="T"), log(3, service="gw", trace="U")])
    assert [r["trace_err_services"] for r in rows] == [1, 2, 3, 1]
    assert [r["trace_err_count"] for r in rows] == [1, 2, 3, 1]


def test_cascade_flag_and_text_buckets():
    rows = run([log(0, message="Upstream payment-service failed"), log(1, message="Disk full")])
    assert rows[0]["is_cascade_msg"] == 1.0 and rows[1]["is_cascade_msg"] == 0.0
    assert sum(rows[1][f"tok_{i}"] for i in range(32)) == pytest.approx(1.0)


def test_text_hash_is_stable_across_processes():
    (row,) = run([log(0, message="Disk full")])
    # crc32 is deterministic; python's builtin hash() is salted and would fail this
    assert row["tok_%d" % (__import__("zlib").crc32(b"disk") % 32)] > 0


def test_scenarios_do_not_share_history():
    lines = [json.dumps(l) for l in [log(0, scenario="a"), log(1, scenario="a"), log(2, scenario="b")]]
    rows = [f for _, f in iter_scenario_rows(lines)]
    assert [r["err_60"] for r in rows] == [1, 2, 1]


def test_numeric_features_have_no_nans_or_negative_counts():
    logs = [log(i, level=("WARN" if i % 5 == 0 else "ERROR"), message=f"m{i%4}") for i in range(300)]
    for row in run(logs):
        for k in NUMERIC_FEATURES:
            assert row[k] == row[k], k  # not NaN
        assert row["err_30"] >= 0 and row["err_prev_60"] >= 0


def test_baseline_rate_uses_the_services_own_history_from_its_first_log():
    # first log (INFO) at t=0; errors at 120 s and 180 s -> 2 errors over 3 minutes
    rows = run([log(0, level="INFO"), log(120), log(180)])
    assert rows[-1]["base_rate_per_min"] == pytest.approx(2 / 3)
    assert rows[-1]["rate_vs_base"] == pytest.approx(rows[-1]["err_60"] / (2 / 3 + 0.5))


def test_trace_services_counts_distinct_services_but_trace_count_counts_errors():
    rows = run([log(0, service="a", trace="T"), log(1, service="a", trace="T"), log(2, service="b", trace="T")])
    assert [r["trace_err_services"] for r in rows] == [1, 1, 2]
    assert [r["trace_err_count"] for r in rows] == [1, 2, 3]


# ---- schema 2: cold-start features ---------------------------------------------------------

def test_short_windows_count_errors_and_error_share_in_the_last_5_and_10_s():
    logs = [log(0, level="INFO"), log(1, level="INFO"), log(2), log(6), log(9, level="INFO"), log(10)]
    last = run(logs)[-1]  # at t=10: window [5,10] has errors at 6,10 and INFO at 9; [0,10] has everything
    assert last["err_5"] == 2 and last["err_rate_5"] == pytest.approx(2 / 3)
    assert last["err_10"] == 3 and last["err_rate_10"] == pytest.approx(3 / 6)


def test_short_windows_are_per_service():
    rows = run([log(0, service="a"), log(1, service="a"), log(2, service="b")])
    assert rows[-1]["err_5"] == 1 and rows[-1]["err_rate_5"] == 1.0


def test_history_s_counts_from_the_services_first_log_and_is_capped():
    rows = run([log(0, level="INFO"), log(42), log(10_000)])
    assert rows[0]["history_s"] == 42
    assert rows[1]["history_s"] == 300  # capped: training never sees longer histories


def test_schema_1_features_are_still_the_first_columns_in_the_same_order():
    from features import COLD_START_FEATURES, NUMERIC_FEATURES_V1

    assert NUMERIC_FEATURES[: len(NUMERIC_FEATURES_V1)] == NUMERIC_FEATURES_V1
    assert NUMERIC_FEATURES[len(NUMERIC_FEATURES_V1) :] == COLD_START_FEATURES
