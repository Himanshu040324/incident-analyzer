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
import gc
import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Response
from threadpoolctl import threadpool_info, threadpool_limits
from pydantic import BaseModel, Field

from serving.scorer import Scorer

MAX_BATCH = 1000
SLOW_MS = 100  # scoring slower than this is logged


class Log(BaseModel):
    service: str
    level: str
    timestamp: str
    message: str | None = None
    traceId: str | None = None


_thread = threading.local()


def _limit_this_thread():
    """One thread per native library, for the CALLING thread.

    OpenMP's thread count is per thread, and FastAPI runs sync endpoints on a pool of worker
    threads, so a limit set once at start-up never reaches the threads that score (CI caught
    this: 4 threads on a 4-CPU runner). Each worker applies it once; the image's OMP_NUM_THREADS=1
    covers every thread as well.
    """
    if not getattr(_thread, "limiter", None):
        _thread.limiter = threadpool_limits(1)


def _native_threads() -> int:
    return max((i["num_threads"] for i in threadpool_info()), default=1)


class PredictRequest(BaseModel):
    featureSchemaVersion: int | None = None
    logs: list[Log] = Field(max_length=MAX_BATCH)


def create_app(scorer: Scorer | None = None) -> FastAPI:
    # One request scores a handful of rows: one thread per native library. On a 12-CPU host the
    # default (one thread per CPU, OpenMP and OpenBLAS each) cost ~150 ms per call under load and
    # 300% CPU, enough to time out the detector (plan item 33). See _limit_this_thread.
    state = {"scorer": scorer, "warmup_ms": None}

    @asynccontextmanager
    async def lifespan(_app):
        s = get_scorer()  # fail at startup, not on the first request, if the model and code disagree
        _limit_this_thread()  # the start-up thread runs the warm-up
        state["warmup_ms"] = round(s.warm_up(), 1)
        # Move everything that exists now (imports, the model, ~120k objects) out of the garbage
        # collector's view. They live as long as the process, yet a full collection re-scanned
        # them every time: 85 ms to 1.8 s on a laptop, 6.9 s in a busy container, in the middle of
        # a request (plan item 33). Afterwards a full collection only scans objects made since.
        gc.collect()
        gc.freeze()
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
        _limit_this_thread()
        threads = _native_threads()  # as a request thread sees it
        return {"status": "ok", "modelVersion": s.version, "featureSchemaVersion": s.schema, "threshold": s.threshold, "warmupMs": state["warmup_ms"], "nativeThreads": threads, "gcFrozen": gc.get_freeze_count()}

    @app.get("/stats")
    def stats():
        return get_scorer().stats

    @app.post("/predict")
    def predict(req: PredictRequest, response: Response):
        # The caller sends raw logs; the schema it names is the one it expects the SERVED MODEL
        # to use (ML_FEATURE_SCHEMA_VERSION on the detector), so a model swap is never silent.
        s = get_scorer()
        if req.featureSchemaVersion is not None and req.featureSchemaVersion != s.schema:
            raise HTTPException(409, f"feature schema mismatch: served model uses {s.schema}, caller sent {req.featureSchemaVersion}")
        _limit_this_thread()
        started = time.perf_counter()
        predictions = s.observe([l.model_dump() for l in req.logs])
        ms = (time.perf_counter() - started) * 1000
        # how long scoring itself took, so the caller can tell a slow model from a slow network
        response.headers["x-process-ms"] = f"{ms:.1f}"
        if ms > SLOW_MS:
            logging.getLogger("uvicorn.error").warning("slow predict: %.0f ms for %d logs", ms, len(req.logs))
        return {"modelVersion": s.version, "predictions": predictions}

    return app


app = create_app()
