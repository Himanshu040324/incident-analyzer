import numpy as np
import pandas as pd
import pytest

from ttff import ScenarioTTFF, first_flag, probe_logs, q


def table(rows):
    """rows: (scenarioId, scenarioType, label, second)"""
    return pd.DataFrame(
        [{"scenarioId": s, "scenarioType": t, "label": l, "timestamp": f"2026-01-01T00:{sec // 60:02d}:{sec % 60:02d}.000Z"} for s, t, l, sec in rows]
    )


DF = table(
    [
        # incident scenario: noise before, incident rows at 10, 12, 20
        ("a", "outage_cascade", 0, 5),
        ("a", "outage_cascade", 1, 10),
        ("a", "outage_cascade", 1, 12),
        ("a", "outage_cascade", 0, 15),
        ("a", "outage_cascade", 1, 20),
        # noise-only scenarios
        ("n1", "quiet", 0, 1),
        ("n1", "quiet", 0, 2),
        ("n2", "noisy_service", 0, 3),
    ]
)


def test_ttff_counts_from_the_first_incident_row_to_the_first_flagged_incident_row():
    st = ScenarioTTFF(DF)
    scores = np.array([0.9, 0.1, 0.2, 0.9, 0.8, 0, 0, 0])  # noise rows flagged early must not count
    assert st.per_scenario(scores, 0.5)[0]["ttff"] == pytest.approx(10.0)


def test_never_flagged_incident_is_missed_and_counts_as_infinite():
    st = ScenarioTTFF(DF)
    r = st.at(np.zeros(len(DF)), 0.5)
    assert r["missed"] == 1 and np.isinf(r["ttff_p95_s"])


def test_false_page_rate_is_the_share_of_noise_scenarios_with_any_flag():
    st = ScenarioTTFF(DF)
    scores = np.array([0, 1, 1, 0, 1, 0, 0.9, 0])
    assert st.at(scores, 0.5)["false_page_rate"] == 0.5


def test_sweep_matches_the_one_threshold_summary():
    rng = np.random.default_rng(0)
    scores = rng.random(len(DF))
    st = ScenarioTTFF(DF)
    thr = np.array([0.1, 0.4, 0.7, 0.95])
    sw = st.sweep(scores, thr)
    for j, t in enumerate(thr):
        one = st.at(scores, t)
        assert sw["false_page_rate"][j] == pytest.approx(one["false_page_rate"])
        assert sw["precision"][j] == pytest.approx(one["row_precision"], abs=1e-4)
        assert round(sw["p95"][j], 1) == one["ttff_p95_s"]


def test_nearest_rank_quantile_keeps_misses_infinite():
    assert np.isinf(q([1, 2, np.inf], 0.95))
    assert q([1, 2, 3, 4], 0.5) == 2


def test_probe_is_deterministic_and_fails_only_after_the_warmup():
    a, b = probe_logs(10, 5, 1.0, seed=3), probe_logs(10, 5, 1.0, seed=3)
    assert a == b
    from features import _parse_ms

    t0 = _parse_ms(a[0]["timestamp"])
    assert all(lg["level"] == "INFO" for lg in a if _parse_ms(lg["timestamp"]) - t0 < 10_000)
    assert all(lg["level"] == "ERROR" for lg in a if _parse_ms(lg["timestamp"]) - t0 >= 10_000)


def test_first_flag_returns_the_seconds_of_the_first_flagged_row():
    rows = pd.DataFrame({"secs": [0.5, 1.5, 2.5]})
    assert first_flag(rows, [False, True, True]) == 1.5
    assert np.isinf(first_flag(rows, [False, False, False]))


# ---- train.py helpers --------------------------------------------------------------------------

def test_early_weights_mark_only_the_first_seconds_of_each_incident():
    from train import early_weights

    w = early_weights(DF, early_s=2.0, weight=5.0)
    assert list(w) == [1, 5, 5, 1, 1, 1, 1, 1]  # incident rows at +0 s and +2 s; +10 s is not early
    assert (early_weights(DF, 2.0, 1.0) == 1).all()


def test_operating_point_respects_the_caps_and_prefers_low_p95():
    from train import best_operating_point

    st = ScenarioTTFF(DF)
    # flagging everything pages both noise scenarios; a high threshold keeps noise quiet
    scores = np.array([0.2, 0.9, 0.9, 0.2, 0.9, 0.3, 0.3, 0.3])
    thr, met, at = best_operating_point(st, scores, min_precision=0.9, max_false_page=0.0)
    assert met and 0.3 < thr <= 0.9 and at["false_page_rate"] == 0 and at["p95"] == 0
