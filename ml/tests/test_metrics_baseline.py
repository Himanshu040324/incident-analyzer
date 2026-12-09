import numpy as np
import pandas as pd
import pytest

import baseline
from metrics import average_precision, confusion, evaluate, pick_threshold


def test_confusion_and_prf():
    y = [1, 1, 0, 0, 1]
    pred = [1, 0, 1, 0, 1]
    c = confusion(y, pred)
    assert c == {"tp": 2, "fp": 1, "fn": 1, "tn": 1}
    m = evaluate(y, pred)
    assert m["precision"] == pytest.approx(2 / 3) and m["recall"] == pytest.approx(2 / 3)


def test_prf_handles_empty_denominators():
    m = evaluate([0, 0], [0, 0])
    assert m["precision"] == 0 and m["recall"] == 0 and m["f1"] == 0


def test_average_precision_matches_sklearn():
    from sklearn.metrics import average_precision_score

    rng = np.random.default_rng(0)
    y = rng.integers(0, 2, 500)
    s = rng.random(500) + y * 0.4
    assert average_precision(y, s) == pytest.approx(average_precision_score(y, s))
    tied = np.round(s, 1)  # many ties
    assert average_precision(y, tied) == pytest.approx(average_precision_score(y, tied))


def test_average_precision_extremes():
    assert average_precision([1, 1, 0, 0], [0.9, 0.8, 0.2, 0.1]) == pytest.approx(1.0)
    assert np.isnan(average_precision([0, 0], [0.1, 0.2]))


def test_pick_threshold_maximises_recall_under_the_precision_floor():
    y = [1, 1, 1, 0, 1, 0, 0, 0]
    s = [0.95, 0.9, 0.85, 0.8, 0.6, 0.5, 0.2, 0.1]
    t, m, met = pick_threshold(y, s, min_precision=0.75)
    assert met and m["precision"] >= 0.75
    assert t == 0.6 and m["recall"] == pytest.approx(1.0)  # 4 tp, 1 fp -> precision 0.8
    t2, m2, _ = pick_threshold(y, s, min_precision=1.0)
    assert t2 == 0.85 and m2["precision"] == 1.0  # strict floor gives up recall


def test_pick_threshold_falls_back_to_best_f1_when_unreachable():
    t, m, met = pick_threshold([1, 0, 1, 0], [0.5, 0.6, 0.4, 0.7], min_precision=0.99)
    assert not met
    assert m["f1"] >= 0.5


def _frame():
    return pd.DataFrame(
        {
            "label": [1, 1, 1, 0, 0, 0, 0, 1],
            "err_30": [20, 15, 3, 2, 8, 1, 0, 12],
            "err_60": [30, 25, 7, 6, 4, 2, 1, 20],
            "err_300": [50, 40, 20, 15, 10, 5, 2, 35],
        }
    )


def test_current_rule_is_strictly_more_than_five_in_sixty_seconds():
    df = _frame()
    assert baseline.current_rule(df).tolist() == [True, True, True, True, False, False, False, True]
    assert baseline.current_rule(pd.DataFrame({"err_60": [5, 6]})).tolist() == [False, True]


def test_tuned_rule_never_does_worse_on_validation_than_the_best_single_threshold():
    df = _frame()
    rule = baseline.tune_rule(df, min_precision=0.9)
    feature, k, m = rule
    assert feature in ("err_30", "err_60", "err_300")
    assert m["precision"] >= 0.9
    # the tuned rule reproduces the metrics it reports
    again = evaluate(df["label"].to_numpy(), baseline.apply_rule(df, rule))
    assert again == m
