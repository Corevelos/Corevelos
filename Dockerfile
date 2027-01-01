# Corevelos Open-Source All-in-One Control Plane + Console Image
# Build from the repository root:
#   docker build -f Dockerfile -t corevelos/corevelos:local .
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
WORKDIR /source

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY scripts/check-workspace.mjs ./scripts/check-workspace.mjs
COPY patches ./patches
COPY packages/contract/package.json ./packages/contract/package.json
COPY packages/control-plane/package.json ./packages/control-plane/package.json
COPY packages/console-core/package.json ./packages/console-core/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/console/package.json ./apps/console/package.json

RUN pnpm_config_fetch_timeout=300000 pnpm_config_fetch_retries=5 \
    pnpm install --frozen-lockfile --network-concurrency 8 \
      --filter @corevelos/oss-api... --filter @corevelos/oss-console...

COPY tsconfig.base.json tsconfig.json ./
COPY packages/contract ./packages/contract
COPY packages/control-plane ./packages/control-plane
COPY packages/console-core ./packages/console-core
COPY apps/api ./apps/api
COPY apps/console ./apps/console

# Fetch verified pure-Python websockets wheel and compile static hosted-env-exec from C source
RUN case "$(dpkg --print-architecture)" in \
      amd64) host=amd64; other=arm64; cross_package=gcc-aarch64-linux-gnu; cross_compiler=aarch64-linux-gnu-gcc ;; \
      arm64) host=arm64; other=amd64; cross_package=gcc-x86-64-linux-gnu; cross_compiler=x86_64-linux-gnu-gcc ;; \
      *) exit 1 ;; \
    esac \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gcc libc6-dev "$cross_package" "libc6-dev-$other-cross" \
 && mkdir -p /source/packages/control-plane/deploy \
 && curl --fail --silent --show-error -L \
      https://files.pythonhosted.org/packages/d7/b0/3f01fcb3406662f6deb1e3e72b34dd0979e993991c0b7435a9e12bc14f02/websockets-17.3-py3-none-any.whl \
      -o /source/packages/control-plane/deploy/hosting-websockets.whl \
 && echo "dc2b495a92b3971966bf102e73589f950db3ec1ca6713265355ce7771d97b199  /source/packages/control-plane/deploy/hosting-websockets.whl" | sha256sum -c - \
 && cc -O2 -Wall -Wextra -Werror -static -s packages/control-plane/native/hosted-env-exec.c -o "packages/control-plane/deploy/hosted-env-exec-$host" \
 && "$cross_compiler" -O2 -Wall -Wextra -Werror -static -s packages/control-plane/native/hosted-env-exec.c -o "packages/control-plane/deploy/hosted-env-exec-$other" \
 && rm -rf /var/lib/apt/lists/*

# Build OSS API + OSS Console SPA
RUN pnpm --filter @corevelos/oss-api run build \
 && pnpm --filter @corevelos/oss-console run build \
 && pnpm --config.allowUnusedPatches=true --filter @corevelos/oss-api --prod deploy --legacy /runtime

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
LABEL org.opencontainers.image.title="Corevelos" \
      org.opencontainers.image.description="Open-source MicroVM sandbox & cloud PaaS control plane" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.source="https://github.com/Corevelos/Corevelos"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    COREVELOS_SERVE_CONSOLE=true \
    COREVELOS_DATA_DIR=/data
WORKDIR /app
RUN mkdir -p /data && chown -R node:node /app /data
COPY --from=build --chown=node:node /runtime/ ./
COPY --chown=node:node LICENSE NOTICE ./
COPY --from=build --chown=node:node /source/apps/console/dist ./console-dist
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD ["node", "dist/container-health.js"]
CMD ["node", "dist/server.js"]
