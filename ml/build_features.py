"""Turn the labeled JSONL dataset into one feature table per split.

    python build_features.py [--data data] [--out data]

Writes <split>.features.csv.gz: one row per labeled error (ERROR/CRITICAL) with the columns
scenarioId, scenarioType, label (1 = incident, 0 = noise), timestamp, service, then every
feature in features.ALL_FEATURES.
"""
from __future__ import annotations

import argparse
import gzip
import json
from pathlib import Path

import pandas as pd

from features import ALL_FEATURES, SCHEMA_VERSION, iter_scenario_rows

SPLITS = ("train", "val", "test")
META = ["scenarioId", "scenarioType", "label", "timestamp", "service", "message"]


def build_split(path: Path) -> pd.DataFrame:
    rows = []
    with open(path, encoding="utf8") as fh:
        for log, feats in iter_scenario_rows(fh):
            if log.get("label") not in ("incident", "noise"):
                raise ValueError(f"error row without a label in {path}: {log}")
            rows.append(
                {
                    "scenarioId": log["scenarioId"],
                    "scenarioType": log["scenarioType"],
                    "label": 1 if log["label"] == "incident" else 0,
                    "timestamp": log["timestamp"],
                    "service": log["service"],
                    "message": log["message"],
                    **feats,
                }
            )
    df = pd.DataFrame(rows, columns=META + ALL_FEATURES)
    return df


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="data")
    ap.add_argument("--out", default="data")
    args = ap.parse_args()

    data, out = Path(args.data), Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for split in SPLITS:
        df = build_split(data / f"{split}.jsonl")
        df.to_csv(out / f"{split}.features.csv.gz", index=False, compression="gzip")
        print(f"{split:5s} {len(df):7d} rows  {df['label'].mean():.3f} incident  {df['scenarioId'].nunique()} scenarios")
    (out / "features.meta.json").write_text(
        json.dumps({"schemaVersion": SCHEMA_VERSION, "features": ALL_FEATURES}, indent=2), encoding="utf8"
    )


if __name__ == "__main__":
    main()
