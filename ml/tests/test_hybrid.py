"""Hybrid detector simulation (plan section 7, chunk H1): hand-made event sequences."""
import numpy as np
import pandas as pd

from ttff import (
    PAGED_CONFIRMED,
    PAGED_CONTINUING,
    PAGED_ESCALATED,
    PAGED_ML_UNAVAILABLE,
    Hybrid,
    dataset_hybrid,
)


def run(events, tau=0.5, hold_s=10, available=None):
    """events: (time_s, group, rule_fires, probability)"""
    t, g, r, p = zip(*events)
    flags, reason, counters = Hybrid(t, g, r).run(p, tau, hold_s, available)
    return list(flags), list(reason), counters


def test_rule_fires_and_model_agrees_pages_at_once():
    flags, reason, _ = run([(0, "a", True, 0.9)])
    assert flags == [True] and reason == [PAGED_CONFIRMED]


def test_rule_quiet_never_pages_even_if_model_is_sure():
    flags, _, _ = run([(0, "a", False, 0.99), (1, "a", False, 0.99)])
    assert flags == [False, False]


def test_hold_then_a_later_row_confirms():
    flags, reason, c = run([(0, "a", True, 0.1), (2, "a", True, 0.2), (3, "a", True, 0.8)])
    assert flags == [False, False, True]
    assert reason[2] == PAGED_CONFIRMED and c["held"] == 1 and c["escalated"] == 0


def test_hold_escalates_at_the_first_row_hold_s_after_the_hold_began():
    ev = [(100, "a", True, 0.1), (105, "a", True, 0.1), (109.9, "a", True, 0.1), (110, "a", True, 0.1)]
    flags, reason, c = run(ev, hold_s=10)
    assert flags == [False, False, False, True]
    assert reason[3] == PAGED_ESCALATED and c["escalated"] == 1


def test_escalation_is_judged_on_the_next_error_row_not_on_a_timer():
    flags, _, _ = run([(0, "a", True, 0.1), (25, "a", True, 0.1)], hold_s=10)
    assert flags == [False, True]  # nothing in between could page


def test_burst_that_ends_during_the_hold_is_suppressed_and_the_next_burst_starts_a_new_hold():
    ev = [(0, "a", True, 0.1), (5, "a", True, 0.1), (8, "a", False, 0.1), (9, "a", True, 0.1), (15, "a", True, 0.1)]
    flags, _, c = run(ev, hold_s=10)
    assert flags == [False] * 5  # the hold restarted at 9 s, so 15 s is only 6 s in
    assert c["suppressed"] == 1 and c["held"] == 2


def test_after_a_page_the_rest_of_the_burst_stays_flagged_and_a_new_burst_needs_a_new_decision():
    ev = [(0, "a", True, 0.9), (1, "a", True, 0.0), (2, "a", False, 0.0), (3, "a", True, 0.0)]
    flags, reason, _ = run(ev)
    assert flags == [True, True, False, False]
    assert reason[1] == PAGED_CONTINUING


def test_fail_open_when_the_model_has_no_answer():
    flags, reason, _ = run([(0, "a", True, 0.0)], available=[False])
    assert flags == [True] and reason == [PAGED_ML_UNAVAILABLE]


def test_services_hold_independently_and_rows_are_taken_in_time_order():
    # given out of order: b's sure row must not page a, a's hold must not delay b
    ev = [(12, "a", True, 0.1), (0, "a", True, 0.1), (1, "b", True, 0.9), (5, "a", True, 0.1)]
    flags, _, _ = run(ev, hold_s=10)
    assert flags == [True, False, True, False]  # a escalates at 12 s (hold began at 0 s)


def test_tau_zero_is_exactly_the_rule():
    rng = np.random.default_rng(0)
    t = np.sort(rng.uniform(0, 300, 500))
    g = rng.choice(["a", "b", "c"], 500)
    rule = rng.random(500) < 0.6
    flags, _, _ = Hybrid(t, g, rule).run(rng.random(500), 0.0, 30)
    assert (flags == rule).all()


def test_dataset_groups_by_scenario_and_service():
    df = pd.DataFrame(
        {
            "scenarioId": ["s1", "s1", "s2"],
            "service": ["x", "x", "x"],
            "timestamp": ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:20.000Z", "2026-01-01T00:00:21.000Z"],
            "err_60": [6, 7, 6],
        }
    )
    flags, _, _ = dataset_hybrid(df).run([0.1, 0.1, 0.1], 0.5, 15)
    # s1: held at 0 s, escalated at 20 s; s2 is another scenario, so its hold only just began
    assert list(flags) == [False, True, False]
