#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$SCRIPT_DIR"

die() { echo "$*" >&2; exit 1; }
action=${1:-up}
domain=${2:-}
if [[ $action == join-link && -n $domain && $domain != *.* && -f .env.mesh ]]; then
  # Called as `mesh.sh join-link <device-name>` using saved domain from .env.mesh
  domain=$(sed -n 's/^DAO_MESH_HOST=//p' .env.mesh)
elif [[ -z $domain && -f .env.mesh ]]; then
  domain=$(sed -n 's/^DAO_MESH_HOST=//p' .env.mesh)
fi
if [[ $action =~ ^(up|invite|join|join-link)$ ]]; then
  [[ $domain =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] \
    || die '请提供用于私网的完整域名，如 mesh.sh up mesh.example.com。'
fi

tls_mode=${DAO_MESH_TLS:-}
if [[ -z $tls_mode && -f .env.mesh ]]; then
  tls_mode=$(sed -n 's/^DAO_MESH_TLS=//p' .env.mesh)
fi
tls_mode=${tls_mode:-acme}

https_port=${DAO_MESH_HTTPS_PORT:-}
if [[ -z $https_port && -f .env.mesh ]]; then
  https_port=$(sed -n 's/^DAO_MESH_HTTPS_PORT=//p' .env.mesh)
fi
if [[ -z $https_port ]]; then
  if [[ $tls_mode == http01 ]]; then https_port=8443; else https_port=443; fi
fi

stun_port=${DAO_MESH_STUN_PORT:-}
if [[ -z $stun_port && -f .env.mesh ]]; then
  stun_port=$(sed -n 's/^DAO_MESH_STUN_PORT=//p' .env.mesh)
fi
if [[ -z $stun_port ]]; then
  if [[ $tls_mode == http01 ]]; then stun_port=3479; else stun_port=3478; fi
fi

public_ipv4=${DAO_MESH_PUBLIC_IPV4:-}
if [[ -z $public_ipv4 && -f .env.mesh ]]; then
  public_ipv4=$(sed -n 's/^DAO_MESH_PUBLIC_IPV4=//p' .env.mesh)
fi

if [[ $https_port == 443 ]]; then
  control_url="https://${domain}"
else
  control_url="https://${domain}:${https_port}"
fi

if [[ $action == join ]]; then
  command -v tailscale >/dev/null || die '请先安装 Tailscale 客户端并启用 CLI（推荐直接使用 Dao Desktop 粘贴 dao://join 链接，无需安装 Tailscale）。'
  file=$(mktemp)
  trap 'rm -f "$file"' EXIT
  read -rs -p "加入 ${control_url} 将切换当前 Tailscale 网络，请粘贴一次性入网密钥并回车 " key
  echo
  [[ -n $key ]] || die '入网密钥不能为空。'
  printf '%s' "$key" > "$file"
  tailscale login --login-server="$control_url" --auth-key="file:$file" --timeout=90s
  echo '请在已加入此网络的设备上访问 http://dao.mesh.internal（或在 Desktop 瘦客户端中配置该地址）'
  exit
fi

export DAO_MESH_HOST=${domain:-mesh.invalid}
export DAO_MESH_HTTPS_PORT=$https_port
export DAO_MESH_STUN_PORT=$stun_port
export DAO_MESH_PUBLIC_IPV4=$public_ipv4
owner_login=${DAO_OWNER_LOGIN:-owner@dao.invalid}

DOCKER_CMD=(docker)
if ! docker info >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
  DOCKER_CMD=(sudo env
    "DAO_MESH_HOST=${DAO_MESH_HOST}"
    "DAO_MESH_TLS=${tls_mode}"
    "DAO_MESH_HTTPS_PORT=${DAO_MESH_HTTPS_PORT}"
    "DAO_MESH_STUN_PORT=${DAO_MESH_STUN_PORT}"
    "DAO_MESH_PUBLIC_IPV4=${DAO_MESH_PUBLIC_IPV4}"
    docker)
fi

# Unified Compose project (`name: dao`) anchored to REPO_ROOT so all relative bind mounts
# (`./deploy/mesh/headscale`, `./deploy/org-policy.default.json`) resolve reliably.
compose=("${DOCKER_CMD[@]}" compose --project-directory "$REPO_ROOT" -f "$REPO_ROOT/compose.yaml" -f "$SCRIPT_DIR/compose.yaml")
if [[ $tls_mode == proxy ]]; then compose+=(-f "$SCRIPT_DIR/compose.proxy.yaml"); fi
if [[ $tls_mode == http01 ]]; then compose+=(-f "$SCRIPT_DIR/compose.http01.yaml"); fi
if [[ -f "$REPO_ROOT/.env" ]]; then compose+=(--env-file "$REPO_ROOT/.env"); fi
dc() { "${compose[@]}" "$@"; }
hs() { dc exec -T headscale headscale "$@"; }
ts() { dc exec -T gateway tailscale "$@"; }

url_encode() {
  jq -rn --arg v "$1" '$v | @uri'
}

check_legacy_volumes() {
  if "${DOCKER_CMD[@]}" volume inspect dao-mesh_data >/dev/null 2>&1 && ! "${DOCKER_CMD[@]}" volume inspect dao_data >/dev/null 2>&1; then
    die '检测到旧版私网数据卷 dao-mesh_data 尚未迁移至统一卷 dao_data。为防止数据分裂，请先执行：./deploy/mesh/mesh.sh migrate-legacy'
  fi
}

migrate_legacy_volumes() {
  "${DOCKER_CMD[@]}" volume inspect dao-mesh_data >/dev/null 2>&1 || die '未检测到旧版数据卷 dao-mesh_data，无需迁移。'
  dc stop 2>/dev/null || true
  "${DOCKER_CMD[@]}" compose -p dao-mesh -f "$SCRIPT_DIR/compose.yaml" stop 2>/dev/null || true

  if "${DOCKER_CMD[@]}" volume inspect dao_data >/dev/null 2>&1; then
    local existing_files
    existing_files=$("${DOCKER_CMD[@]}" run --rm -v dao_data:/check:ro alpine:3.20 sh -c 'ls -A /check | head -n 1')
    if [[ -n $existing_files ]]; then
      die '目标卷 dao_data 已包含现有数据，拒绝覆盖写入。请先备份确认后再手动合并。'
    fi
  fi

  for vol in data workspace sandbox-home browser-profile control node; do
    if "${DOCKER_CMD[@]}" volume inspect "dao-mesh_${vol}" >/dev/null 2>&1; then
      "${DOCKER_CMD[@]}" volume create "dao_${vol}" >/dev/null
      echo "迁移数据卷 dao-mesh_${vol} -> dao_${vol} ..."
      "${DOCKER_CMD[@]}" run --rm \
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
    {
      printf 'DAO_MESH_HOST=%s\n' "$domain"
      printf 'DAO_MESH_TLS=%s\n' "$tls_mode"
      printf 'DAO_MESH_HTTPS_PORT=%s\n' "$https_port"
      printf 'DAO_MESH_STUN_PORT=%s\n' "$stun_port"
      if [[ -n $public_ipv4 ]]; then printf 'DAO_MESH_PUBLIC_IPV4=%s\n' "$public_ipv4"; fi
    } > .env.mesh
    bash "$REPO_ROOT/deploy/migrate-browser-profile.sh"
    dc up -d --build --wait --remove-orphans
    if ! ts status --json | jq -e '.BackendState == "Running"' >/dev/null; then
      issue_key server --tags tag:dao | dc exec -T gateway sh -ec '
        umask 077
        file=$(mktemp)
        trap "rm -f $file" EXIT
        cat > "$file"
        tailscale up --hostname=dao --accept-dns=false --timeout=90s \
          --login-server="$1" --auth-key="file:$file"
      ' sh "$control_url"
    fi
    ts serve --bg --http=80 unix:/run/dao/http.sock
    echo "私网服务已就绪（${control_url}）。运行 ./deploy/mesh/mesh.sh join-link 生成桌面端一键入网链接。"
    ;;
  join-link)
    command -v jq >/dev/null || die '服务端需要 jq。'
    if [[ -n ${2:-} && ${2:-} != *.* ]]; then
      dev_name=$2
    else
      dev_name=${3:-desktop-device}
    fi
    net_key=$(issue_key "$owner_login")
    pair_code=$(dc exec -T dao node packages/server/main.ts pair "$dev_name" 10 2>/dev/null | tr -d '\r\n')
    join_url="dao://join?control=$(url_encode "$control_url")&target=dao.mesh.internal%3A80&key=$(url_encode "$net_key")&code=$(url_encode "$pair_code")"
    echo "$join_url"
    echo "（10 分钟内有效、用完即焚：直接在 Dao Desktop 粘贴上述链接即可自动加入私网并完成配对，无需安装 Tailscale）" >&2
    ;;
  invite)
    net_key=$(issue_key "$owner_login")
    join_url="dao://join?control=$(url_encode "$control_url")&target=dao.mesh.internal%3A80&key=$(url_encode "$net_key")"
    echo "桌面端一键私网链接（10 分钟有效，无需安装 Tailscale）："
    echo "$join_url"
    echo "或手动 CLI 入网密钥："
    echo "$net_key"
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
  *) die '用法：mesh.sh up 域名 | join-link [设备名] | invite | join 域名 | pair [设备名] [分钟] | sessions | revoke-session 会话ID | nodes | revoke 设备ID | migrate-legacy | down' ;;
esac
