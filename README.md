# 道（dao）— 自部署单会话自主智能体运行时

*Self-Hosted Single-Session Autonomous Agent Runtime for Individuals & Enterprises*

> **执（zhi）** 负责「执会话之端」——本地优先的 AI 编程会话归档与跨工具无损续聊；
> **道（dao）** 负责「大道至简」——全云端执行、单会话单智能体、零信任私网、外围纵深隔离与确定性审批门禁的自部署个人与企业助理。

---

## 为什么做 `dao`

1. **终端 CLI 智能体太脆弱**：需要人实时盯着，合上笔记本即中断，缺乏后台队列、长期记忆、主动通知与可审计的副作用门禁。
2. **多会话 / 多 Bot 平台太重**：大量项目文件夹、多 Bot 交接与重壳管理后台带来极高的心智与维护成本。
3. **云端个人智能体不可私有化**：单 Bot + 单连续时间线 + 后台隔离执行 + 审批卡已被验证是极简高信任范式，但闭源方案强绑定公有云。

`dao` 的目标是：**安装足够简单、部署完全自主、运行足够可靠、权限值得信任、交互足够自然**——任何个人或企业都能自部署的 Muse 式个人自主助理。

---

## 核心能力矩阵（`v0.9.0` 工程收敛版）

| 版本里程碑 | 核心能力 | 关键安全与工程机制 |
| --- | --- | --- |
| **`v0.1.0`** | 单会话内核、零信任私网与云端引导 | SQLite WAL + 版本化迁移、游标分页 + `artifacts` 懒加载、增量 SSE、三权解耦一次性配对码、Desktop 云服务引导 |
| **`v0.2.0`** | 工位全自主 + 外围零信任纵深防御 | 完整工作区工具、`dao-sandbox` 独立容器（零 `/data`、零 API Key）、控制面出境 LLM 代理（`llm-proxy.ts`）、本机内核调用者防伪（`localcaller.ts`） |
| **`v0.3.0`** | 单会话长周期运行底座 | 多模型角色路由与自动降级、真长期记忆与 LLM 预压缩刷新、`sub_run` 隔离上下文子任务、运行中实时插话纠偏 |
| **`v0.4.0`** | 外部连接器、凭证金库与主动巡检 | 标准 MCP Host（Stdio & Streamable HTTP）、内置 `web_fetch` / `web_search`、三级凭证金库（`auto`/`ask`/`never` + 一键急停）、Cron + 确定性 Cheap Gate |
| **`v0.5.0`–`v0.7.0`** | 可接管云端浏览器、隐私盲填与受控桌面操控 | Xvfb 有头浏览器容器、ARIA 树（`@eN`）、CDP Isolated World 隐私盲填、Screencast 实时接管与中文 IME、Desktop 反向通道 + Local Guard（`cua-driver`） |
| **`v0.8.0`** | 克制三栏工作台与独立设置页 | 极窄图标导航栏、对话内嵌实时浏览器预览卡、可折叠抽屉、独立四栏设置页 |
| **`v0.9.0`** | **工程稳定性、安全纵深加固与体验收敛** | **本机无沙箱默认 `confirm-writes` + 沙箱健康探测（故障不降级本机）**；**三部署 Profile（`native-local` / `docker-local` / `private-mesh`）+ 统一 `name: dao` Compose 数据卷 + 三网段容器隔离 + POSIX 兼容 `cloud-init.yaml`**；**全连接统一会话撤销（SSE / 浏览器流 / Desktop 通道）**；**Isolated World 失败严格拒绝降级 + 分级登录态清理（普通站点保留登录，银行/云控制台自动清理）+ 接管互斥锁**；**等待态独立超时与 `waitingReason` + SSE `bootId` 重启强同步 + 不可变积压合并**；**自有客户端主动通知（Desktop 系统原生通知 + Web 通知 + 移动端推送令牌接口）**；**SQLite v4（排队模型持久化、私有模型禁止静默外溢至公有云、尝试记录）+ 统一 SSRF DNS/重定向防护 + 按源隔离凭证租约 + 容器默认禁用控制面 Stdio MCP**；**`deliver_file` 统一交付物预览与下载（含 Desktop 安全放行）**；**`doctor / backup / restore / diagnostics` 运维闭环**；**`pi.ts` 模块化拆分与移动端 v1 协议能力发现（`/api/capabilities`）** |

---

## 快速体验与自部署

所有部署模式均自动内置官方 Pi SDK，无需提前安装独立 Agent CLI，默认配置国内镜像加速（npmmirror / Electron 镜像）。

### 1. 本机快速体验（适合先试用，默认写前确认）
```bash
./install.sh local
```

### 2. Docker 完整部署（推荐：隔离控制面 + 统一智能体工作站容器）
> **部署安全建议**：请优先将 Dao 部署在一台**独立、不存放敏感宿主机数据的干净服务器**上。控制面（`dao`）与智能体工作站（`sandbox`，内置沙箱与 Xvfb 有头浏览器）运行在独立容器与隔离网络中；工作站内部共享 `/workspace` 以确保图片/视频上传与下载无阻，控制面保存的数据库、模型密钥和凭证金库与工作站物理隔离。

```bash
./install.sh docker
# 新购 Ubuntu 24.04 云主机零 SSH 初始化：直接将 deploy/cloud-init.yaml 贴入云厂商 User Data
```

### 3. 自建 Headscale 零信任私网部署（与 Docker 单机版共享同一套业务数据卷）
```bash
# 公网 443 自动签发证书模式
./install.sh mesh mesh.example.com

# 国内云主机无 443 / 前置 Nginx·Caddy 反代模式
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# 邀请设备入网 & 签发 10 分钟一次性应用配对码
./deploy/mesh/mesh.sh invite
./deploy/mesh/mesh.sh pair
```

### 4. 日常运维、在线备份与故障诊断
```bash
./install.sh status               # 查看运行状态
./install.sh doctor               # 检查 SQLite / 沙箱 / 浏览器 / 模型 / 磁盘
./install.sh backup               # SQLite VACUUM INTO 一致性快照 + SHA-256 校验（默认写入 ~/.dao-backups）
./install.sh restore <备份.tar.gz> # 停服校验完整性并恢复（默认吊销快照中旧设备会话，并保留原数据目录）
./install.sh update               # 先自动备份（失败即中止升级），再更新代码/镜像并重启
./install.sh pair [设备名]         # 签发新设备连接串
```

---

## 安全边界诚实说明

- **控制面与工作站物理隔离（推荐干净服务器部署）**：Docker / Private Mesh 模式下，控制面（`dao`）与统一智能体工作站（`sandbox`，内置沙箱工具链 + Xvfb 有头浏览器）运行在独立容器与分离网络中；工作站无 `/data`、无 `dao.db`、无真实模型 API Key、无凭证金库、无 `host-net` 路由，且控制面主动阻断内部容器 peer 访问 `dao:5370`。
- **工作站内共享信任边界**：为避免多容器文件割裂、让图片/视频上传（`browser_upload`）与浏览器下载（`/workspace/downloads/`）对普通用户顺畅无阻，工作站内的执行沙箱与云端浏览器共享同一容器与 `/workspace` 文件系统。因此推荐部署在独立干净服务器上，并避免在同一浏览器会话中登录核心云控制台/网银的同时运行不可信外部脚本。
- **本机无沙箱模式**：`native-local` 模式默认启用 `confirm-writes` 逐次确认，并结合本机内核调用者识别与高危命令拦截，但不等同于 OS 级强沙箱；高自主场景请使用 Docker 容器部署。
- **平台验证范围**：Server / Web / macOS Desktop 及 `cua-driver` CLI 已在 macOS 环境完成验证；Windows / Linux 桌面客户端的本机驱动权限尚未真机验收，详见 `docs/04-mobile-protocol-and-v09-architecture.md`。

---

## 检查与测试

```bash
npm run check
npm test
```

---

## 文档索引

- [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md)
- [02 — Dao 架构、执行器、私网与零信任安全设计方案](docs/02-architecture-and-security-design.md)
- [03 — Dao 技术选型、工程清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)
- [04 — v0.9 移动端协议 v1、长任务跨重启恢复与私网演进评估](docs/04-mobile-protocol-and-v09-architecture.md)
- [architecture-diagram.html](docs/architecture-diagram.html) — 单文件可交互式架构设计图

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
