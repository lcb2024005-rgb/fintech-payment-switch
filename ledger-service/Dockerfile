# =============================================================================
# Ledger Settlement Service — Multi-Stage Dockerfile
# =============================================================================
# Stage 1: Install production dependencies
# Stage 2: Minimal runtime image
# =============================================================================

# ── Stage 1: Builder ────────────────────────────────────────────────────────
FROM node:18-alpine AS builder

WORKDIR /build

# Copy dependency manifests first (Docker layer caching)
COPY package.json package-lock.json* ./

# Install production dependencies only
RUN npm ci --only=production && npm cache clean --force

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
FROM node:18-alpine AS runtime

# Security: run as non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Copy production node_modules from builder
COPY --from=builder /build/node_modules ./node_modules

# Copy application source
COPY package.json ./
COPY src/ ./src/

# Set ownership to non-root user
RUN chown -R appuser:appgroup /app

USER appuser

# Expose health check port
EXPOSE 3001

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://localhost:3001/health || exit 1

# Start the application
CMD ["node", "src/server.js"]
