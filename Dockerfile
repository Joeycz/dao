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
RUN mkdir -p /data/run && chown -R node:node /data && chmod 700 /data /data/run
COPY --from=builder /app/node_modules node_modules
COPY --from=builder /app/packages/web/dist packages/web/dist
COPY package.json ./
COPY packages/server packages/server
COPY packages/shared packages/shared
USER node
CMD ["node", "packages/server/main.ts", "--container"]
