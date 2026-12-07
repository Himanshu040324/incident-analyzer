"""Add the `reference` block to an existing models/model-<v>.json without retraining.

    python add_reference.py --data data --version v1

train.py writes the same block on every run; this exists so the shipped v1 model gains it
without another 9-minute training run. It does not change the model or its threshold.
"""
import argparse
import json
from pathlib import Path

import pandas as pd

HERE = Path(__file__).parent

ap = argparse.ArgumentParser()
ap.add_argument("--data", default=str(HERE / "data"))
ap.add_argument("--version", default="v1")
args = ap.parse_args()

path = HERE / "models" / f"model-{args.version}.json"
meta = json.loads(path.read_text(encoding="utf8"))
train = pd.read_csv(Path(args.data) / "train.features.csv.gz")
normal = train[~train["label"].astype(bool)]
meta["reference"] = {c: float(normal[c].median()) for c in meta["features"]}
path.write_text(json.dumps(meta, indent=2), encoding="utf8")
print("reference written for", len(meta["reference"]), "features from", len(normal), "non-incident rows")
