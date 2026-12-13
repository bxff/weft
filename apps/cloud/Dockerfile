# Build from the repository root with -f apps/cloud/Dockerfile.
FROM oven/bun:1-slim AS encrypted-relay

WORKDIR /app

# --- dependency layer (cached unless manifests change) -----------------------
# Bun validates root lockfile patches during a filtered install, even when
# the patched dependency belongs to a workspace outside the filter.
COPY package.json bun.lock ./
COPY patches/ ./patches/
COPY apps/cloud/package.json ./apps/cloud/

# Install only what cloud needs. --filter keeps the image lean and avoids
# pulling the web app's heavy deps (tldraw/react/pdfjs).
RUN bun install --frozen-lockfile --filter @weft/cloud

# --- source layer ------------------------------------------------------------
COPY apps/cloud/src ./apps/cloud/src

# --- runtime -----------------------------------------------------------------
# Persist the bun:sqlite DB on a volume. /data is declared as a volume so the
# notebook store survives container restarts/redeploys.
ENV CLOUD_DB=/data/weft.db
ENV PORT=8080
RUN mkdir -p /data && chown bun:bun /data
VOLUME ["/data"]

USER bun
EXPOSE 8080

# Bun auto-loads /app/apps/cloud/.env if present, but in prod we pass
# auth settings via the environment (see docker-compose.yml).
WORKDIR /app/apps/cloud
CMD ["bun", "src/server.ts"]
