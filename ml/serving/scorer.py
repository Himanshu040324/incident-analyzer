"""Turns a stream of logs into incident predictions. No web code here, so it is unit-testable.

State: one FeatureExtractor, i.e. the same code that built the training features. Logs must be
fed in order; the scorer clamps a log that arrives earlier than the newest one seen so the
extractor's sorted histories stay sorted (a few ms of skew between Kafka partitions is normal).

Limits, on purpose: the state is in memory (a restart starts with an empty history, so the
first minutes of rate features are cold) and a single instance owns it (do not run replicas
behind a load balancer; see docs/ml-serving.md).
"""
import json
import threading
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

from features import NUMERIC_FEATURES, NUMERIC_FEATURES_V1, SUPPORTED_SCHEMAS, FeatureExtractor, _parse_ms

PRUNE_EVERY = 2000
TOP_K = 3


class SchemaMismatch(Exception):
    pass


class Scorer:
    def __init__(self, model, meta: dict, lock=None):
        schema = meta.get("featureSchemaVersion")
        if schema not in SUPPORTED_SCHEMAS:
            raise SchemaMismatch(f"model was trained on feature schema {schema}, code supports {SUPPORTED_SCHEMAS}")
        expected = NUMERIC_FEATURES_V1 if schema == 1 else NUMERIC_FEATURES
        if list(meta["features"]) != list(expected):
            raise SchemaMismatch(f"model feature list differs from the schema-{schema} feature list")
        self.model = model
        self.meta = meta
        self.schema = schema
        self.features = list(meta["features"])
        self.threshold = float(meta["threshold"])
        self.reference = np.array([meta["reference"][c] for c in self.features], dtype=float)
        self.version = meta["modelVersion"]
        self.extractor = FeatureExtractor()
        self.lock = lock or threading.Lock()
        self._latest = 0
        self._since_prune = 0
        self.stats = {"logs": 0, "scored": 0, "flagged": 0, "clamped": 0}

    def warm_up(self) -> float:
        """Run the scoring path once so the first real request is fast; returns milliseconds.

        sklearn and pandas initialise lazily, and the first predict in a fresh process took
        ~580 ms in the container (the detector's timeout is 300 ms). The work runs on a
        throwaway Scorer that shares only the model: this instance's feature history and
        stats are untouched, so live predictions are exactly as if no warm-up had happened.
        """
        import time

        started = time.perf_counter()
        scratch = Scorer(self.model, self.meta, lock=threading.Lock())
        burst = [
            {"service": "__warmup__", "level": "ERROR" if i % 2 else "INFO", "message": "warm-up", "traceId": f"w{i}", "timestamp": _iso(1_000 * i)}
            for i in range(40)
        ]
        scratch.observe(burst)
        x = np.zeros(len(self.features))
        scratch._prediction(x, 1.0)  # forces the occlusion path (one batched predict of n_features rows)
        return (time.perf_counter() - started) * 1000

    @classmethod
    def load(cls, models_dir: Path, version: str = "v1"):
        meta = json.loads((models_dir / f"model-{version}.json").read_text(encoding="utf8"))
        return cls(joblib.load(models_dir / f"model-{version}.joblib"), meta)

    def observe(self, logs: list) -> list:
        """Feed logs in order; returns one prediction (or None for non-errors) per log."""
        with self.lock:
            feats = [self._update(log) for log in logs]
            rows = [i for i, f in enumerate(feats) if f is not None]
            out = [None] * len(logs)
            if rows:
                X = np.array([[feats[i][c] for c in self.features] for i in rows], dtype=float)
                probs = self._proba(X)
                for i, x, p in zip(rows, X, probs):
                    out[i] = self._prediction(x, float(p))
            return out

    def _update(self, log: dict):
        self.stats["logs"] += 1
        t = int(round(_parse_ms(log["timestamp"])))
        if t < self._latest:
            self.stats["clamped"] += 1
            log = {**log, "timestamp": _iso(self._latest)}
        else:
            self._latest = t
        self._since_prune += 1
        if self._since_prune >= PRUNE_EVERY:
            self.extractor.prune(self._latest)
            self._since_prune = 0
        return self.extractor.update(log)

    def _proba(self, X):
        return self.model.predict_proba(pd.DataFrame(X, columns=self.features))[:, 1]

    def _prediction(self, x, prob: float) -> dict:
        self.stats["scored"] += 1
        flagged = prob >= self.threshold
        self.stats["flagged"] += int(flagged)
        base = {"probability": round(prob, 4), "label": bool(flagged), "modelVersion": self.version, "threshold": self.threshold}
        if not flagged:
            return {**base, "topFeatures": []}  # nobody reads an explanation of a non-alert; save the calls

        # Occlusion: put each feature back to its "normal" value and see how far the score drops.
        # One batched call. Only features that pushed the score UP are reported.
        variants = np.tile(x, (len(self.features), 1))
        for j in range(len(self.features)):
            variants[j, j] = self.reference[j]
        drops = prob - self._proba(variants)
        order = np.argsort(-drops)[:TOP_K]
        top = [
            {"feature": self.features[j], "value": round(float(x[j]), 3), "normal": round(float(self.reference[j]), 3), "contribution": round(float(drops[j]), 4)}
            for j in order
            if drops[j] > 1e-4
        ]
        return {**base, "topFeatures": top}


def _iso(ms: int) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
