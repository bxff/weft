# Build from the repository root with -f apps/cloud/Dockerfile.
FROM oven/bun:1.3.14-slim AS relay-build

WORKDIR /app

# --- dependency layer (cached unless manifests change) -----------------------
# A filtered install still checks the workspace graph and root patches
# against bun.lock. Copy manifests only for the other workspaces.
COPY package.json bun.lock ./
COPY patches/ ./patches/
COPY apps/cli/package.json ./apps/cli/
COPY apps/web/package.json ./apps/web/
COPY apps/cloud/package.json ./apps/cloud/
COPY packages/rm-format/package.json ./packages/rm-format/
COPY packages/rm-ink/package.json ./packages/rm-ink/
COPY packages/sync-engine/package.json ./packages/sync-engine/

# Install only what cloud needs. --filter keeps the image lean and avoids
# pulling the web app's heavy deps (tldraw/react/pdfjs).
RUN bun install --frozen-lockfile --filter @weft/cloud

# --- source layer ------------------------------------------------------------
COPY apps/cloud/src ./apps/cloud/src

# PostgreSQL runs the WAL archiver as the cluster owner. The Bun account
# exists in this image solely so peer authentication can resolve uid 1000.
FROM postgres:18.7-bookworm AS weft-postgres
RUN groupadd --gid 1000 bun && useradd --uid 1000 --gid 1000 --no-create-home bun
COPY --from=relay-build /usr/local/bin/bun /usr/local/bin/bun
COPY --from=relay-build /app /app
COPY apps/cloud/postgres/init.sql /docker-entrypoint-initdb.d/10-weft.sql
COPY apps/cloud/postgres/*.sh /app/
ENTRYPOINT ["bash", "/app/entrypoint.sh"]
CMD ["postgres"]

FROM relay-build AS encrypted-relay
ENV PORT=8080
WORKDIR /app/apps/cloud
USER bun
EXPOSE 8080
CMD ["bun", "--no-env-file", "src/server.ts"]
