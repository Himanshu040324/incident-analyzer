"""Train and evaluate the incident classifier.

    python build_features.py && python train.py [--min-precision 0.90] [--extras]

    # v2: cold-start features, early rows weighted up, selected on time to first flag
    python train.py --version v2 --data data_v2 --select ttff --min-precision 0.85 --early-weight 5

Everything is selected on the VALIDATION split; the TEST split is only ever scored, once.
Writes models/model-<version>.{joblib,json} and reports/results.json (v1) or
reports/results-<version>.json.

--select pr_auc (v1): best validation PR-AUC, threshold = highest recall at the precision target.
--select ttff   (v2): every candidate x threshold is scored on validation by what a pager sees
                (ttff.py): among operating points with row precision >= --min-precision and a
                false-page rate on noise scenarios <= --max-false-page-share x the rule's, the
                one with the lowest p95 time to first flag (then median, then recall) wins.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import FunctionTransformer, StandardScaler

import baseline
from features import NUMERIC_FEATURES, NUMERIC_FEATURES_V1, TEXT_FEATURES
from metrics import average_precision, evaluate, pick_threshold
from ttff import ScenarioTTFF, grid, grid_summary, rule_flags

HERE = Path(__file__).parent
INCIDENT_TYPES = ["outage_cascade", "single_service_failure", "slow_burn", "incident_amid_noise"]

GROUPS = {
    "trace (trace_err_*)": ["trace_err_services", "trace_err_count"],
    "message mix (msg_*, distinct_msgs, secs_since_msg)": ["distinct_msgs_300", "msg_count_300", "msg_share_300", "secs_since_msg"],
    "own history (base_rate, rate_vs_base)": ["base_rate_per_min", "rate_vs_base"],
    "system-wide (sys_err_*)": ["sys_err_services_60", "sys_err_share_60"],
    "rate of change (err_prev_60, rate_change_60)": ["err_prev_60", "rate_change_60"],
}


def load(data: Path):
    return {s: pd.read_csv(data / f"{s}.features.csv.gz") for s in ("train", "val", "test")}


def make_lr(C):
    return Pipeline(
        [
            ("log", FunctionTransformer(np.log1p, validate=False)),
            ("scale", StandardScaler()),
            ("clf", LogisticRegression(C=C, class_weight="balanced", max_iter=3000)),
        ]
    )


def make_hgb(max_depth, max_iter):
    return HistGradientBoostingClassifier(
        max_depth=max_depth, max_iter=max_iter, learning_rate=0.1, class_weight="balanced", random_state=0, early_stopping=False
    )


def feature_lists(version):
    """(schema version, numeric columns) a model version is trained on. v1 keeps schema 1."""
    return (1, list(NUMERIC_FEATURES_V1)) if version == "v1" else (2, list(NUMERIC_FEATURES))


def candidates(numeric):
    for fs_name, cols in (("numeric", numeric), ("numeric+text", numeric + TEXT_FEATURES)):
        for C in (0.1, 1.0, 10.0):
            yield f"LogReg C={C} [{fs_name}]", fs_name, cols, lambda C=C: make_lr(C)
        for depth in (3, 5):
            for iters in (100, 250):
                yield f"HistGB depth={depth} iters={iters} [{fs_name}]", fs_name, cols, lambda d=depth, i=iters: make_hgb(d, i)


def early_weights(df, early_s: float, weight: float) -> np.ndarray:
    """Weight `weight` for incident rows in the first `early_s` seconds of their scenario's
    incident (from its first incident row), 1 elsewhere. These are the rows that decide how
    soon a page goes out; per-row training otherwise treats them like row 500 of a burst."""
    if weight == 1.0:
        return np.ones(len(df))
    t = (pd.to_datetime(df["timestamp"], utc=True) - pd.Timestamp(0, tz="UTC")).dt.total_seconds().to_numpy()
    inc = df["label"].to_numpy().astype(bool)
    start = pd.Series(t[inc]).groupby(df["scenarioId"].to_numpy()[inc]).min()
    s0 = df["scenarioId"].map(start).to_numpy(dtype=float)
    early = inc & (t - s0 <= early_s)
    return np.where(early, weight, 1.0)


def fit(build, X, y, w):
    model = build()
    if isinstance(model, Pipeline):
        return model.fit(X, y, clf__sample_weight=w)
    return model.fit(X, y, sample_weight=w)


def best_operating_point(st: ScenarioTTFF, scores, min_precision, max_false_page):
    """Lowest validation p95 TTFF among thresholds meeting the precision and false-page caps.
    If none meets both, the lowest false-page rate among those meeting precision (met=False)."""
    thr = np.unique(np.quantile(scores, np.linspace(0, 1, 401)))
    sw = st.sweep(scores, thr)
    ok_p = sw["precision"] >= min_precision
    ok = ok_p & (sw["false_page_rate"] <= max_false_page + 1e-9)
    met = bool(ok.any())
    pool = np.flatnonzero(ok if met else ok_p)
    if not len(pool):
        pool = np.arange(len(thr))
    key = (lambda j: (sw["p95"][j], sw["median"][j], -sw["recall"][j])) if met else (lambda j: (sw["false_page_rate"][j], sw["p95"][j], -sw["recall"][j]))
    j = min(pool, key=key)
    return float(thr[j]), met, {k: fmt(v[j]) for k, v in sw.items()}


def score(model, df, cols):
    return model.predict_proba(df[cols])[:, 1]


def summarize_rows(df, flagged) -> dict:
    return evaluate(df["label"].to_numpy(), flagged)


def per_type(df, flagged) -> list[dict]:
    out = []
    for t, g in df.groupby("scenarioType"):
        idx = g.index.to_numpy()
        m = evaluate(g["label"].to_numpy(), flagged[idx])
        out.append(
            {
                "type": t,
                "rows": int(len(g)),
                "incident_rows": int(g["label"].sum()),
                "flagged": int(flagged[idx].sum()),
                **{k: m[k] for k in ("tp", "fp", "fn", "tn", "precision", "recall")},
            }
        )
    return out


def fmt(x):
    return round(float(x), 4)


def round_metrics(m):
    return {k: (fmt(v) if isinstance(v, float) else v) for k, v in m.items()}


def build_features_for(data_dir: Path):
    subprocess.run([sys.executable, str(HERE / "build_features.py"), "--data", str(data_dir), "--out", str(data_dir)], check=True, cwd=HERE, capture_output=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=str(HERE / "data"))
    ap.add_argument("--min-precision", type=float, default=0.90)
    ap.add_argument("--extras", action="store_true", help="ablations, leave-one-type-out and a fresh dataset seed")
    ap.add_argument("--version", default="v1", help="model version to write; v1 = schema-1 features")
    ap.add_argument("--select", choices=("pr_auc", "ttff"), default="pr_auc")
    ap.add_argument("--early-s", type=float, default=15.0, help="incident rows this soon after the incident's first row are 'early'")
    ap.add_argument("--early-weight", type=float, default=1.0, help="sample weight of early incident rows (1 = off)")
    ap.add_argument("--max-false-page-share", type=float, default=0.5, help="--select ttff: false-page rate cap as a share of the rule's")
    args = ap.parse_args()
    mp = args.min_precision
    version = args.version
    schema, numeric = feature_lists(version)

    d = load(Path(args.data))
    train, val, test = d["train"], d["val"], d["test"]
    ytr, yva, yte = (x["label"].to_numpy() for x in (train, val, test))
    results = {"schemaVersion": schema, "modelVersion": version, "minPrecision": mp, "data": str(args.data), "select": args.select, "earlyWeight": args.early_weight, "earlyS": args.early_s}
    wtr = early_weights(train, args.early_s, args.early_weight)

    # ---- baselines -------------------------------------------------------------------------
    cur_flag = baseline.current_rule(test)
    rule = baseline.tune_rule(val, min_precision=mp)
    results["baselines"] = {
        "all_incident": round_metrics(evaluate(yte, np.ones(len(test), bool))),
        "current_rule (err_60 > 5)": round_metrics(evaluate(yte, cur_flag)),
        f"tuned_rule ({rule[0]} > {rule[1]:g}, tuned on val)": round_metrics(evaluate(yte, baseline.apply_rule(test, rule))),
    }

    # ---- model selection on validation -------------------------------------------------------
    trials = []
    fitted = {}
    st_val = ScenarioTTFF(val) if args.select == "ttff" else None
    if st_val is not None:
        rule_val = st_val.at(rule_flags(val).astype(float), 1.0)
        fp_cap = args.max_false_page_share * rule_val["false_page_rate"]
        results["rule_on_val"] = {k: rule_val[k] for k in ("ttff_median_s", "ttff_p95_s", "false_page_rate", "row_precision")}
        results["false_page_cap"] = fmt(fp_cap)
    for name, fs_name, cols, build in candidates(numeric):
        model = fit(build, train[cols], ytr, wtr)
        vs = score(model, val, cols)
        ap_val = average_precision(yva, vs)
        trial = {"name": name, "featureSet": fs_name, "val_pr_auc": fmt(ap_val)}
        op = None
        if st_val is not None:
            thr_c, met_c, at_c = best_operating_point(st_val, vs, mp, fp_cap)
            op = (thr_c, met_c, at_c)
            trial.update({"threshold": fmt(thr_c), "constraints_met": met_c, **{f"val_{k}": v for k, v in at_c.items()}})
            print(f"  {name:48s} val PR-AUC {ap_val:.4f}  met={met_c} p95 {at_c['p95']} med {at_c['median']} fp {at_c['false_page_rate']} P {at_c['precision']}")
        else:
            print(f"  {name:48s} val PR-AUC {ap_val:.4f}")
        trials.append(trial)
        fitted[name] = (model, cols, fs_name, ap_val, op)
    results["trials"] = trials

    if st_val is not None:
        def ttff_key(n):
            thr_c, met_c, at_c = fitted[n][4]
            return (not met_c, at_c["p95"] if met_c else at_c["false_page_rate"], at_c["median"], -at_c["recall"], fs_rank(fitted[n][2]))

        def fs_rank(fs):
            return 0 if fs == "numeric" else 1  # ties go to the simpler feature set

        best_name = min(fitted, key=ttff_key)
    else:
        best_name = max(fitted, key=lambda n: fitted[n][3])
    model, cols, fs_name, best_ap, best_op = fitted[best_name]
    # prefer the numeric-only feature set when it is within 0.005 PR-AUC of the best: fewer
    # moving parts, no text-wording shortcut, and a much simpler port to Node.
    if fs_name != "numeric" and st_val is None:
        numeric_best = max((n for n in fitted if fitted[n][2] == "numeric"), key=lambda n: fitted[n][3])
        if best_ap - fitted[numeric_best][3] <= 0.005:
            best_name = numeric_best
            model, cols, fs_name, best_ap, best_op = fitted[best_name]
    results["selected"] = {"name": best_name, "featureSet": fs_name, "val_pr_auc": fmt(best_ap)}
    print(f"selected: {best_name}")

    # ---- operating point (validation) and the single test evaluation --------------------------
    val_scores = score(model, val, cols)
    if best_op is not None:
        thr, met, _ = best_op
        val_at_thr = evaluate(yva, val_scores >= thr)
        policy = f"lowest validation p95 time-to-first-flag with row precision >= {mp} and false-page rate <= {results['false_page_cap']}"
    else:
        thr, val_at_thr, met = pick_threshold(yva, val_scores, mp)
        policy = f"highest validation recall with precision >= {mp}"
    test_scores = score(model, test, cols)
    flagged = test_scores >= thr
    test_m = evaluate(yte, flagged)
    f1_thr, _, _ = pick_threshold(yva, val_scores, 2.0)  # unreachable precision -> best-F1 threshold
    results["operating_point"] = {"threshold": fmt(thr), "precision_target_met_on_val": met, "val": round_metrics(val_at_thr)}
    results["test"] = {
        "model_at_precision_target": round_metrics(test_m),
        "model_at_best_f1_threshold": round_metrics(evaluate(yte, test_scores >= f1_thr)),
        "pr_auc": fmt(average_precision(yte, test_scores)),
        "per_type": [round_metrics(r) for r in per_type(test.reset_index(drop=True), flagged)],
    }
    # rule PR-AUC using err_60 as a score: how good is the best the rule's own signal could do?
    results["test"]["rule_signal_pr_auc (err_60 as score)"] = fmt(average_precision(yte, test["err_60"].to_numpy()))

    # ---- what a pager sees: time to first flag, false pages, and the synthetic grid ------------------
    st_test = ScenarioTTFF(test)
    m_grid = grid(lambda rows: score(model, rows, cols) >= thr)
    r_grid = grid(lambda rows: (rows["err_60"] > 5).to_numpy())
    results["ttff"] = {
        "model_test": st_test.at(test_scores, thr),
        "rule_test": st_test.at(rule_flags(test).astype(float), 1.0),
        "model_grid": grid_summary(m_grid),
        "rule_grid": grid_summary(r_grid),
        "grid_cells": [{**a, "rule_ttff_s": b["ttff_s"]} for a, b in zip(m_grid, r_grid)],
    }

    # ---- feature importance (permutation, on validation) ---------------------------------------
    imp = permutation_importance(model, val[cols], yva, scoring="average_precision", n_repeats=3, random_state=0)
    order = np.argsort(-imp.importances_mean)[:12]
    results["importance"] = [{"feature": cols[i], "pr_auc_drop": fmt(imp.importances_mean[i])} for i in order]

    # ---- examples the model gets wrong -------------------------------------------------------------
    t = test.copy()
    t["score"] = test_scores
    show = ["scenarioType", "service", "message", "score", "err_60", "err_300", "rate_vs_base", "trace_err_services", "msg_share_300"]
    fps = t[(~t["label"].astype(bool)) & flagged].sort_values("score", ascending=False).head(5)[show]
    fns = t[(t["label"].astype(bool)) & ~flagged].sort_values("score").head(5)[show]
    results["examples"] = {
        "false_positives": json.loads(fps.round(3).to_json(orient="records")),
        "false_negatives": json.loads(fns.round(3).to_json(orient="records")),
    }

    # ---- save --------------------------------------------------------------------------------------
    (HERE / "models").mkdir(exist_ok=True)
    (HERE / "reports").mkdir(exist_ok=True)
    joblib.dump(model, HERE / "models" / f"model-{version}.joblib")
    manifest = json.loads((Path(args.data) / "manifest.json").read_text(encoding="utf8")) if (Path(args.data) / "manifest.json").exists() else {}
    (HERE / "models" / f"model-{version}.json").write_text(
        json.dumps(
            {
                "modelVersion": version,
                "featureSchemaVersion": schema,
                "features": cols,
                "featureSet": fs_name,
                "algorithm": best_name,
                "threshold": thr,
                "thresholdPolicy": policy,
                "trainedOn": {
                    "data": Path(args.data).name,
                    "seed": manifest.get("seed"),
                    "perType": manifest.get("perType"),
                    "intervalRange": manifest.get("intervalRange", [300, 800]),
                    "coldStartShare": manifest.get("coldStartShare", 0),
                    "earlyWeight": args.early_weight,
                    "scenarios": int(train["scenarioId"].nunique()),
                    "rows": int(len(train)),
                },
                "testMetrics": results["test"]["model_at_precision_target"],
                # "normal" value of each feature (median over non-incident training rows); the serving
                # layer swaps a feature for this to see how much it pushed the score up.
                "reference": {c: float(train.loc[~train["label"].astype(bool), c].median()) for c in cols},
            },
            indent=2,
        ),
        encoding="utf8",
    )

    if args.extras:
        results["extras"] = run_extras(args, d, model, cols, thr, mp, numeric, manifest)

    out = HERE / "reports" / ("results.json" if version == "v1" else f"results-{version}.json")
    out.write_text(json.dumps(results, indent=2), encoding="utf8")
    print(json.dumps({k: results[k] for k in ("baselines", "selected", "operating_point")}, indent=2))
    print("test:", json.dumps(results["test"]["model_at_precision_target"]), "PR-AUC", results["test"]["pr_auc"])
    for k in ("model_test", "rule_test"):
        x = results["ttff"][k]
        print(f"{k}: TTFF median {x['ttff_median_s']} p95 {x['ttff_p95_s']} missed {x['missed']}, false pages {x['false_page_rate']}, row P {x['row_precision']}")
    print("grid model:", results["ttff"]["model_grid"], " rule:", results["ttff"]["rule_grid"])


def run_extras(args, d, model, cols, thr, mp, numeric, manifest):
    train, val, test = d["train"], d["val"], d["test"]
    extras = {}
    best = make_hgb(5, 250)  # one fixed, strong configuration for the comparisons below

    # 1. which feature groups matter? retrain without each
    base_cols = numeric
    rows = []
    for label, drop in [("(none: all numeric features)", [])] + list(GROUPS.items()):
        use = [c for c in base_cols if c not in drop]
        m = make_hgb(5, 250).fit(train[use], train["label"])
        vs, ts = score(m, val, use), score(m, test, use)
        th, _, met = pick_threshold(val["label"].to_numpy(), vs, mp)
        e = evaluate(test["label"].to_numpy(), ts >= th)
        rows.append({"without": label, "test_pr_auc": fmt(average_precision(test["label"].to_numpy(), ts)), "precision": fmt(e["precision"]), "recall": fmt(e["recall"]), "f1": fmt(e["f1"])})
    # also: add the text features
    all_cols = numeric + TEXT_FEATURES
    m = make_hgb(5, 250).fit(train[all_cols], train["label"])
    vs, ts = score(m, val, all_cols), score(m, test, all_cols)
    th, _, _ = pick_threshold(val["label"].to_numpy(), vs, mp)
    e = evaluate(test["label"].to_numpy(), ts >= th)
    rows.append({"without": "(plus message-text features)", "test_pr_auc": fmt(average_precision(test["label"].to_numpy(), ts)), "precision": fmt(e["precision"]), "recall": fmt(e["recall"]), "f1": fmt(e["f1"])})
    extras["ablation"] = rows

    # 2. unseen scenario TYPE: train without one incident type, test on it
    loto = []
    for held in INCIDENT_TYPES:
        tr = train[train["scenarioType"] != held]
        va = val[val["scenarioType"] != held]
        m = make_hgb(5, 250).fit(tr[numeric], tr["label"])
        th, _, _ = pick_threshold(va["label"].to_numpy(), score(m, va, numeric), mp)
        held_test = test[test["scenarioType"] == held]
        flagged = score(m, held_test, numeric) >= th
        e = evaluate(held_test["label"].to_numpy(), flagged)
        # same model, same threshold, on the seen types: is the held-out recall lower?
        full = make_hgb(5, 250).fit(train[numeric], train["label"])
        thf, _, _ = pick_threshold(val["label"].to_numpy(), score(full, val, numeric), mp)
        ef = evaluate(held_test["label"].to_numpy(), score(full, held_test, numeric) >= thf)
        loto.append({"held_out_type": held, "recall_when_unseen": fmt(e["recall"]), "recall_when_seen": fmt(ef["recall"]), "precision_when_unseen": fmt(e["precision"]), "precision_when_seen": fmt(ef["precision"])})
    extras["leave_one_type_out"] = loto

    # 3. a fresh dataset from a different generator seed: every scenario is unseen
    # same generator settings as the training data, only the seed differs
    fresh_dir = HERE / ("data_seed2" if args.version == "v1" else f"data_{args.version}_seed2")
    gen = ["node", str(HERE.parent / "simulator" / "dataset.js"), "--seed=2", f"--out={fresh_dir}"]
    if manifest.get("intervalRange"):
        gen.append("--interval-ms={}-{}".format(*manifest["intervalRange"]))
    if manifest.get("coldStartShare"):
        gen.append(f"--cold-start-share={manifest['coldStartShare']}")
    subprocess.run(gen, check=True, capture_output=True)
    build_features_for(fresh_dir)
    fresh = pd.concat([pd.read_csv(fresh_dir / f"{s}.features.csv.gz") for s in ("train", "val", "test")], ignore_index=True)
    yf = fresh["label"].to_numpy()
    sf = score(model, fresh, cols)
    extras["fresh_seed"] = {
        "seed": 2,
        "rows": int(len(fresh)),
        "model": round_metrics(evaluate(yf, sf >= thr)),
        "pr_auc": fmt(average_precision(yf, sf)),
        "current_rule": round_metrics(evaluate(yf, baseline.current_rule(fresh))),
        "ttff_model": ScenarioTTFF(fresh).at(sf, thr),
        "ttff_rule": ScenarioTTFF(fresh).at(rule_flags(fresh).astype(float), 1.0),
    }
    return extras


if __name__ == "__main__":
    main()
