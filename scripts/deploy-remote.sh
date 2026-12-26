#!/usr/bin/env bash
set -euo pipefail

# Sync local Dao source tree to a remote Linux host via rsync and rebuild/restart Docker Compose services.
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

echo ">>> [1/3] 同步本地源码到 ${HOST}:${REMOTE_DIR} ..."
rsync -az --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'packages/desktop/node_modules' \
  --exclude 'packages/web/dist' \
  --exclude '.dao' \
  --exclude '.env' \
  --exclude 'backups' \
  --exclude '*.tar.gz' \
  ./ "${HOST}:${REMOTE_DIR}/"

echo ">>> [2/3] 在 ${HOST} 上构建并重启三容器服务 ..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  DC='docker compose'; \
  if ! docker info >/dev/null 2>&1; then DC='sudo docker compose'; fi; \
  ENV_ARGS=''; \
  if [ -f .env ]; then ENV_ARGS='--env-file .env'; fi; \
  \$DC \$ENV_ARGS up -d --build --wait && \
  \$DC \$ENV_ARGS ps"

echo ">>> [3/3] 运行远端容器自检 ..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  DC='docker compose'; \
  if ! docker info >/dev/null 2>&1; then DC='sudo docker compose'; fi; \
  ENV_ARGS=''; \
  if [ -f .env ]; then ENV_ARGS='--env-file .env'; fi; \
  \$DC \$ENV_ARGS exec -T dao node packages/server/main.ts doctor || true"
