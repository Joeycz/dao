#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$SCRIPT_DIR"

die() { echo "$*" >&2; exit 1; }
action=${1:-up}
domain=${2:-}
if [[ -z $domain && -f .env.mesh ]]; then
  domain=$(sed -n 's/^DAO_MESH_HOST=//p' .env.mesh)
fi
if [[ $action =~ ^(up|invite|join)$ ]]; then
  [[ $domain =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] \
    || die '请提供用于私网的完整域名，如 mesh.sh up mesh.example.com。'
fi

if [[ $action == join ]]; then
  command -v tailscale >/dev/null || die '请先安装 Tailscale 客户端并启用 CLI。'
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  read -rs -p "加入 https://$domain 将切换当前 Tailscale 网络，请粘贴一次性入网密钥并回车 " key
  echo
  [[ -n $key ]] || die '入网密钥不能为空。'
  printf '%s' "$key" > "$file"
  tailscale login --login-server="https://$domain" --auth-key="file:$file" --timeout=90s
  echo '请在已加入此网络的设备上访问 http://dao.mesh.internal（或在 Desktop 瘦客户端中配置该地址）'
  exit
fi

export DAO_MESH_HOST=${domain:-mesh.invalid}
owner_login=${DAO_OWNER_LOGIN:-owner@dao.invalid}
tls_mode=${DAO_MESH_TLS:-}
if [[ -z $tls_mode && -f .env.mesh ]]; then
  tls_mode=$(sed -n 's/^DAO_MESH_TLS=//p' .env.mesh)
fi
tls_mode=${tls_mode:-acme}

# Unified Compose project (`name: dao`) anchored to REPO_ROOT so all relative bind mounts
# (`./deploy/mesh/headscale`, `./deploy/org-policy.default.json`) resolve reliably.
compose=(docker compose --project-directory "$REPO_ROOT" -f "$REPO_ROOT/compose.yaml" -f "$SCRIPT_DIR/compose.yaml")
if [[ $tls_mode == proxy ]]; then compose+=(-f "$SCRIPT_DIR/compose.proxy.yaml"); fi
if [[ -f "$REPO_ROOT/.env" ]]; then compose+=(--env-file "$REPO_ROOT/.env"); fi
dc() { "${compose[@]}" "$@"; }
hs() { dc exec -T headscale headscale "$@"; }
ts() { dc exec -T gateway tailscale "$@"; }

check_legacy_volumes() {
  if docker volume inspect dao-mesh_data >/dev/null 2>&1 && ! docker volume inspect dao_data >/dev/null 2>&1; then
    die '检测到旧版私网数据卷 dao-mesh_data 尚未迁移至统一卷 dao_data。为防止数据分裂，请先执行：./deploy/mesh/mesh.sh migrate-legacy'
  fi
}

migrate_legacy_volumes() {
  docker volume inspect dao-mesh_data >/dev/null 2>&1 || die '未检测到旧版数据卷 dao-mesh_data，无需迁移。'
  # Stop any running services first to guarantee clean filesystem & SQLite consistency.
  dc stop 2>/dev/null || true
  docker compose -p dao-mesh -f "$SCRIPT_DIR/compose.yaml" stop 2>/dev/null || true

  if docker volume inspect dao_data >/dev/null 2>&1; then
    local existing_files
    existing_files=$(docker run --rm -v dao_data:/check:ro alpine:3.20 sh -c 'ls -A /check | head -n 1')
    if [[ -n $existing_files ]]; then
      die '目标卷 dao_data 已包含现有数据，拒绝覆盖写入。请先备份确认后再手动合并。'
    fi
  fi

  for vol in data workspace sandbox-home browser-profile control node; do
    if docker volume inspect "dao-mesh_${vol}" >/dev/null 2>&1; then
      docker volume create "dao_${vol}" >/dev/null
      echo "迁移数据卷 dao-mesh_${vol} -> dao_${vol} ..."
      docker run --rm \
        -v "dao-mesh_${vol}:/from:ro" \
        -v "dao_${vol}:/to" \
        alpine:3.20 sh -c 'cp -a /from/. /to/'
    fi
  done
  echo '迁移完成（原 dao-mesh_* 数据卷已保留未删除）。现在可运行 ./deploy/mesh/mesh.sh up <域名>。'
}

issue_key() {
  local name=$1 id
  shift
  id=$(hs users list -o json | jq -r --arg name "$name" '.[]? | select(.name == $name) | .id')
  if [[ -z $id ]]; then
    id=$(hs users create "$name" -o json | jq -er .id)
  fi
  hs preauthkeys create --user "$id" --expiration 10m -o json "$@" | jq -er .key
}

case "$action" in
  migrate-legacy)
    migrate_legacy_volumes
    ;;
  up)
    command -v docker >/dev/null || die '服务端需要安装 Docker 与 Docker Compose。'
    command -v jq >/dev/null || die '服务端需要 jq。'
    check_legacy_volumes
    if [[ -f .env.mesh ]] && ! grep -Fxq "DAO_MESH_HOST=$domain" .env.mesh; then
      die '检测到已有网络，请先确认原来的域名。'
    fi
    printf 'DAO_MESH_HOST=%s\nDAO_MESH_TLS=%s\n' "$domain" "$tls_mode" > .env.mesh
    if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -Fxq 'dao-browser-1'; then
      docker rm -f dao-browser-1 >/dev/null 2>&1 || true
    fi
    if docker volume inspect dao_browser-profile >/dev/null 2>&1; then
      uid=$(docker run --rm -v dao_browser-profile:/profile:ro "${DAO_NODE_IMAGE:-node:24-bookworm-slim}" stat -c '%u' /profile 2>/dev/null || echo 1000)
      if [[ "$uid" != "1000" ]]; then
        docker run --rm -v dao_browser-profile:/profile "${DAO_NODE_IMAGE:-node:24-bookworm-slim}" chown -R 1000:1000 /profile
      fi
    fi
    dc up -d --build --wait --remove-orphans
    if ! ts status --json | jq -e '.BackendState == "Running"' >/dev/null; then
      issue_key server --tags tag:dao | dc exec -T gateway sh -ec '
        umask 077
        file=$(mktemp)
        trap "rm -f $file" EXIT
        cat > "$file"
        tailscale up --hostname=dao --accept-dns=false --timeout=90s \
          --login-server="$1" --auth-key="file:$file"
      ' sh "https://$domain"
    fi
    ts serve --bg --http=80 unix:/run/dao/http.sock
    echo '服务就绪。运行 deploy/mesh/mesh.sh invite 邀请设备入网，运行 deploy/mesh/mesh.sh pair 签发一次性应用配对码。'
    ;;
  invite)
    echo "在客户端运行 deploy/mesh/mesh.sh join $domain，粘贴下方入网密钥（10 分钟内有效，仅可用一次）。"
    issue_key "$owner_login"
    ;;
  pair|key)
    dc exec -T dao node packages/server/main.ts pair "${2:-mesh-device}" "${3:-10}"
    ;;
  sessions)
    dc exec -T dao node packages/server/main.ts sessions
    ;;
  revoke-session)
    dc exec -T dao node packages/server/main.ts revoke-session "${2:?请指定会话ID前缀}"
    ;;
  nodes) hs nodes list ;;
  revoke) dc exec headscale headscale nodes delete --identifier "${2:?请用 revoke 设备ID}" ;;
  down) dc down ;;
  *) die '用法：mesh.sh up 域名 | invite | join 域名 | pair [设备名] [分钟] | sessions | revoke-session 会话ID | nodes | revoke 设备ID | migrate-legacy | down' ;;
esac
