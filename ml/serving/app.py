"""HTTP wrapper around Scorer.   uvicorn serving.app:app --port 8000   (run from ml/)

POST /predict  {"featureSchemaVersion": 1, "logs": [ {service, level, message, timestamp, traceId}, ... ]}
               -> {"modelVersion", "predictions": [null | {probability, label, topFeatures, ...}, ...]}
               One entry per log, null for non-errors. Send every log (INFO/WARN too): the
               features need the traffic and warning counts, not only the errors.
GET  /healthz  model identity and warm-up time.   GET /stats  counters.

Start-up scores a synthetic burst on a throwaway scorer (Scorer.warm_up) before the server
accepts connections, so the first real request is not the slow one; the compose health check
therefore turns healthy only once the model is warm.
"""
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from threadpoolctl import threadpool_limits
from pydantic import BaseModel, Field

from serving.scorer import Scorer

MAX_BATCH = 1000


class Log(BaseModel):
    service: str
    level: str
    timestamp: str
    message: str | None = None
    traceId: str | None = None


class PredictRequest(BaseModel):
    featureSchemaVersion: int | None = None
    logs: list[Log] = Field(max_length=MAX_BATCH)


def create_app(scorer: Scorer | None = None) -> FastAPI:
    # One request scores a handful of rows; spinning up every core for that is 4x slower than one thread.
    threadpool_limits(1)
    state = {"scorer": scorer, "warmup_ms": None}

    @asynccontextmanager
    async def lifespan(_app):
        s = get_scorer()  # fail at startup, not on the first request, if the model and code disagree
        state["warmup_ms"] = round(s.warm_up(), 1)
        logging.getLogger("uvicorn.error").info("model %s warm in %.0f ms", s.version, state["warmup_ms"])
        yield

    app = FastAPI(title="incident-ml", docs_url=None, redoc_url=None, lifespan=lifespan)

    def get_scorer() -> Scorer:
        if state["scorer"] is None:
            models = Path(os.environ.get("MODEL_DIR", Path(__file__).resolve().parent.parent / "models"))
            state["scorer"] = Scorer.load(models, os.environ.get("MODEL_VERSION", "v1"))
        return state["scorer"]

    @app.get("/healthz")
    def healthz():
        s = get_scorer()
        return {"status": "ok", "modelVersion": s.version, "featureSchemaVersion": s.schema, "threshold": s.threshold, "warmupMs": state["warmup_ms"]}

    @app.get("/stats")
    def stats():
        return get_scorer().stats

    @app.post("/predict")
    def predict(req: PredictRequest):
        # The caller sends raw logs; the schema it names is the one it expects the SERVED MODEL
        # to use (ML_FEATURE_SCHEMA_VERSION on the detector), so a model swap is never silent.
        s = get_scorer()
        if req.featureSchemaVersion is not None and req.featureSchemaVersion != s.schema:
            raise HTTPException(409, f"feature schema mismatch: served model uses {s.schema}, caller sent {req.featureSchemaVersion}")
        return {"modelVersion": s.version, "predictions": s.observe([l.model_dump() for l in req.logs])}

    return app


app = create_app()
