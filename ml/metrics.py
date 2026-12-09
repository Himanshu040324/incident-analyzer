"""Metrics and threshold selection. Pure numpy; no model code here."""
from __future__ import annotations

import numpy as np


def confusion(y, pred) -> dict:
    y = np.asarray(y).astype(bool)
    pred = np.asarray(pred).astype(bool)
    return {
        "tp": int((y & pred).sum()),
        "fp": int((~y & pred).sum()),
        "fn": int((y & ~pred).sum()),
        "tn": int((~y & ~pred).sum()),
    }


def prf(c: dict) -> dict:
    p = c["tp"] / (c["tp"] + c["fp"]) if c["tp"] + c["fp"] else 0.0
    r = c["tp"] / (c["tp"] + c["fn"]) if c["tp"] + c["fn"] else 0.0
    f1 = 2 * p * r / (p + r) if p + r else 0.0
    return {"precision": p, "recall": r, "f1": f1}


def evaluate(y, pred) -> dict:
    c = confusion(y, pred)
    return {**prf(c), **c}


def average_precision(y, score) -> float:
    """Area under the precision-recall curve (step-wise, as sklearn's average_precision_score)."""
    y = np.asarray(y).astype(bool)
    score = np.asarray(score, dtype=float)
    if y.sum() == 0:
        return float("nan")
    order = np.argsort(-score, kind="stable")
    y = y[order]
    score = score[order]
    # collapse ties: only cut where the score changes
    distinct = np.r_[np.where(np.diff(score))[0], len(y) - 1]
    tp = np.cumsum(y)[distinct]
    fp = (distinct + 1) - tp
    precision = tp / (tp + fp)
    recall = tp / y.sum()
    return float(np.sum(np.diff(np.r_[0.0, recall]) * precision))


def pick_threshold(y, score, min_precision: float = 0.90):
    """Highest-recall threshold whose precision is at least `min_precision` (predict score >= t).

    For paging, a false alarm costs trust, so precision is the constraint and recall is what
    we maximise. Returns (threshold, achieved, met) where `met` is False when no threshold
    reaches the precision target; then the best-F1 threshold is used instead.
    """
    y = np.asarray(y).astype(bool)
    score = np.asarray(score, dtype=float)
    candidates = np.unique(score)
    best = None
    best_f1 = (None, -1.0)
    for t in candidates:
        m = evaluate(y, score >= t)
        if m["f1"] > best_f1[1]:
            best_f1 = (float(t), m["f1"])
        if m["precision"] >= min_precision and (best is None or m["recall"] > best[1]["recall"]):
            best = (float(t), m)
    if best is not None:
        return best[0], best[1], True
    t = best_f1[0]
    return t, evaluate(y, score >= t), False
