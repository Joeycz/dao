#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077

die() { echo "$*" >&2; exit 1; }
action=${1:-up}
domain=
if [[ $action == up || $action == join ]]; then domain=${2:-}; fi
if [[ -z $domain && -f .env.mesh ]]; then
  domain=$(sed -n 's/^DAO_MESH_HOST=//p' .env.mesh)
fi
[[ $domain =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$ ]] || die '请指定自建协调服务域名，如 mesh.sh up mesh.example.com。'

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

export DAO_MESH_HOST=$domain
owner_login=${DAO_OWNER_LOGIN:-owner@dao.invalid}
tls_mode=${DAO_MESH_TLS:-}
if [[ -z $tls_mode && -f .env.mesh ]]; then
  tls_mode=$(sed -n 's/^DAO_MESH_TLS=//p' .env.mesh)
fi
tls_mode=${tls_mode:-acme}

compose=(docker compose -f compose.yaml)
if [[ $tls_mode == proxy ]]; then compose+=(-f compose.proxy.yaml); fi
if [[ -f ../../.env ]]; then compose+=(--env-file ../../.env); fi
dc() { "${compose[@]}" "$@"; }
hs() { dc exec -T headscale headscale "$@"; }
ts() { dc exec -T gateway tailscale "$@"; }

# 每次仅签发一枚短期、单次有效的入网密钥。服务节点专用的 tag 不授予用户。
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
  up)
    command -v jq >/dev/null || die '服务端需要 jq。'
    if [[ -f .env.mesh ]] && ! grep -Fxq "DAO_MESH_HOST=$domain" .env.mesh; then
      die '检测到已有网络，请先确认原来的域名。'
    fi
    printf 'DAO_MESH_HOST=%s\nDAO_MESH_TLS=%s\n' "$domain" "$tls_mode" > .env.mesh
    dc up --build --wait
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
  *) die '用法：mesh.sh up 域名 | invite | join 域名 | pair [设备名] [分钟] | sessions | revoke-session 会话ID | nodes | revoke 设备ID | down' ;;
esac
