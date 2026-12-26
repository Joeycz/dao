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

echo ">>> [2/3] 在 ${HOST} 上构建并重启两容器服务（隔离控制面 + 统一工作站）..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  D='docker'; DC='docker compose'; \
  if ! docker info >/dev/null 2>&1; then D='sudo docker'; DC='sudo docker compose'; fi; \
  ENV_ARGS=''; \
  if [ -f .env ]; then ENV_ARGS='--env-file .env'; fi; \
  if \$D ps -a --format '{{.Names}}' | grep -Fxq 'dao-browser-1'; then \
    echo '>>> 迁移旧版独立 browser 容器登录态至统一工作站容器 ...'; \
    \$D rm -f dao-browser-1 >/dev/null 2>&1 || true; \
  fi; \
  if \$D volume inspect dao_browser-profile >/dev/null 2>&1; then \
    CUR_UID=\$(\$D run --rm -v dao_browser-profile:/profile:ro node:24-bookworm-slim stat -c '%u' /profile 2>/dev/null || echo 1000); \
    if [ \"\$CUR_UID\" != '1000' ]; then \
      \$D run --rm -v dao_browser-profile:/profile node:24-bookworm-slim chown -R 1000:1000 /profile; \
    fi; \
  fi; \
  \$DC \$ENV_ARGS up -d --build --wait --remove-orphans && \
  \$DC \$ENV_ARGS ps"

echo ">>> [3/3] 运行远端容器自检 ..."
ssh "$HOST" "cd ${REMOTE_DIR} && \
  DC='docker compose'; \
  if ! docker info >/dev/null 2>&1; then DC='sudo docker compose'; fi; \
  ENV_ARGS=''; \
  if [ -f .env ]; then ENV_ARGS='--env-file .env'; fi; \
  \$DC \$ENV_ARGS exec -T dao node packages/server/main.ts doctor || true"
