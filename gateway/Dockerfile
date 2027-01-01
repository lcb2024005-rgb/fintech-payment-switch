# =============================================================================
# Node.js API Gateway — Multi-Stage Dockerfile
# =============================================================================
# Stage 1: Install production dependencies
# Stage 2: Minimal runtime image
# =============================================================================

# ── Stage 1: Builder ────────────────────────────────────────────────────────
FROM node:22-alpine3.25 AS builder

WORKDIR /build

# Copy dependency manifests first (Docker layer caching)
COPY package.json package-lock.json* ./

# Install production dependencies only
RUN npm ci --omit=dev && npm cache clean --force

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
FROM alpine:3.25 AS runtime

# Keep the package manager and its dependencies in the build stage.
RUN apk upgrade --no-cache && apk add --no-cache ca-certificates libstdc++
COPY --from=builder /usr/local/bin/node /usr/local/bin/node
RUN node --version

# Security: run as non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Copy production node_modules from builder
COPY --from=builder /build/node_modules ./node_modules

# Copy application source
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

# Set ownership to non-root user
RUN chown -R appuser:appgroup /app

USER appuser

# Expose API port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD wget --quiet --tries=1 --spider http://localhost:3000/health || exit 1

# Start the application
CMD ["node", "src/server.js"]
