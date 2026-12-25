#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mode=${1:-server}

case "$mode" in
  server|desktop)
    if ! command -v npm >/dev/null || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || major === 24 && minor >= 12 ? 0 : 1)' 2>/dev/null; then
      echo '本机安装需要 Node.js 24.12+ 和 npm，服务端也可以用 ./install.sh docker。' >&2
      exit 1
    fi
    export npm_config_registry=${NPM_REGISTRY:-https://registry.npmmirror.com}
    ;;
  docker) ;;
  *) echo '用法  ./install.sh [server|desktop|docker]' >&2; exit 1 ;;
esac

if [[ $mode == desktop ]]; then
  cd packages/desktop
  export ELECTRON_MIRROR=${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}
  npm ci --ignore-scripts --no-audit --no-fund
  npm run package
  echo '桌面应用已生成，位于 packages/desktop/dist/。'
  exit
fi

if [[ ! -f .env && -z ${DEEPSEEK_API_KEY:-} && -t 0 ]]; then
  read -rsp 'DeepSeek API Key（留空稍后配置） ' key
  echo
  if [[ -n "$key" ]]; then
    [[ $key =~ ^[a-zA-Z0-9._-]+$ ]] || { echo '密钥格式有误，请检查输入。' >&2; exit 1; }
    (umask 077; printf 'DEEPSEEK_API_KEY=%s\n' "$key" > .env)
  fi
fi
if [[ $mode == docker ]]; then
  docker compose up --build --wait
  echo '道 · http://127.0.0.1:5370'
  if [[ -t 1 ]]; then docker compose exec -T dao node packages/server/main.ts pair docker-init 30; fi
else
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  exec node --env-file-if-exists=.env packages/server/main.ts
fi
