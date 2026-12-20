# =============================================================================
# Python AI Engine — Multi-Stage Dockerfile
# =============================================================================
# Stage 1: Install Python dependencies
# Stage 2: Minimal runtime image
# =============================================================================

# ── Stage 1: Builder ────────────────────────────────────────────────────────
FROM python:3.11-slim AS builder

WORKDIR /build

# Install system dependencies for building ML packages
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    && rm -rf /var/lib/apt/lists/*

# Copy and install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir --prefix=/install -r requirements.txt

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
FROM python:3.11-slim AS runtime

# Security: run as non-root user
RUN groupadd -r appgroup && useradd -r -g appgroup -d /app -s /sbin/nologin appuser

WORKDIR /app

# XGBoost uses OpenMP at runtime.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*

# Copy installed Python packages from builder
COPY --from=builder /install /usr/local

# This image only runs preinstalled wheels. Drop the build tool and its vendored packages.
RUN python -m pip uninstall -y setuptools && python -m pip check

# Copy application source
COPY src/ ./src/
COPY models/ ./models/

# Create models directory if it doesn't exist (for first-time builds)
RUN mkdir -p /app/models && chown -R appuser:appgroup /app

USER appuser

# Expose AI Engine port
EXPOSE 8000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')" || exit 1

# Start the FastAPI application
CMD ["uvicorn", "src.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]
