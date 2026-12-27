#!/usr/bin/env bash
set -euo pipefail

# Sync local Dao source tree to a remote Linux host via rsync and rebuild/restart Docker Compose services.
# Preserves remote runtime state (.env, deploy/mesh/.env.mesh, .dao, backups) and automatically layers
# Private Mesh overlays when deploy/mesh/.env.mesh is present on the remote host.
# Usage:
#   ./scripts/deploy-remote.sh <ssh-host> [remote-dir]
# Example:
#   ./scripts/deploy-remote.sh my-server ~/dao-sync

HOST=${1:-}
# Default relative to remote $HOME (never expand local ~ on the caller host!)
REMOTE_DIR=${2:-dao-sync}
if [[ -z $HOST ]]; then
  echo "用法：$0 <ssh-host> [remote-dir]" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

echo ">>> [1/3] 同步本地源码到 ${HOST}:${REMOTE_DIR}（保留远端 .env 与 Mesh 配置）..."
rsync -az --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'packages/desktop/node_modules' \
  --exclude 'packages/desktop/bin' \
  --exclude 'packages/web/dist' \
  --exclude '.dao' \
  --exclude '.env' \
  --exclude 'deploy/mesh/.env.mesh' \
  --exclude 'backups' \
  --exclude '*.tar.gz' \
  ./ "${HOST}:${REMOTE_DIR}/"

echo ">>> [2/3] 在 ${HOST} 上构建并重启服务（自动保持 docker-local / private-mesh 模式）..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  COMPOSE_ARGS=('-f' 'compose.yaml'); \
  ENV_PREFIX=(); \
  if [ -f deploy/mesh/.env.mesh ]; then \
    MESH_HOST=\$(sed -n 's/^DAO_MESH_HOST=//p' deploy/mesh/.env.mesh); \
    MESH_TLS=\$(sed -n 's/^DAO_MESH_TLS=//p' deploy/mesh/.env.mesh); \
    MESH_HTTPS_PORT=\$(sed -n 's/^DAO_MESH_HTTPS_PORT=//p' deploy/mesh/.env.mesh); \
    MESH_STUN_PORT=\$(sed -n 's/^DAO_MESH_STUN_PORT=//p' deploy/mesh/.env.mesh); \
    MESH_IPV4=\$(sed -n 's/^DAO_MESH_PUBLIC_IPV4=//p' deploy/mesh/.env.mesh); \
    ENV_PREFIX+=(\"DAO_MESH_HOST=\${MESH_HOST:-mesh.invalid}\"); \
    if [ -n \"\$MESH_HTTPS_PORT\" ]; then ENV_PREFIX+=(\"DAO_MESH_HTTPS_PORT=\$MESH_HTTPS_PORT\"); fi; \
    if [ -n \"\$MESH_STUN_PORT\" ]; then ENV_PREFIX+=(\"DAO_MESH_STUN_PORT=\$MESH_STUN_PORT\"); fi; \
    if [ -n \"\$MESH_IPV4\" ]; then ENV_PREFIX+=(\"DAO_MESH_PUBLIC_IPV4=\$MESH_IPV4\"); fi; \
    COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.yaml'); \
    if [ \"\${MESH_TLS:-acme}\" = 'proxy' ]; then COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.proxy.yaml'); fi; \
    if [ \"\${MESH_TLS:-acme}\" = 'http01' ]; then COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.http01.yaml'); fi; \
  fi; \
  if [ -f .env ]; then COMPOSE_ARGS+=('--env-file' '.env'); fi; \
  if docker info >/dev/null 2>&1; then DC=(env \"\${ENV_PREFIX[@]}\" docker compose); else DC=(sudo env \"\${ENV_PREFIX[@]}\" docker compose); fi; \
  bash deploy/migrate-browser-profile.sh && \
  \"\${DC[@]}\" \"\${COMPOSE_ARGS[@]}\" up -d --build --wait --remove-orphans && \
  \"\${DC[@]}\" \"\${COMPOSE_ARGS[@]}\" ps"

echo ">>> [3/3] 运行远端容器自检 ..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  COMPOSE_ARGS=('-f' 'compose.yaml'); \
  ENV_PREFIX=(); \
  if [ -f deploy/mesh/.env.mesh ]; then \
    MESH_HOST=\$(sed -n 's/^DAO_MESH_HOST=//p' deploy/mesh/.env.mesh); \
    MESH_TLS=\$(sed -n 's/^DAO_MESH_TLS=//p' deploy/mesh/.env.mesh); \
    MESH_HTTPS_PORT=\$(sed -n 's/^DAO_MESH_HTTPS_PORT=//p' deploy/mesh/.env.mesh); \
    MESH_STUN_PORT=\$(sed -n 's/^DAO_MESH_STUN_PORT=//p' deploy/mesh/.env.mesh); \
    MESH_IPV4=\$(sed -n 's/^DAO_MESH_PUBLIC_IPV4=//p' deploy/mesh/.env.mesh); \
    ENV_PREFIX+=(\"DAO_MESH_HOST=\${MESH_HOST:-mesh.invalid}\"); \
    if [ -n \"\$MESH_HTTPS_PORT\" ]; then ENV_PREFIX+=(\"DAO_MESH_HTTPS_PORT=\$MESH_HTTPS_PORT\"); fi; \
    if [ -n \"\$MESH_STUN_PORT\" ]; then ENV_PREFIX+=(\"DAO_MESH_STUN_PORT=\$MESH_STUN_PORT\"); fi; \
    if [ -n \"\$MESH_IPV4\" ]; then ENV_PREFIX+=(\"DAO_MESH_PUBLIC_IPV4=\$MESH_IPV4\"); fi; \
    COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.yaml'); \
    if [ \"\${MESH_TLS:-acme}\" = 'proxy' ]; then COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.proxy.yaml'); fi; \
    if [ \"\${MESH_TLS:-acme}\" = 'http01' ]; then COMPOSE_ARGS+=('-f' 'deploy/mesh/compose.http01.yaml'); fi; \
  fi; \
  if [ -f .env ]; then COMPOSE_ARGS+=('--env-file' '.env'); fi; \
  if docker info >/dev/null 2>&1; then DC=(env \"\${ENV_PREFIX[@]}\" docker compose); else DC=(sudo env \"\${ENV_PREFIX[@]}\" docker compose); fi; \
  \"\${DC[@]}\" \"\${COMPOSE_ARGS[@]}\" exec -T dao node packages/server/main.ts doctor"
