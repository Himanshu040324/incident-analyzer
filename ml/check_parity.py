"""Replay a dataset split through the HTTP service and compare with the offline pipeline.

    python check_parity.py --data data --split test

For every scenario: a fresh service state, logs sent in batches exactly as the detector would,
and each error's probability compared with FeatureExtractor + model.predict_proba (what
train.py scored). Any difference means the serving path computes something different from
training.
"""
import argparse
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from fastapi.testclient import TestClient

from features import FeatureExtractor
from serving.app import create_app
from serving.scorer import Scorer

HERE = Path(__file__).parent
ap = argparse.ArgumentParser()
ap.add_argument("--data", default=str(HERE / "data"))
ap.add_argument("--split", default="test")
ap.add_argument("--batch", type=int, default=100)
ap.add_argument("--model", default="v1")
args = ap.parse_args()

model = joblib.load(HERE / "models" / f"model-{args.model}.joblib")
meta = json.loads((HERE / "models" / f"model-{args.model}.json").read_text(encoding="utf8"))
COLS = meta["features"]

scenarios, order = {}, []
for line in (Path(args.data) / f"{args.split}.jsonl").read_text(encoding="utf8").splitlines():
    log = json.loads(line)
    if log["scenarioId"] not in scenarios:
        scenarios[log["scenarioId"]] = []
        order.append(log["scenarioId"])
    scenarios[log["scenarioId"]].append(log)

worst, rows, flips = 0.0, 0, 0
for sid in order:
    logs = scenarios[sid]
    ex = FeatureExtractor()
    X = [[f[c] for c in COLS] for f in (ex.update(l) for l in logs) if f is not None]
    want = model.predict_proba(pd.DataFrame(X, columns=COLS))[:, 1] if X else np.array([])

    client = TestClient(create_app(Scorer(model, meta)))
    got = []
    for i in range(0, len(logs), args.batch):
        batch = [{k: l.get(k) for k in ("service", "level", "message", "traceId", "timestamp")} for l in logs[i : i + args.batch]]
        r = client.post("/predict", json={"featureSchemaVersion": meta["featureSchemaVersion"], "logs": batch})
        r.raise_for_status()
        got += [p for p in r.json()["predictions"] if p is not None]
    assert len(got) == len(want), (sid, len(got), len(want))
    got_p = np.array([g["probability"] for g in got])
    rows += len(want)
    if len(want):
        worst = max(worst, float(np.abs(got_p - want).max()))
        flips += int(((got_p >= meta["threshold"]) != (want >= meta["threshold"])).sum())

print(f"{len(order)} scenarios, {rows} error rows; max |probability difference| = {worst:.5f}; decision flips at the threshold = {flips}")
