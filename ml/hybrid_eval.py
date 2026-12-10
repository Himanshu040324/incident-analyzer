"""Chunk H1 (plan section 7): choose and score the hybrid detector offline.

    python hybrid_eval.py [--out reports/hybrid-h1.json]

1. On the VALIDATION split of data_v2 only: for each model (v1, v2), tau and hold H, simulate the hybrid
   detector (ttff.Hybrid) and keep the setting with the lowest false-page rate among those that pass B1
   on validation (median TTFF <= rule + 1 s, p95 <= rule p95 + 5 s, no outage the rule pages left unpaged).
2. Score that one setting once on the test split, the synthetic grid and the fresh seed (data_v2_seed2,
   all splits), next to the rule, v1 and v2 alone.
3. Check the bar fixed before any result: B1 on test and grid, B2 (false pages <= 0.6 x the rule's) on test
   and the fresh seed. Go / no-go.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd

from ttff import (
    HERE,
    Hybrid,
    ScenarioTTFF,
    dataset_hybrid,
    first_flag,
    grid_rows,
    grid_summary,
    load_model,
    model_scores,
    q,
    rule_flags,
)

TAUS = (0.01, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95)
HOLDS = (10, 15, 20, 30, 45, 60)
MODELS = ("v1", "v2")
B1_MEDIAN_SLACK_S, B1_P95_SLACK_S, B2_FACTOR = 1.0, 5.0, 0.6


class Split:
    """One dataset split with everything that does not depend on the hybrid's settings precomputed."""

    def __init__(self, df: pd.DataFrame, models: dict):
        self.df = df
        self.st = ScenarioTTFF(df)
        self.hybrid = dataset_hybrid(df)
        self.rule = rule_flags(df)
        self.scores = {v: model_scores(m, meta, df) for v, (m, meta) in models.items()}
        self.rule_summary = self.st.at(self.rule.astype(float), 1.0)
        self.rule_missed = {p["scenarioId"] for p in self.st.per_scenario(self.rule.astype(float), 1.0) if np.isinf(p["ttff"])}

    def summary(self, flags):
        return self.st.at(np.asarray(flags, dtype=float), 1.0)

    def hybrid_run(self, version, tau, hold):
        flags, _, counters = self.hybrid.run(self.scores[version], tau, hold)
        return flags, counters

    def b1(self, flags):
        s = self.summary(flags)
        missed = {p["scenarioId"] for p in self.st.per_scenario(np.asarray(flags, dtype=float), 1.0) if np.isinf(p["ttff"])}
        r = self.rule_summary
        checks = {
            "median": s["ttff_median_s"] <= r["ttff_median_s"] + B1_MEDIAN_SLACK_S,
            "p95": s["ttff_p95_s"] <= r["ttff_p95_s"] + B1_P95_SLACK_S,
            "none_missed_that_rule_pages": missed <= self.rule_missed,
        }
        return all(checks.values()), checks, s


def grid_eval(detector):
    """detector(rows) -> flags; per cell the median over seeds, as in ttff.grid."""
    cells = []
    for (w, r, fs), tables in grid_rows().items():
        ttffs = [first_flag(t, detector(t)) if len(t) else float("inf") for t in tables]
        cells.append({"warmup_s": w, "rps": r, "fail_share": fs, "ttff_s": round(q(ttffs, 0.5), 1)})
    return cells


def grid_hybrid(model, meta, tau, hold):
    def detect(rows):
        h = Hybrid(rows["secs"].to_numpy(), ["probe"] * len(rows), (rows["err_60"] > 5).to_numpy())
        return h.run(model_scores(model, meta, rows), tau, hold)[0]

    return detect


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(HERE / "data_v2"))
    ap.add_argument("--fresh", default=str(HERE / "data_v2_seed2"))
    ap.add_argument("--out", default=str(HERE / "reports" / "hybrid-h1.json"))
    a = ap.parse_args()
    data, fresh_dir = Path(a.data), Path(a.fresh)

    models = {v: load_model(v) for v in MODELS}

    # ---- 1. select on validation ----
    val = Split(pd.read_csv(data / "val.features.csv.gz"), models)
    candidates = []
    for v in MODELS:
        for tau in sorted(set(TAUS) | {round(models[v][1]["threshold"], 4)}):
            for hold in HOLDS:
                flags, counters = val.hybrid_run(v, tau, hold)
                ok, checks, s = val.b1(flags)
                candidates.append({"model": v, "tau": tau, "hold_s": hold, "b1_val": ok, "b1_checks": checks, "val": s, "counters": counters})
    passing = [c for c in candidates if c["b1_val"]]
    print(f"validation: rule median {val.rule_summary['ttff_median_s']} s, p95 {val.rule_summary['ttff_p95_s']} s, "
          f"false pages {val.rule_summary['false_page_rate']:.0%}; {len(passing)}/{len(candidates)} settings pass B1")
    if not passing:
        best_fp = min(candidates, key=lambda c: c["val"]["false_page_rate"])
        print("no setting passes B1 on validation: NO-GO. Lowest false-page setting was", json.dumps({k: best_fp[k] for k in ("model", "tau", "hold_s")}), best_fp["val"])
        Path(a.out).write_text(json.dumps({"decision": "no-go (nothing passes B1 on validation)", "candidates": candidates}, indent=2, default=str), encoding="utf8")
        return
    chosen = min(passing, key=lambda c: (c["val"]["false_page_rate"], c["val"]["ttff_p95_s"], c["val"]["ttff_median_s"], c["hold_s"]))
    v, tau, hold = chosen["model"], chosen["tau"], chosen["hold_s"]
    print(f"chosen on validation: model {v}, tau {tau}, H {hold} s -> {chosen['val']['false_page_rate']:.0%} false pages, "
          f"median {chosen['val']['ttff_median_s']} s, p95 {chosen['val']['ttff_p95_s']} s")

    # ---- 2. score once: test, grid, fresh seed ----
    test = Split(pd.read_csv(data / "test.features.csv.gz"), models)
    fresh = Split(pd.concat([pd.read_csv(fresh_dir / f"{s}.features.csv.gz") for s in ("train", "val", "test")], ignore_index=True), models)

    def alone(split, ver):
        return split.summary(split.scores[ver] >= models[ver][1]["threshold"])

    out = {"chosen": {"model": v, "tau": tau, "hold_s": hold, "val": chosen["val"]}, "results": {}}
    for name, split in (("test", test), ("fresh_seed2", fresh)):
        flags, counters = split.hybrid_run(v, tau, hold)
        ok, checks, s = split.b1(flags)
        out["results"][name] = {
            "rule": split.rule_summary,
            "v1": alone(split, "v1"),
            "v2": alone(split, "v2"),
            "hybrid": s,
            "hybrid_counters": counters,
            "b1": {"pass": ok, **checks},
            "b2": {"pass": s["false_page_rate"] <= B2_FACTOR * split.rule_summary["false_page_rate"], "limit": round(B2_FACTOR * split.rule_summary["false_page_rate"], 3)},
        }

    model, meta = models[v]
    rule_cells = grid_eval(lambda rows: (rows["err_60"] > 5).to_numpy())
    hyb_cells = grid_eval(grid_hybrid(model, meta, tau, hold))
    rg, hg = grid_summary(rule_cells), grid_summary(hyb_cells)
    grid_unpaged = [h for h, r in zip(hyb_cells, rule_cells) if np.isinf(h["ttff_s"]) and not np.isinf(r["ttff_s"])]
    out["results"]["grid"] = {
        "rule": rg,
        "hybrid": hg,
        "cells": [{**h, "rule_ttff_s": r["ttff_s"]} for h, r in zip(hyb_cells, rule_cells)],
        "b1": {
            "pass": hg["median_s"] <= rg["median_s"] + B1_MEDIAN_SLACK_S and hg["p95_s"] <= rg["p95_s"] + B1_P95_SLACK_S and not grid_unpaged,
            "median": hg["median_s"] <= rg["median_s"] + B1_MEDIAN_SLACK_S,
            "p95": hg["p95_s"] <= rg["p95_s"] + B1_P95_SLACK_S,
            "none_missed_that_rule_pages": not grid_unpaged,
        },
    }

    b1 = out["results"]["test"]["b1"]["pass"] and out["results"]["grid"]["b1"]["pass"]
    b2 = out["results"]["test"]["b2"]["pass"] and out["results"]["fresh_seed2"]["b2"]["pass"]
    out["decision"] = "go" if b1 and b2 else "no-go"
    out["bar"] = {"B1 (test + grid)": b1, "B2 (test + fresh seed)": b2}

    # ---- 3. print ----
    for name in ("test", "fresh_seed2"):
        r = out["results"][name]
        print(f"\n== {name} ==")
        for who in ("rule", "v1", "v2", "hybrid"):
            s = r[who]
            print(f"  {who:6s} TTFF median {s['ttff_median_s']:>5} s  p95 {s['ttff_p95_s']:>6} s  missed {s['missed']:>2}/{s['incident_scenarios']}  "
                  f"false pages {s['false_page_rate']:>5.1%} of {s['noise_scenarios']}  row P {s['row_precision']}")
        print(f"  hybrid counters {r['hybrid_counters']}")
        print(f"  B1 {r['b1']}  B2 {r['b2']}")
    g = out["results"]["grid"]
    print(f"\n== grid ==\n  rule   {g['rule']}\n  hybrid {g['hybrid']}\n  B1 {g['b1']}")
    print(f"\n{'warm-up':>8} {'req/s':>6} {'fail':>5} {'hybrid':>8} {'rule':>8}")
    for c in g["cells"]:
        print(f"{c['warmup_s']:>6} s {c['rps']:>6} {c['fail_share']:>5.0%} {c['ttff_s']:>7} s {c['rule_ttff_s']:>7} s")
    print(f"\nBAR: {out['bar']}  ->  {out['decision'].upper()}")
    out["candidates_on_validation"] = [{k: c[k] for k in ("model", "tau", "hold_s", "b1_val")} | {"fp": c["val"]["false_page_rate"], "median": c["val"]["ttff_median_s"], "p95": c["val"]["ttff_p95_s"]} for c in candidates]
    Path(a.out).write_text(json.dumps(out, indent=2, default=str), encoding="utf8")


if __name__ == "__main__":
    main()
