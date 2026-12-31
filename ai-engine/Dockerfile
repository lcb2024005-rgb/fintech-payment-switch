# =============================================================================
# Python AI Engine — Multi-Stage Dockerfile
# =============================================================================
# Stage 1: Install Python dependencies from prebuilt wheels
# Stage 2: Minimal runtime image
# =============================================================================

# ── Stage 1: Builder ────────────────────────────────────────────────────────
FROM python:3.11-slim AS builder

COPY requirements.txt .
# Every dependency ships a glibc wheel, so no compiler is needed.
RUN pip install --no-cache-dir --only-binary=:all: --target=/install -r requirements.txt

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
# Wolfi uses glibc, which the ML wheels need (Alpine uses musl). It carries far
# fewer system packages than Debian slim and publishes fixes sooner.
# Python must keep the same minor version as the builder.
FROM cgr.dev/chainguard/wolfi-base:latest AS runtime

# XGBoost uses OpenMP at runtime.
RUN apk upgrade --no-cache && apk add --no-cache python-3.11 libgomp libstdc++

# Security: run as non-root user
RUN addgroup -S appgroup && adduser -S -G appgroup -h /app appuser

WORKDIR /app

ENV PYTHONPATH=/opt/python PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY --from=builder /install /opt/python

# Fail the build if a compiled dependency cannot load on this base.
RUN python3.11 -c "import numpy, pandas, psycopg, sklearn, uvloop, xgboost"

# Copy application source
COPY --chown=appuser:appgroup src/ ./src/
COPY --chown=appuser:appgroup models/ ./models/

USER appuser

# Expose AI Engine port
EXPOSE 8000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD python3.11 -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')" || exit 1

# Start the FastAPI application
CMD ["python3.11", "-m", "uvicorn", "src.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]
