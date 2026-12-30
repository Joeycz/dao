ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json ./
RUN npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund --ignore-scripts
COPY packages/web packages/web
COPY packages/shared packages/shared
RUN npm run build && npm prune --omit=dev --no-audit --no-fund --ignore-scripts

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production DAO_HOME=/data DAO_CONTAINER=1
# Install minimal git for authenticated control-plane repository sync (credentials never enter sandbox),
# and fixed shared group (GID 1001) lets gateway reach 0660 Unix socket without CAP_DAC_OVERRIDE.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 dao-sock \
 && usermod -aG dao-sock node \
 && mkdir -p /data/run /data/workspace /run/sandbox /etc/dao \
 && chown node:node /data /data/workspace \
 && chown node:dao-sock /data/run /run/sandbox \
 && chmod 700 /data /data/workspace \
 && chmod 2750 /data/run /run/sandbox
COPY --from=builder /app/node_modules node_modules
COPY --from=builder /app/packages/web/dist packages/web/dist
COPY package.json ./
COPY packages/server packages/server
COPY packages/shared packages/shared
USER node
CMD ["node", "packages/server/main.ts", "--container"]
