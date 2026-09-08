# =============================================================================
# FastAPI Application — AI Fraud Detection Engine
# =============================================================================
# Provides HTTP scoring endpoints and runs the Redis Streams consumer
# worker in the background on startup.
# =============================================================================

import time
import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from prometheus_client import Counter, Histogram, generate_latest, CONTENT_TYPE_LATEST
from starlette.responses import Response

from .config import settings
from .model.fraud_model import fraud_model
from .schemas.transaction import TransactionInput, FraudScore, HealthResponse
from .services.scorer import score_transaction, get_redis, close_redis
from .services.db import init_pool as init_db_pool, close_pool as close_db_pool
from .worker import worker

# ── Logging Setup ─────────────────────────────────────────────────────────────
logging.basicConfig(
    level=getattr(logging, settings.log_level.upper(), logging.INFO),
    format="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger(__name__)

# ── Prometheus Metrics ────────────────────────────────────────────────────────
SCORING_REQUESTS = Counter(
    "ai_scoring_requests_total",
    "Total fraud scoring requests",
    ["result"],
)
SCORING_DURATION = Histogram(
    "ai_scoring_duration_seconds",
    "Time spent scoring a transaction",
    buckets=[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0],
)
FRAUD_DETECTIONS = Counter(
    "ai_fraud_detections_total",
    "Total transactions flagged as fraudulent",
)
IP_BLOCKS = Counter(
    "ai_ip_blocks_total",
    "Total IPs blocked by the AI engine",
)

# ── Application Startup Time ─────────────────────────────────────────────────
_start_time = time.time()

# ── Worker Task Reference ─────────────────────────────────────────────────────
_worker_task = None


# ── Lifespan (startup/shutdown) ───────────────────────────────────────────────
@asynccontextmanager
async def lifespan(app: FastAPI):
    """Manage application lifecycle — load models and start worker on startup."""
    global _worker_task

    # Startup
    logger.info("🚀 Starting AI Fraud Detection Engine...")

    # Load ML models
    model_loaded = fraud_model.load()
    if model_loaded:
        logger.info("✅ ML models loaded successfully")
    else:
        logger.warning("⚠️ ML models not found — using rule-based fallback scoring")

    # Initialize Postgres connection pool
    try:
        await init_db_pool()
        logger.info("✅ PostgreSQL connection pool initialized")
    except Exception as e:
        logger.error("Failed to initialize Postgres pool: %s", str(e))

    # Start Redis Streams consumer worker in background
    try:
        _worker_task = asyncio.create_task(worker.start())
        logger.info("✅ Redis Streams consumer worker started")
    except Exception as e:
        logger.error("Failed to start worker: %s", str(e))

    yield

    # Shutdown
    logger.info("Shutting down AI engine...")
    await worker.stop()
    await close_redis()
    await close_db_pool()

    if _worker_task and not _worker_task.done():
        _worker_task.cancel()
        try:
            await _worker_task
        except asyncio.CancelledError:
            pass

    logger.info("AI engine shutdown complete")


# ── FastAPI App ───────────────────────────────────────────────────────────────
app = FastAPI(
    title="AI Fraud Detection Engine",
    description="Real-time transaction fraud scoring using XGBoost + Isolation Forest",
    version="1.0.0",
    lifespan=lifespan,
)


# ── Endpoints ─────────────────────────────────────────────────────────────────

@app.post("/score", response_model=FraudScore)
async def score_endpoint(transaction: TransactionInput):
    """
    Score a transaction for fraud probability.

    Returns a score between 0.0 (legitimate) and 1.0 (fraudulent).
    If score >= threshold (0.85), the source IP is automatically blocked.
    """
    start = time.time()

    try:
        result = await score_transaction(transaction)

        # Update Prometheus metrics
        duration = time.time() - start
        SCORING_DURATION.observe(duration)

        if result.is_fraudulent:
            SCORING_REQUESTS.labels(result="fraudulent").inc()
            FRAUD_DETECTIONS.inc()
            if result.action_taken == "ip_blocked":
                IP_BLOCKS.inc()
        else:
            SCORING_REQUESTS.labels(result="legitimate").inc()

        return result

    except Exception as e:
        logger.error("Scoring endpoint error: %s", str(e), exc_info=True)
        raise HTTPException(status_code=500, detail=f"Scoring failed: {str(e)}")


@app.get("/health", response_model=HealthResponse)
async def health_check():
    """Check service health, model status, and Redis connectivity."""
    redis_ok = False
    try:
        redis_client = await get_redis()
        pong = await redis_client.ping()
        redis_ok = pong is True
    except Exception:
        redis_ok = False

    status = "ok" if fraud_model.is_loaded and redis_ok else "degraded"

    return HealthResponse(
        status=status,
        model_loaded=fraud_model.is_loaded,
        redis_connected=redis_ok,
        uptime_seconds=round(time.time() - _start_time, 2),
    )


@app.get("/metrics")
async def metrics():
    """Prometheus metrics endpoint."""
    return Response(
        content=generate_latest(),
        media_type=CONTENT_TYPE_LATEST,
    )
