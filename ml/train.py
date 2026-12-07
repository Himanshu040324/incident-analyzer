"""Train and evaluate the incident classifier.

    python build_features.py && python train.py [--min-precision 0.90] [--extras]

Everything is selected on the VALIDATION split; the TEST split is only ever scored, once.
Writes models/model-v1.joblib + models/model-v1.json and reports/results.json.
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
from features import ALL_FEATURES, NUMERIC_FEATURES, SCHEMA_VERSION, TEXT_FEATURES
from metrics import average_precision, evaluate, pick_threshold

HERE = Path(__file__).parent
MODEL_VERSION = "v1"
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


def candidates():
    for fs_name, cols in (("numeric", NUMERIC_FEATURES), ("numeric+text", ALL_FEATURES)):
        for C in (0.1, 1.0, 10.0):
            yield f"LogReg C={C} [{fs_name}]", fs_name, cols, lambda C=C: make_lr(C)
        for depth in (3, 5):
            for iters in (100, 250):
                yield f"HistGB depth={depth} iters={iters} [{fs_name}]", fs_name, cols, lambda d=depth, i=iters: make_hgb(d, i)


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
    args = ap.parse_args()
    mp = args.min_precision

    d = load(Path(args.data))
    train, val, test = d["train"], d["val"], d["test"]
    ytr, yva, yte = (x["label"].to_numpy() for x in (train, val, test))
    results = {"schemaVersion": SCHEMA_VERSION, "modelVersion": MODEL_VERSION, "minPrecision": mp}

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
    for name, fs_name, cols, build in candidates():
        model = build().fit(train[cols], ytr)
        ap_val = average_precision(yva, score(model, val, cols))
        trials.append({"name": name, "featureSet": fs_name, "val_pr_auc": fmt(ap_val)})
        fitted[name] = (model, cols, fs_name, ap_val)
        print(f"  {name:48s} val PR-AUC {ap_val:.4f}")
    results["trials"] = trials

    best_name = max(fitted, key=lambda n: fitted[n][3])
    model, cols, fs_name, best_ap = fitted[best_name]
    # prefer the numeric-only feature set when it is within 0.005 PR-AUC of the best: fewer
    # moving parts, no text-wording shortcut, and a much simpler port to Node.
    if fs_name != "numeric":
        numeric_best = max((n for n in fitted if fitted[n][2] == "numeric"), key=lambda n: fitted[n][3])
        if best_ap - fitted[numeric_best][3] <= 0.005:
            best_name = numeric_best
            model, cols, fs_name, best_ap = fitted[best_name]
    results["selected"] = {"name": best_name, "featureSet": fs_name, "val_pr_auc": fmt(best_ap)}
    print(f"selected: {best_name}")

    # ---- operating point (validation) and the single test evaluation --------------------------
    val_scores = score(model, val, cols)
    thr, val_at_thr, met = pick_threshold(yva, val_scores, mp)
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
    joblib.dump(model, HERE / "models" / f"model-{MODEL_VERSION}.joblib")
    manifest = json.loads((Path(args.data) / "manifest.json").read_text(encoding="utf8")) if (Path(args.data) / "manifest.json").exists() else {}
    (HERE / "models" / f"model-{MODEL_VERSION}.json").write_text(
        json.dumps(
            {
                "modelVersion": MODEL_VERSION,
                "featureSchemaVersion": SCHEMA_VERSION,
                "features": cols,
                "featureSet": fs_name,
                "algorithm": best_name,
                "threshold": thr,
                "thresholdPolicy": f"highest validation recall with precision >= {mp}",
                "trainedOn": {"seed": manifest.get("seed"), "perType": manifest.get("perType"), "scenarios": int(train["scenarioId"].nunique()), "rows": int(len(train))},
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
        results["extras"] = run_extras(args, d, model, cols, thr, mp)

    (HERE / "reports" / "results.json").write_text(json.dumps(results, indent=2), encoding="utf8")
    print(json.dumps({k: results[k] for k in ("baselines", "selected", "operating_point")}, indent=2))
    print("test:", json.dumps(results["test"]["model_at_precision_target"]), "PR-AUC", results["test"]["pr_auc"])


def run_extras(args, d, model, cols, thr, mp):
    train, val, test = d["train"], d["val"], d["test"]
    extras = {}
    best = make_hgb(5, 250)  # one fixed, strong configuration for the comparisons below

    # 1. which feature groups matter? retrain without each
    base_cols = NUMERIC_FEATURES
    rows = []
    for label, drop in [("(none: all numeric features)", [])] + list(GROUPS.items()):
        use = [c for c in base_cols if c not in drop]
        m = make_hgb(5, 250).fit(train[use], train["label"])
        vs, ts = score(m, val, use), score(m, test, use)
        th, _, met = pick_threshold(val["label"].to_numpy(), vs, mp)
        e = evaluate(test["label"].to_numpy(), ts >= th)
        rows.append({"without": label, "test_pr_auc": fmt(average_precision(test["label"].to_numpy(), ts)), "precision": fmt(e["precision"]), "recall": fmt(e["recall"]), "f1": fmt(e["f1"])})
    # also: add the text features
    m = make_hgb(5, 250).fit(train[ALL_FEATURES], train["label"])
    vs, ts = score(m, val, ALL_FEATURES), score(m, test, ALL_FEATURES)
    th, _, _ = pick_threshold(val["label"].to_numpy(), vs, mp)
    e = evaluate(test["label"].to_numpy(), ts >= th)
    rows.append({"without": "(plus message-text features)", "test_pr_auc": fmt(average_precision(test["label"].to_numpy(), ts)), "precision": fmt(e["precision"]), "recall": fmt(e["recall"]), "f1": fmt(e["f1"])})
    extras["ablation"] = rows

    # 2. unseen scenario TYPE: train without one incident type, test on it
    loto = []
    for held in INCIDENT_TYPES:
        tr = train[train["scenarioType"] != held]
        va = val[val["scenarioType"] != held]
        m = make_hgb(5, 250).fit(tr[NUMERIC_FEATURES], tr["label"])
        th, _, _ = pick_threshold(va["label"].to_numpy(), score(m, va, NUMERIC_FEATURES), mp)
        held_test = test[test["scenarioType"] == held]
        flagged = score(m, held_test, NUMERIC_FEATURES) >= th
        e = evaluate(held_test["label"].to_numpy(), flagged)
        # same model, same threshold, on the seen types: is the held-out recall lower?
        full = make_hgb(5, 250).fit(train[NUMERIC_FEATURES], train["label"])
        thf, _, _ = pick_threshold(val["label"].to_numpy(), score(full, val, NUMERIC_FEATURES), mp)
        ef = evaluate(held_test["label"].to_numpy(), score(full, held_test, NUMERIC_FEATURES) >= thf)
        loto.append({"held_out_type": held, "recall_when_unseen": fmt(e["recall"]), "recall_when_seen": fmt(ef["recall"]), "precision_when_unseen": fmt(e["precision"]), "precision_when_seen": fmt(ef["precision"])})
    extras["leave_one_type_out"] = loto

    # 3. a fresh dataset from a different generator seed: every scenario is unseen
    fresh_dir = HERE / "data_seed2"
    subprocess.run(["node", str(HERE.parent / "simulator" / "dataset.js"), "--seed=2", f"--out={fresh_dir}"], check=True, capture_output=True)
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
    }
    return extras


if __name__ == "__main__":
    main()
