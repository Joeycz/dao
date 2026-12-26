#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

cmd=${1:-local}
shift || true

export npm_config_registry=${NPM_REGISTRY:-https://registry.npmmirror.com}
export ELECTRON_MIRROR=${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}

die() { echo "[dao] 错误：$*" >&2; exit 1; }
info() { echo "[dao] $*"; }

check_node() {
  command -v npm >/dev/null 2>&1 || die '未找到 npm。请先安装 Node.js 24.12+，或改用 ./install.sh docker 一键容器部署。'
  node -e 'const [maj, min] = process.versions.node.split(".").map(Number); process.exit(maj > 24 || (maj === 24 && min >= 12) ? 0 : 1)' 2>/dev/null \
    || die "需要 Node.js 24.12+（当前：$(node -v 2>/dev/null || echo 未知)），或改用 ./install.sh docker。"
}

check_docker() {
  command -v docker >/dev/null 2>&1 || die '未检测到 docker，请先安装 Docker Engine / Docker Desktop / OrbStack。'
  docker compose version >/dev/null 2>&1 || die '未检测到 docker compose 插件（需要 Docker Compose v2）。'
  docker info >/dev/null 2>&1 || die 'Docker 守护进程未运行，请先启动 Docker 后重试。'
}

preflight_host() {
  info "运行环境：$(uname -s) $(uname -m)"
  if command -v df >/dev/null 2>&1; then
    local avail_kb
    avail_kb=$(df -Pk . | awk 'NR==2 {print $4}')
    if [[ -n $avail_kb && $avail_kb -lt 1048576 ]]; then
      echo '[dao] 警告：当前磁盘可用空间不足 1 GB，构建镜像或拉取依赖可能失败。' >&2
    fi
  fi
}

check_port_free() {
  local port=${DAO_PORT:-5370}
  if command -v lsof >/dev/null 2>&1 && lsof -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[dao] 提示：端口 ${port} 当前已被占用（若为已有 Dao 实例，可直接运行 ./install.sh status 查看）。" >&2
  fi
}

prompt_env_key_if_missing() {
  if [[ ! -f .env && -z ${DEEPSEEK_API_KEY:-} && -t 0 ]]; then
    read -rsp 'DeepSeek API Key（可直接回车跳过，配对后在网页向导中加密配置）： ' key
    echo
    if [[ -n "$key" ]]; then
      [[ $key =~ ^[a-zA-Z0-9._-]+$ ]] || die 'API Key 格式无效，请检查输入（不应包含空格或引号）。'
      (umask 077; printf 'DEEPSEEK_API_KEY=%s\n' "$key" > .env)
      info '已将初始密钥以 0600 权限写入 .env。'
    fi
  fi
}

usage() {
  cat <<'EOF'
Dao (道) 自部署管理脚本（无需预先安装 Pi / Agent CLI）

部署入口（三种清晰模式）：
  ./install.sh local              本机快速体验（默认写前确认，适合先试用）
  ./install.sh docker             Docker 完整部署（含独立沙箱与云端浏览器，幂等）
  ./install.sh mesh <域名>        自建 Headscale 私网部署（与 docker 模式共享同一套数据卷）
  ./install.sh desktop            构建本机 Desktop 桌面客户端（自动走国内 Electron 镜像）

运维与生命周期命令：
  ./install.sh status             查看服务与容器运行状态
  ./install.sh start              启动 Docker 服务
  ./install.sh stop               停止 Docker 服务（保留全部业务数据）
  ./install.sh update             拉取最新代码并零丢失升级重建
  ./install.sh backup [输出路径]  在线一致性备份数据库、工作区与记忆（.tar.gz）
  ./install.sh restore <备份包>   校验并恢复备份（自动保留原数据以支持回滚）
  ./install.sh doctor             执行全面健康与隔离自检
  ./install.sh pair [设备名]      签发新设备一次性配对码与 dao://connect 连接串
  ./install.sh uninstall          仅移除容器与镜像（保留数据卷，按提示决定是否清理数据）
EOF
}

case "$cmd" in
  server|local)
    preflight_host
    check_node
    check_port_free
    prompt_env_key_if_missing
    info "使用 npm 镜像 ${npm_config_registry} 安装依赖（自动内置 Pi SDK）..."
    npm ci --ignore-scripts --no-audit --no-fund
    npm run build
    info '启动本机 Dao 服务（http://127.0.0.1:5370）...'
    exec node --env-file-if-exists=.env packages/server/main.ts
    ;;
  docker)
    preflight_host
    check_docker
    check_port_free
    prompt_env_key_if_missing
    info '正在构建并启动 Dao（控制面 + 隔离沙箱 + 云端浏览器）...'
    docker compose up -d --build --wait
    info 'Dao 已就绪：http://127.0.0.1:'"${DAO_PORT:-5370}"
    if [[ -t 1 ]]; then
      info '签发首次一次性配对码（30 分钟有效）：'
      docker compose exec -T dao node packages/server/main.ts pair docker-init 30
    fi
    ;;
  mesh)
    preflight_host
    check_docker
    domain=${1:-}
    [[ -n $domain ]] || die '请指定私网域名，例如：./install.sh mesh mesh.example.com'
    exec ./deploy/mesh/mesh.sh up "$domain"
    ;;
  desktop)
    preflight_host
    check_node
    cd packages/desktop
    info "使用国内镜像打包 Dao Desktop (${ELECTRON_MIRROR})..."
    npm ci --ignore-scripts --no-audit --no-fund
    npm run package
    info '桌面应用已生成，位于 packages/desktop/dist/。'
    ;;
  status)
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
      docker compose ps
    fi
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:${DAO_PORT:-5370}/api/health" 2>/dev/null && echo || echo '[dao] 本机 5370 未响应（若为私网 Socket 模式属正常）'
    fi
    ;;
  start)
    check_docker
    docker compose up -d --wait
    ;;
  stop)
    check_docker
    docker compose stop
    ;;
  update)
    preflight_host
    if [[ -d .git ]]; then
      info '拉取最新代码...'
      git pull --ff-only || die 'git pull 失败，请先处理本地修改后重试。'
    fi
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker compose ps -q dao >/dev/null 2>&1 && [[ -n "$(docker compose ps -q dao)" ]]; then
      info '更新前自动备份...'
      ./install.sh backup "backups/pre-update-$(date +%Y%m%d-%H%M%S).tar.gz" || true
      docker compose up -d --build --wait
      info 'Docker 版本升级完成（数据卷完整保留）。'
    else
      check_node
      npm ci --ignore-scripts --no-audit --no-fund
      npm run build
      info '本机版本构建完成，重启服务即可生效。'
    fi
    ;;
  backup)
    out=${1:-"backups/dao-backup-$(date +%Y%m%d-%H%M%S).tar.gz"}
    mkdir -p "$(dirname "$out")"
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [[ -n "$(docker compose ps -q dao 2>/dev/null)" ]]; then
      docker compose exec -T dao node packages/server/main.ts backup /tmp/dao-backup.tar.gz
      docker compose cp dao:/tmp/dao-backup.tar.gz "$out"
      docker compose exec -T dao rm -f /tmp/dao-backup.tar.gz
      chmod 600 "$out"
      info "Docker 实例已在线备份至：${out}"
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts backup "$out"
      chmod 600 "$out"
    fi
    ;;
  restore)
    archive=${1:-}
    [[ -n $archive && -f $archive ]] || die '请指定存在的备份文件路径，例如：./install.sh restore backups/dao-backup.tar.gz'
    check_node
    node --env-file-if-exists=.env packages/server/main.ts restore "$archive"
    ;;
  doctor)
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [[ -n "$(docker compose ps -q dao 2>/dev/null)" ]]; then
      docker compose exec -T dao node packages/server/main.ts doctor
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts doctor
    fi
    ;;
  pair)
    label=${1:-new-device}
    ttl=${2:-10}
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [[ -n "$(docker compose ps -q dao 2>/dev/null)" ]]; then
      docker compose exec -T dao node packages/server/main.ts pair "$label" "$ttl"
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts pair "$label" "$ttl"
    fi
    ;;
  uninstall)
    check_docker
    docker compose down
    info '已停止并移除容器（业务数据卷 dao_data / dao_workspace 已保留，如需彻底删除请手动执行 docker compose down -v）。'
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
