#!/usr/bin/env bash
set -euo pipefail

# Smooth, strict migration helper from legacy 3-container (dao-browser UID 10001)
# to 2-container workstation (sandbox running as node UID 1000).
# Preserves all logged-in browser profiles; fails loudly if inspection or ownership verification fails.

D='docker'
if ! docker info >/dev/null 2>&1; then
  D='sudo docker'
fi
NODE_IMG="${DAO_NODE_IMAGE:-node:24-bookworm-slim}"

if $D ps -a --format '{{.Names}}' | grep -Fxq 'dao-browser-1'; then
  echo '[dao] 检测到旧版独立 browser 容器，正在停止并迁移登录态至统一工作站...'
  $D rm -f dao-browser-1 >/dev/null
fi

if $D volume inspect dao_browser-profile >/dev/null 2>&1; then
  $D run --rm -v dao_browser-profile:/profile "$NODE_IMG" sh -ec '
    if [ -n "$(find /profile ! -uid 1000 -print -quit)" ]; then
      echo "[dao] 正在将浏览器配置卷属主迁移至工作站用户 (UID 1000)..."
      chown -R 1000:1000 /profile
    fi
    su -s /bin/sh node -c "touch /profile/.dao-uid-check && rm -f /profile/.dao-uid-check"
  '
fi
