"""Time to first flag (TTFF): how soon after an outage starts does a detector page?

Per-row precision/recall count every row of a burst, so a detector that flags an outage 30 s
late still scores well. These metrics look at what a person on call sees instead.

    python ttff.py [--model v1] [--data data] [--split test]

Three measures:

1. Scenario TTFF. For every incident scenario of a split: seconds from its first incident row
   (the outage's first real error) to the first FLAGGED incident row. A flag on some other
   service's routine noise during the outage does not count as detecting it. "missed" = never.
2. False-page rate. Share of noise-only scenarios (bursts, deploys, noisy services, quiet)
   with at least one flagged row: each of those would have paged someone for nothing.
3. Synthetic grid. One service serves healthy traffic for a warm-up, then a share of its
   requests fail for 40 s. Warm-up x request rate x failure share; 0 s warm-up is a service
   (or ML process) that has just started. Median over a few seeds per cell.

Medians and p95 use the nearest-rank method, so a "missed" (infinite) TTFF counts fully.
The rule is the detector's current one: more than 5 errors from the service in 60 s.
"""
from __future__ import annotations

import argparse
import json
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

from features import FeatureExtractor

HERE = Path(__file__).parent
NOISE_TYPES = ("self_resolving_burst", "deploy_spike", "noisy_service", "quiet")
GRID_WARMUP_S = (0, 10, 60, 300)
GRID_RPS = (1, 7, 20)
GRID_FAIL_SHARE = (1.0, 0.3)
GRID_OUTAGE_S = 40
GRID_SEEDS = 5


def q(values, p):
    """Nearest-rank quantile; inf (missed) stays inf instead of turning into nan."""
    v = np.sort(np.asarray(values, dtype=float))
    if not len(v):
        return float("nan")
    return float(v[min(len(v) - 1, max(0, int(np.ceil(p * len(v))) - 1))])


def rule_flags(df) -> np.ndarray:
    return (df["err_60"] > 5).to_numpy()


class ScenarioTTFF:
    """Precomputes per-scenario structure once, then scores any (scores, threshold) quickly.

    df: a features table (build_features.py output) with scenarioId, scenarioType, label, timestamp.
    """

    def __init__(self, df: pd.DataFrame):
        # seconds as float; independent of the datetime unit pandas picks when parsing
        t = (pd.to_datetime(df["timestamp"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds().to_numpy() * 1000
        sid = df["scenarioId"].to_numpy()
        label = df["label"].to_numpy().astype(bool)
        stype = df["scenarioType"].to_numpy()
        self.n = len(df)
        self.label = label
        self.incidents = []  # (scenarioId, type, row indices sorted by time, seconds since outage start)
        self.noise = []  # (scenarioId, type, row indices)
        for s in pd.unique(sid):
            rows = np.flatnonzero(sid == s)
            inc = rows[label[rows]]
            if len(inc):
                inc = inc[np.argsort(t[inc], kind="stable")]
                self.incidents.append((s, stype[rows[0]], inc, (t[inc] - t[inc[0]]) / 1000.0))
            elif stype[rows[0]] in NOISE_TYPES:
                self.noise.append((s, stype[rows[0]], rows))

    def per_scenario(self, scores, thr) -> list[dict]:
        scores = np.asarray(scores, dtype=float)
        out = []
        for s, typ, rows, secs in self.incidents:
            pm = np.maximum.accumulate(scores[rows])
            i = int(np.searchsorted(pm, thr, side="left"))
            out.append({"scenarioId": s, "type": typ, "ttff": float(secs[i]) if i < len(rows) else float("inf")})
        return out

    def sweep(self, scores, thresholds) -> dict:
        """Vectorised over thresholds (for model selection): arrays of p95/median TTFF,
        false-page rate and row precision, one entry per threshold."""
        scores = np.asarray(scores, dtype=float)
        thresholds = np.asarray(thresholds, dtype=float)
        ttff = np.full((len(self.incidents), len(thresholds)), np.inf)
        for k, (_, _, rows, secs) in enumerate(self.incidents):
            pm = np.maximum.accumulate(scores[rows])
            i = np.searchsorted(pm, thresholds, side="left")
            hit = i < len(rows)
            ttff[k, hit] = secs[i[hit]]
        noise_max = np.array([scores[rows].max() for _, _, rows in self.noise]) if self.noise else np.zeros(0)
        pages = (noise_max[:, None] >= thresholds[None, :]).mean(axis=0) if len(noise_max) else np.zeros(len(thresholds))
        order = np.argsort(-scores, kind="stable")
        s_sorted, tp_cum = scores[order], np.cumsum(self.label[order])
        n_flag = len(scores) - np.searchsorted(s_sorted[::-1], thresholds, side="left")  # rows with score >= thr
        tp = np.where(n_flag > 0, tp_cum[np.maximum(n_flag - 1, 0)], 0)
        precision = np.where(n_flag > 0, tp / np.maximum(n_flag, 1), 0.0)
        return {
            "p95": np.array([q(ttff[:, j], 0.95) for j in range(len(thresholds))]),
            "median": np.array([q(ttff[:, j], 0.5) for j in range(len(thresholds))]),
            "false_page_rate": pages,
            "precision": precision,
            "recall": tp / max(int(self.label.sum()), 1),
        }

    def at(self, scores, thr) -> dict:
        """Summary for 'flag when score >= thr'. For a boolean detector pass scores=flags, thr=1."""
        scores = np.asarray(scores, dtype=float)
        per = self.per_scenario(scores, thr)
        ttff = [p["ttff"] for p in per]
        pages = [bool((scores[rows] >= thr).any()) for _, _, rows in self.noise]
        flagged = scores >= thr
        tp = int((flagged & self.label).sum())
        fp = int((flagged & ~self.label).sum())
        types = sorted({p["type"] for p in per})
        return {
            "incident_scenarios": len(per),
            "ttff_median_s": round(q(ttff, 0.5), 1),
            "ttff_p95_s": round(q(ttff, 0.95), 1),
            "missed": int(sum(np.isinf(ttff))),
            "noise_scenarios": len(pages),
            "false_page_rate": round(float(np.mean(pages)) if pages else 0.0, 3),
            "row_precision": round(tp / (tp + fp), 4) if tp + fp else 0.0,
            "row_recall": round(tp / int(self.label.sum()), 4) if self.label.any() else 0.0,
            "per_type": {
                ty: {"median_s": round(q([p["ttff"] for p in per if p["type"] == ty], 0.5), 1), "p95_s": round(q([p["ttff"] for p in per if p["type"] == ty], 0.95), 1)}
                for ty in types
            },
        }


# ---------- hybrid detector (plan section 7) ------------------------------------------------

# Why a row was paged by the hybrid detector (0 = not paged)
PAGED_CONFIRMED, PAGED_ESCALATED, PAGED_ML_UNAVAILABLE, PAGED_CONTINUING = 1, 2, 3, 4


class Hybrid:
    """The rule decides THAT something is wrong; the model only decides whether to WAIT, for at most hold_s.

    Per group (one service; in the datasets one service of one scenario), rows in time order. When the rule
    fires on a row:
      - the group already paged in this burst       -> flagged (the page is already out)
      - the model has no answer (available False)    -> page now (fail open)
      - probability >= tau                           -> page now ("confirmed")
      - otherwise hold: no page. The hold starts at the first such row; a later row of the same burst pages
        as soon as it scores >= tau, or once it is hold_s or more after the hold began ("escalated").
    A row where the rule does not fire ends the burst: a hold ends without a page (suppressed) and a paged
    group may page again on its next burst. Decisions are only taken on error rows, like the detector.

    times_s: seconds (any origin); groups: hashable per row; rule: bool per row.
    """

    def __init__(self, times_s, groups, rule):
        times_s = np.asarray(times_s, dtype=float)
        self.times = times_s
        self.rule = np.asarray(rule, dtype=bool)
        codes = pd.factorize(pd.Series(list(groups)) if not isinstance(groups, pd.Series) else groups)[0]
        # one array of row indices per group, in time order (stable for equal times)
        order = np.lexsort((np.arange(len(times_s)), times_s, codes))
        bounds = np.flatnonzero(np.diff(codes[order])) + 1
        self.groups = np.split(order, bounds) if len(order) else []

    def run(self, prob, tau, hold_s, available=None):
        """Returns (flags bool array, reason int array, counters dict)."""
        prob = np.asarray(prob, dtype=float)
        n = len(self.times)
        avail = np.ones(n, dtype=bool) if available is None else np.asarray(available, dtype=bool)
        reason = np.zeros(n, dtype=np.int8)
        held = suppressed = escalated = 0
        for rows in self.groups:
            state, hold_start = 0, 0.0  # 0 idle, 1 held, 2 paged
            for i in rows:
                if not self.rule[i]:
                    if state == 1:
                        suppressed += 1
                    state = 0
                    continue
                if state == 2:
                    reason[i] = PAGED_CONTINUING
                elif not avail[i]:
                    reason[i], state = PAGED_ML_UNAVAILABLE, 2
                elif prob[i] >= tau:
                    reason[i], state = PAGED_CONFIRMED, 2
                else:
                    if state == 0:
                        state, hold_start = 1, self.times[i]
                        held += 1
                    if self.times[i] - hold_start >= hold_s:
                        reason[i], state = PAGED_ESCALATED, 2
                        escalated += 1
        return reason > 0, reason, {"held": held, "suppressed": suppressed, "escalated": escalated}


def dataset_hybrid(df: pd.DataFrame) -> Hybrid:
    t = (pd.to_datetime(df["timestamp"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds().to_numpy()
    return Hybrid(t, df["scenarioId"].astype(str) + "|" + df["service"].astype(str), rule_flags(df))


# ---------- synthetic grid ------------------------------------------------------------------

T0 = datetime(2026, 6, 1, tzinfo=timezone.utc)


def _log(t, level, msg, trace):
    ts = (T0 + timedelta(seconds=t)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    return {"service": "payment-service", "level": level, "message": msg, "traceId": trace, "timestamp": ts}


def probe_logs(warmup_s, rps, fail_share, seed):
    """Healthy requests for warmup_s, then fail_share of requests fail for GRID_OUTAGE_S."""
    rng = random.Random(seed)
    logs, t, i = [], 0.0, 0
    while t < warmup_s + GRID_OUTAGE_S:
        failing = t >= warmup_s and rng.random() < fail_share
        logs.append(_log(t, "ERROR" if failing else "INFO", "DB connection timeout after 30s" if failing else "Payment processed", f"r{i}"))
        t += rng.expovariate(rps)
        i += 1
    return logs


def probe_rows(warmup_s, rps, fail_share, seed) -> pd.DataFrame:
    """Feature rows (one per error) of one probe, with 'secs' = seconds since the outage started."""
    fx = FeatureExtractor()
    rows = []
    for lg in probe_logs(warmup_s, rps, fail_share, seed):
        f = fx.update(lg)
        if f is not None:
            secs = (datetime.fromisoformat(lg["timestamp"].replace("Z", "+00:00")) - T0).total_seconds() - warmup_s
            rows.append({**f, "secs": secs})
    return pd.DataFrame(rows)


def grid_cells():
    for w in GRID_WARMUP_S:
        for r in GRID_RPS:
            for fs in GRID_FAIL_SHARE:
                yield w, r, fs


_GRID_CACHE: dict = {}


def grid_rows():
    """All probe feature tables, computed once per process (they do not depend on the model)."""
    if not _GRID_CACHE:
        for w, r, fs in grid_cells():
            _GRID_CACHE[(w, r, fs)] = [probe_rows(w, r, fs, seed) for seed in range(GRID_SEEDS)]
    return _GRID_CACHE


def first_flag(rows: pd.DataFrame, flags) -> float:
    idx = np.flatnonzero(np.asarray(flags))
    return float(rows["secs"].iloc[idx[0]]) if len(idx) else float("inf")


def grid(detector) -> list[dict]:
    """detector(rows_df) -> boolean flags. Returns one dict per cell with the median TTFF over seeds."""
    out = []
    for (w, r, fs), tables in grid_rows().items():
        ttffs = [first_flag(t, detector(t)) if len(t) else float("inf") for t in tables]
        out.append({"warmup_s": w, "rps": r, "fail_share": fs, "ttff_s": round(q(ttffs, 0.5), 1)})
    return out


def grid_summary(cells) -> dict:
    v = [c["ttff_s"] for c in cells]
    return {"cells": len(v), "median_s": round(q(v, 0.5), 1), "p95_s": round(q(v, 0.95), 1), "never": int(sum(np.isinf(v)))}


# ---------- models --------------------------------------------------------------------------

def load_model(version: str):
    meta = json.loads((HERE / "models" / f"model-{version}.json").read_text(encoding="utf8"))
    return joblib.load(HERE / "models" / f"model-{version}.joblib"), meta


def model_scores(model, meta, df) -> np.ndarray:
    return model.predict_proba(df[meta["features"]])[:, 1]


def model_detector(model, meta):
    return lambda rows: model_scores(model, meta, rows) >= meta["threshold"]


def rule_detector(rows):
    return (rows["err_60"] > 5).to_numpy()


def report(version: str, data: Path, split: str) -> dict:
    df = pd.read_csv(data / f"{split}.features.csv.gz")
    st = ScenarioTTFF(df)
    model, meta = load_model(version)
    m_grid = grid(model_detector(model, meta))
    r_grid = grid(rule_detector)
    return {
        "data": str(data),
        "split": split,
        "model": {"version": version, "threshold": meta["threshold"], "scenarios": st.at(model_scores(model, meta, df), meta["threshold"]), "grid": grid_summary(m_grid)},
        "rule": {"scenarios": st.at(rule_flags(df).astype(float), 1.0), "grid": grid_summary(r_grid)},
        "grid_cells": [{**m, "rule_ttff_s": r["ttff_s"]} for m, r in zip(m_grid, r_grid)],
    }


def print_report(rep):
    print(f"\n== {rep['data']} / {rep['split']} ==")
    for who in ("model", "rule"):
        s, g = rep[who]["scenarios"], rep[who]["grid"]
        print(
            f"{who:5s} scenarios: TTFF median {s['ttff_median_s']} s, p95 {s['ttff_p95_s']} s, missed {s['missed']}/{s['incident_scenarios']}, "
            f"false pages {s['false_page_rate']:.0%} of {s['noise_scenarios']}, row P {s['row_precision']} R {s['row_recall']}"
        )
        print(f"{'':5s} grid:      median {g['median_s']} s, p95 {g['p95_s']} s, never {g['never']}/{g['cells']}")
        print(f"{'':5s} per type:  " + ", ".join(f"{k} {v['median_s']}/{v['p95_s']}" for k, v in s["per_type"].items()))
    print(f"\n{'warm-up':>8} {'req/s':>6} {'fail':>5} {'model':>8} {'rule':>8}")
    for c in rep["grid_cells"]:
        print(f"{c['warmup_s']:>6} s {c['rps']:>6} {c['fail_share']:>5.0%} {c['ttff_s']:>7} s {c['rule_ttff_s']:>7} s")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="v1")
    ap.add_argument("--data", default=str(HERE / "data"))
    ap.add_argument("--split", default="test")
    ap.add_argument("--out", help="write the report as JSON here")
    a = ap.parse_args()
    rep = report(a.model, Path(a.data), a.split)
    print_report(rep)
    if a.out:
        Path(a.out).write_text(json.dumps(rep, indent=2), encoding="utf8")
