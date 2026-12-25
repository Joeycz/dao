FROM node:24-bookworm-slim AS builder
WORKDIR /app
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json ./
RUN npm ci --registry="$NPM_REGISTRY" --no-audit --no-fund --ignore-scripts
COPY packages/web packages/web
COPY packages/shared packages/shared
RUN npm run build && npm prune --omit=dev --no-audit --no-fund --ignore-scripts

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production DAO_HOME=/data
# Fixed shared group (GID 1001) lets gateway reach 0660 Unix socket without CAP_DAC_OVERRIDE.
RUN groupadd -g 1001 dao-sock \
 && usermod -aG dao-sock node \
 && mkdir -p /data/run \
 && chown node:node /data \
 && chown node:dao-sock /data/run \
 && chmod 700 /data \
 && chmod 2750 /data/run
COPY --from=builder /app/node_modules node_modules
COPY --from=builder /app/packages/web/dist packages/web/dist
COPY package.json ./
COPY packages/server packages/server
COPY packages/shared packages/shared
USER node
CMD ["node", "packages/server/main.ts", "--container"]
