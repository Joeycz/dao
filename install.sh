#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_ROOT"

cmd=${1:-local}
shift || true

export npm_config_registry=${NPM_REGISTRY:-https://registry.npmmirror.com}
export ELECTRON_MIRROR=${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}
BACKUP_DIR="${DAO_BACKUP_DIR:-$HOME/.dao-backups}"

die() { echo "[dao] 错误：$*" >&2; exit 1; }
info() { echo "[dao] $*"; }

# Preserve active deployment mode (Private Mesh overlay vs docker-local) across all lifecycle commands!
build_compose_cmd() {
  COMPOSE_CMD=(docker compose --project-directory "$REPO_ROOT" -f "$REPO_ROOT/compose.yaml")
  if [[ -f "$REPO_ROOT/deploy/mesh/.env.mesh" ]]; then
    local mesh_host mesh_tls
    mesh_host=$(sed -n 's/^DAO_MESH_HOST=//p' "$REPO_ROOT/deploy/mesh/.env.mesh")
    mesh_tls=$(sed -n 's/^DAO_MESH_TLS=//p' "$REPO_ROOT/deploy/mesh/.env.mesh")
    export DAO_MESH_HOST="${mesh_host:-mesh.invalid}"
    COMPOSE_CMD+=(-f "$REPO_ROOT/deploy/mesh/compose.yaml")
    if [[ ${mesh_tls:-acme} == proxy ]]; then
      COMPOSE_CMD+=(-f "$REPO_ROOT/deploy/mesh/compose.proxy.yaml")
    fi
  fi
  if [[ -f "$REPO_ROOT/.env" ]]; then
    COMPOSE_CMD+=(--env-file "$REPO_ROOT/.env")
  fi
}

dc() {
  build_compose_cmd
  "${COMPOSE_CMD[@]}" "$@"
}

is_docker_running() {
  command -v docker >/dev/null 2>&1 \
    && docker info >/dev/null 2>&1 \
    && [[ -n "$(dc ps -q dao 2>/dev/null)" ]]
}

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

migrate_browser_profile_uid() {
  bash "$REPO_ROOT/deploy/migrate-browser-profile.sh"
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

运维与生命周期命令（自动保持当前 docker / mesh 部署模式）：
  ./install.sh status             查看服务与容器运行状态
  ./install.sh start              启动服务
  ./install.sh stop               停止服务（保留全部业务数据）
  ./install.sh update             先强制备份再升级重建（备份失败将中止升级）
  ./install.sh backup [输出路径]  备份至仓库外 ~/.dao-backups/（0600 权限，含 SHA-256 校验清单）
  ./install.sh restore <备份包> [--docker|--local]
                                  校验完整性并恢复（恢复后默认注销旧会话以防吊销设备复活）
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
    info '启动本机 Dao 服务（http://127.0.0.1:'"${DAO_PORT:-5370}"'）...'
    exec node --env-file-if-exists=.env packages/server/main.ts
    ;;
  docker)
    preflight_host
    check_docker
    check_port_free
    prompt_env_key_if_missing
    migrate_browser_profile_uid
    info '安全建议：推荐部署在独立、不存放宿主机敏感数据的干净服务器上。'
    info '正在构建并启动 Dao（隔离控制面 + 统一智能体工作站：沙箱与云端浏览器）...'
    docker compose --project-directory "$REPO_ROOT" -f "$REPO_ROOT/compose.yaml" up -d --build --wait --remove-orphans
    info 'Dao 已就绪：http://127.0.0.1:'"${DAO_PORT:-5370}"
    if [[ -t 1 ]]; then
      info '签发首次一次性配对码（30 分钟有效）：'
      docker compose --project-directory "$REPO_ROOT" -f "$REPO_ROOT/compose.yaml" exec -T dao node packages/server/main.ts pair docker-init 30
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
      dc ps
    fi
    if [[ -f "$REPO_ROOT/deploy/mesh/.env.mesh" ]]; then
      info "当前模式：Private Mesh ($(sed -n 's/^DAO_MESH_HOST=//p' "$REPO_ROOT/deploy/mesh/.env.mesh"))"
    elif command -v curl >/dev/null 2>&1; then
      curl -fsS "http://127.0.0.1:${DAO_PORT:-5370}/api/health" 2>/dev/null && echo || echo '[dao] 本机端口未响应'
    fi
    ;;
  start)
    check_docker
    migrate_browser_profile_uid
    dc up -d --wait --remove-orphans
    ;;
  stop)
    check_docker
    dc stop
    ;;
  update)
    preflight_host
    if is_docker_running; then
      info '升级前强制执行备份（备份失败将中止升级）...'
      mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
      "$REPO_ROOT/install.sh" backup "$BACKUP_DIR/pre-update-$(date +%Y%m%d-%H%M%S).tar.gz"
      if [[ -d .git ]]; then
        info '拉取最新代码...'
        git pull --ff-only || die 'git pull 失败，请先处理本地修改后重试。'
      fi
      migrate_browser_profile_uid
      dc up -d --build --wait --remove-orphans
      info 'Docker 实例升级完成（已自动保持原部署模式与数据卷）。'
    else
      check_node
      if [[ -f "${DAO_HOME:-.dao}/dao.db" ]]; then
        info '升级前强制执行本机数据备份（备份失败将中止升级）...'
        mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
        "$REPO_ROOT/install.sh" backup "$BACKUP_DIR/pre-update-$(date +%Y%m%d-%H%M%S).tar.gz"
      fi
      if [[ -d .git ]]; then
        info '拉取最新代码...'
        git pull --ff-only || die 'git pull 失败，请先处理本地修改后重试。'
      fi
      npm ci --ignore-scripts --no-audit --no-fund
      npm run build
      info '本机版本构建完成，重启服务即可生效。'
    fi
    ;;
  backup)
    out=${1:-"$BACKUP_DIR/dao-backup-$(date +%Y%m%d-%H%M%S).tar.gz"}
    mkdir -p "$(dirname "$out")"
    chmod 700 "$(dirname "$out")" 2>/dev/null || true
    if is_docker_running; then
      dc exec -T dao node packages/server/main.ts backup /tmp/dao-backup.tar.gz
      dc cp dao:/tmp/dao-backup.tar.gz "$out"
      dc exec -T dao rm -f /tmp/dao-backup.tar.gz
      chmod 600 "$out"
      info "Docker 实例已在线备份至：${out}（权限 0600，请妥善保管）"
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts backup "$out"
      chmod 600 "$out"
    fi
    ;;
  restore)
    archive=${1:-}
    target_mode=${2:-}
    [[ -n $archive && -f $archive ]] || die '请指定存在的备份文件路径，例如：./install.sh restore ~/.dao-backups/dao-backup.tar.gz [--docker|--local]'
    if [[ $target_mode == --docker ]] || [[ -z $target_mode && $(command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker volume inspect dao_data >/dev/null 2>&1 && echo yes || echo no) == yes ]]; then
      check_docker
      info '停止 Docker 服务以执行一致性卷恢复...'
      dc stop
      tmp_restore=$(mktemp -d)
      trap 'rm -rf "$tmp_restore"' EXIT
      DAO_HOME="$tmp_restore/restored" node packages/server/main.ts restore "$archive"
      # Atomic staged swap inside volumes: stage -> chown 1000:1000 -> verify SQLite integrity as node -> swap -> cleanup.
      # Any failure during staging or swap automatically rolls back the previous live data untouched.
      docker run --rm \
        -v "$tmp_restore/restored:/src:ro" \
        -v dao_data:/dst_data \
        -v dao_workspace:/dst_ws \
        "${DAO_NODE_IMAGE:-node:24-bookworm-slim}" bash -euo pipefail -c '
          STAMP="$$-$(date +%s)"
          STAGE_DATA="/dst_data/.restore-stage-$STAMP"
          OLD_DATA="/dst_data/.pre-restore-$STAMP"
          STAGE_WS="/dst_ws/.restore-stage-$STAMP"
          OLD_WS="/dst_ws/.pre-restore-$STAMP"
          SWAPPED_DATA=0
          SWAPPED_WS=0

          rollback() {
            if [ "$SWAPPED_WS" = "1" ] && [ -d "$OLD_WS" ]; then
              find /dst_ws -mindepth 1 -maxdepth 1 ! -name ".pre-restore-$STAMP" -exec rm -rf {} + || true
              find "$OLD_WS" -mindepth 1 -maxdepth 1 -exec mv {} /dst_ws/ \; || true
              rmdir "$OLD_WS" 2>/dev/null || true
            fi
            if [ "$SWAPPED_DATA" = "1" ] && [ -d "$OLD_DATA" ]; then
              rm -rf /dst_data/dao.db /dst_data/dao.db-wal /dst_data/dao.db-shm /dst_data/memory /dst_data/sessions || true
              find "$OLD_DATA" -mindepth 1 -maxdepth 1 -exec mv {} /dst_data/ \; || true
              rmdir "$OLD_DATA" 2>/dev/null || true
            fi
            rm -rf "$STAGE_DATA" "$STAGE_WS" 2>/dev/null || true
          }
          trap rollback ERR

          # 1. Stage restored files strictly (no ignored copy failures)
          mkdir -p "$STAGE_DATA" "$STAGE_WS"
          cp -a /src/dao.db "$STAGE_DATA/dao.db"
          if [ -d /src/memory ]; then cp -a /src/memory "$STAGE_DATA/memory"; fi
          if [ -d /src/sessions ]; then cp -a /src/sessions "$STAGE_DATA/sessions"; fi
          if [ -d /src/workspace ]; then cp -a /src/workspace/. "$STAGE_WS/"; fi

          # 2. Align UID/GID with container runtime user (node 1000:1000) and verify DB integrity as node BEFORE touching live data
          chown -R 1000:1000 "$STAGE_DATA" "$STAGE_WS"
          su -s /bin/sh node -c "node -e '\''import { DatabaseSync } from \"node:sqlite\"; const d = new DatabaseSync(\"$STAGE_DATA/dao.db\"); const r = d.prepare(\"PRAGMA integrity_check\").get(); d.close(); if (!r || r.integrity_check !== \"ok\") process.exit(1);'\'' && touch \"$STAGE_DATA/.w\" && rm -f \"$STAGE_DATA/.w\" && touch \"$STAGE_WS/.w\" && rm -f \"$STAGE_WS/.w\""

          # 3. Preserve existing live data on the same volume, then atomically swap staged data into place
          mkdir -p "$OLD_DATA" "$OLD_WS"
          for item in dao.db dao.db-wal dao.db-shm memory sessions; do
            if [ -e "/dst_data/$item" ]; then mv "/dst_data/$item" "$OLD_DATA/"; fi
          done
          SWAPPED_DATA=1
          mv "$STAGE_DATA/dao.db" /dst_data/dao.db
          [ -d "$STAGE_DATA/memory" ] && mv "$STAGE_DATA/memory" /dst_data/memory
          [ -d "$STAGE_DATA/sessions" ] && mv "$STAGE_DATA/sessions" /dst_data/sessions
          rmdir "$STAGE_DATA"

          find /dst_ws -mindepth 1 -maxdepth 1 ! -name ".restore-stage-$STAMP" ! -name ".pre-restore-$STAMP" -exec mv {} "$OLD_WS/" \;
          SWAPPED_WS=1
          find "$STAGE_WS" -mindepth 1 -maxdepth 1 -exec mv {} /dst_ws/ \;
          rmdir "$STAGE_WS"

          # 4. Final post-swap read-write check as runtime user, then remove pre-restore backup
          su -s /bin/sh node -c "node -e '\''import { DatabaseSync } from \"node:sqlite\"; const d = new DatabaseSync(\"/dst_data/dao.db\"); const r = d.prepare(\"PRAGMA integrity_check\").get(); d.close(); if (!r || r.integrity_check !== \"ok\") process.exit(1);'\''"
          trap - ERR
          rm -rf "$OLD_DATA" "$OLD_WS"
        '
      dc up -d --wait --remove-orphans
      info 'Docker 数据卷恢复完成（旧设备会话已安全注销，请运行 ./install.sh pair 重新配对设备）。'
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts restore "$archive"
      info '本机数据目录恢复完成（旧设备会话已安全注销，请重新配对设备）。'
    fi
    ;;
  doctor)
    if is_docker_running; then
      dc exec -T dao node packages/server/main.ts doctor
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts doctor
    fi
    ;;
  pair)
    label=${1:-new-device}
    ttl=${2:-10}
    if is_docker_running; then
      dc exec -T dao node packages/server/main.ts pair "$label" "$ttl"
    else
      check_node
      node --env-file-if-exists=.env packages/server/main.ts pair "$label" "$ttl"
    fi
    ;;
  uninstall)
    check_docker
    dc down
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
