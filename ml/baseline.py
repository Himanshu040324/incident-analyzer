"""Rule baselines the model has to beat.

1. CURRENT RULE: what the detector does today, per error: more than 5 errors from this
   service in the last 60 s.
2. TUNED RULE: the best single "errors in the last w seconds > k" rule, with w and k chosen on
   the validation split. This is the fair opponent: it shows what a better-tuned threshold
   alone can do, so a model that only beats the untuned rule has not shown much.
"""
from __future__ import annotations

import numpy as np

from metrics import evaluate

CURRENT_RULE = ("err_60", 5)


def current_rule(df) -> np.ndarray:
    feature, k = CURRENT_RULE
    return (df[feature] > k).to_numpy()


def tune_rule(val_df, windows=("err_30", "err_60", "err_300"), min_precision=0.90):
    """Best (feature, k) on validation: highest recall with precision >= min_precision, else best F1."""
    y = val_df["label"].to_numpy()
    best = None
    fallback = None
    for feature in windows:
        values = val_df[feature].to_numpy()
        for k in np.unique(values):
            m = evaluate(y, values > k)
            cand = (feature, float(k), m)
            if fallback is None or m["f1"] > fallback[2]["f1"]:
                fallback = cand
            if m["precision"] >= min_precision and (best is None or m["recall"] > best[2]["recall"]):
                best = cand
    return best or fallback


def apply_rule(df, rule) -> np.ndarray:
    feature, k, _ = rule
    return (df[feature] > k).to_numpy()
