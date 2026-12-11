FROM node:22.22.0-slim AS builder

# The Portal API spawns its pinned headless Copilot CLI, which uses the OS CA store.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org/
ARG COREPACK_NPM_REGISTRY=
COPY scripts/bootstrap-pnpm.sh /usr/local/bin/bootstrap-pnpm
RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" COREPACK_NPM_REGISTRY="${COREPACK_NPM_REGISTRY}" sh /usr/local/bin/bootstrap-pnpm
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/db-migrations/package.json ./packages/db-migrations/
COPY packages/taxonomy-engine/package.json ./packages/taxonomy-engine/
COPY packages/taxonome-report/package.json ./packages/taxonome-report/
COPY packages/ax-taxonomy/package.json ./packages/ax-taxonomy/
COPY apps/api/package.json ./apps/api/

RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" pnpm install --frozen-lockfile

COPY packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src/
COPY packages/telemetry/tsconfig.json ./packages/telemetry/
COPY packages/telemetry/src ./packages/telemetry/src/
RUN pnpm --filter shared build && pnpm --filter telemetry build

COPY packages/db-migrations/tsconfig.json ./packages/db-migrations/
COPY packages/db-migrations/src ./packages/db-migrations/src/
RUN pnpm --filter db-migrations build

COPY packages/ax-taxonomy/taxonomy ./packages/ax-taxonomy/taxonomy/
COPY packages/taxonomy-engine/tsconfig.json ./packages/taxonomy-engine/
COPY packages/taxonomy-engine/src ./packages/taxonomy-engine/src/
COPY packages/ax-taxonomy/tsconfig.json ./packages/ax-taxonomy/
COPY packages/ax-taxonomy/src ./packages/ax-taxonomy/src/
RUN pnpm --filter taxonomy-engine build && pnpm --filter ax-taxonomy build
COPY packages/taxonome-report/tsconfig.json ./packages/taxonome-report/
COPY packages/taxonome-report/src ./packages/taxonome-report/src/
COPY packages/taxonome-report/scripts ./packages/taxonome-report/scripts/
COPY apps/taxonome/report ./apps/taxonome/report/
COPY apps/taxonome/src/report-*.ts ./apps/taxonome/src/
COPY apps/portal/src/styles/scope-theme.css ./apps/portal/src/styles/scope-theme.css
RUN pnpm --filter taxonome-report build
COPY apps/api/tsconfig.json ./apps/api/
COPY apps/api/src ./apps/api/src/

RUN pnpm --filter api build

# --- Dev stage: hot reload with tsx watch ---
FROM builder AS dev
ENV NODE_ENV=development
ENV SERVICE_DIR=api
COPY scripts/dev-entrypoint.sh /app/scripts/dev-entrypoint.sh
COPY config /app/config/
EXPOSE 80
ENV PORT=80
CMD ["/app/scripts/dev-entrypoint.sh"]

# --- Production stage ---
FROM node:22.22.0-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org/
ARG COREPACK_NPM_REGISTRY=
COPY scripts/bootstrap-pnpm.sh /usr/local/bin/bootstrap-pnpm
RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" COREPACK_NPM_REGISTRY="${COREPACK_NPM_REGISTRY}" sh /usr/local/bin/bootstrap-pnpm
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/db-migrations/package.json ./packages/db-migrations/
COPY packages/taxonomy-engine/package.json ./packages/taxonomy-engine/
COPY packages/taxonome-report/package.json ./packages/taxonome-report/
COPY packages/ax-taxonomy/package.json ./packages/ax-taxonomy/
COPY apps/api/package.json ./apps/api/

RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" pnpm install --frozen-lockfile --prod

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist/
COPY --from=builder /app/packages/telemetry/dist ./packages/telemetry/dist/
COPY --from=builder /app/packages/db-migrations/dist ./packages/db-migrations/dist/
COPY --from=builder /app/packages/ax-taxonomy/taxonomy ./packages/ax-taxonomy/taxonomy/
COPY --from=builder /app/packages/taxonomy-engine/dist ./packages/taxonomy-engine/dist/
COPY --from=builder /app/packages/taxonome-report/dist ./packages/taxonome-report/dist/
COPY --from=builder /app/packages/ax-taxonomy/dist ./packages/ax-taxonomy/dist/
COPY --from=builder /app/apps/api/dist ./apps/api/dist/

WORKDIR /app/apps/api

# Version information (passed as build args)
ARG GIT_COMMIT=unknown
ARG BUILD_TIME=unknown
ENV GIT_COMMIT=$GIT_COMMIT
ENV BUILD_TIME=$BUILD_TIME

EXPOSE 80

ENV PORT=80

CMD ["node", "--import", "telemetry/register", "dist/index.js"]
