FROM node:22.22.0-slim AS builder

ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org/
ARG COREPACK_NPM_REGISTRY=
COPY scripts/bootstrap-pnpm.sh /usr/local/bin/bootstrap-pnpm
RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" COREPACK_NPM_REGISTRY="${COREPACK_NPM_REGISTRY}" sh /usr/local/bin/bootstrap-pnpm
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/model-scanning/package.json ./packages/model-scanning/
COPY apps/model-scanners/copilot/package.json ./apps/model-scanners/copilot/

RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" pnpm install --frozen-lockfile

COPY packages/shared/tsconfig.json ./packages/shared/
COPY packages/shared/src ./packages/shared/src/
COPY packages/telemetry/tsconfig.json ./packages/telemetry/
COPY packages/telemetry/src ./packages/telemetry/src/
COPY packages/model-scanning/tsconfig.json ./packages/model-scanning/
COPY packages/model-scanning/src ./packages/model-scanning/src/
COPY apps/model-scanners/copilot/tsconfig.json ./apps/model-scanners/copilot/
COPY apps/model-scanners/copilot/src ./apps/model-scanners/copilot/src/

RUN pnpm --filter shared build && pnpm --filter telemetry build && pnpm --filter model-scanning build && pnpm --filter model-scanner-copilot build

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
COPY packages/model-scanning/package.json ./packages/model-scanning/
COPY apps/model-scanners/copilot/package.json ./apps/model-scanners/copilot/

RUN NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" pnpm install --frozen-lockfile --prod

# The workspace omits SDK optional runtimes because the Portal API supplies its
# own CLI. This scanner executes the SDK, so install only the current Linux
# architecture package without changing the workspace manifest or lockfile.
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) COPILOT_SDK_ARCH=x64 ;; \
      arm64) COPILOT_SDK_ARCH=arm64 ;; \
      *) echo "Unsupported Copilot SDK architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    COPILOT_SDK_VERSION="$(node -p "require('./apps/model-scanners/copilot/package.json').dependencies['@github/copilot-sdk']")"; \
    NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY}" npm install \
      --prefix /tmp/copilot-sdk-platform \
      --no-save \
      --omit=dev \
      "@github/copilot-sdk-linux-${COPILOT_SDK_ARCH}@${COPILOT_SDK_VERSION}"; \
    mkdir -p /app/node_modules/@github; \
    cp -a \
      "/tmp/copilot-sdk-platform/node_modules/@github/copilot-sdk-linux-${COPILOT_SDK_ARCH}" \
      /app/node_modules/@github/; \
    rm -rf /tmp/copilot-sdk-platform

COPY --from=builder /app/packages/shared/dist ./packages/shared/dist/
COPY --from=builder /app/packages/telemetry/dist ./packages/telemetry/dist/
COPY --from=builder /app/packages/model-scanning/dist ./packages/model-scanning/dist/
COPY --from=builder /app/apps/model-scanners/copilot/dist ./apps/model-scanners/copilot/dist/

WORKDIR /app/apps/model-scanners/copilot

CMD ["node", "--import", "telemetry/register", "dist/index.js"]
