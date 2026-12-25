# 道（dao）— 自部署单会话自主智能体运行时

*Self-Hosted Single-Session Autonomous Agent Runtime for Individuals & Enterprises*

> **执（zhi）** 负责「执会话之端」——本地优先的 AI 编程会话归档与跨工具无损续聊；
> **道（dao）** 负责「大道至简」——全云端执行、单会话单智能体、零信任私网、外围纵深隔离与确定性审批门禁的自部署个人与企业助理。

---

## 为什么做 `dao`

1. **终端 CLI 智能体太脆弱**：需要人实时盯着，合上笔记本即中断，缺乏后台队列、长期记忆与可审计的副作用门禁。
2. **多会话 / 多 Bot 平台太重**：大量项目文件夹、多 Bot 交接与多端重壳带来极高的心智与维护成本，且容易在安全边界上妥协。
3. **云端个人智能体不可私有化**：单 Bot + 单连续时间线 + 后台隔离执行 + Sentinel 审批卡已被验证是极简高信任范式，但闭源方案强绑定公有云。

`dao` 的目标很明确：**用极简的单会话交互范式，承载完整的长周期自主执行能力（多模型、长期记忆、子任务隔离、MCP 连接器、定时巡检、云端浏览器、受控桌面操控）与零信任纵深防御，做一套个人开箱即用、企业可按单元（Single-Cell → Multi-Cell）横向扩展的自部署方案。**

---

## 核心能力矩阵（`v0.8.0` 已完整落地）

| 版本里程碑 | 核心能力 | 关键安全与工程机制 |
| --- | --- | --- |
| **`v0.1.0`** | 单会话内核、零信任私网与云端引导 | SQLite WAL + `user_version` 迁移、游标分页 + `artifacts` 懒加载、增量 SSE（`job.delta` / `Last-Event-ID`）、三权解耦一次性配对码、Desktop 云服务部署引导（阿里云/腾讯云/火山引擎/华为云/Docker + `dao://connect`） |
| **`v0.2.0`** | 工位全自主 + 外围零信任纵深防御 | 完整 `ls / find / grep / read / write / edit / bash`、`dao-sandbox` 独立容器（零 `/data`、零 API Key）、控制面出境 LLM 代理（`llm-proxy.ts`）、本机内核调用者进程防伪（`localcaller.ts`） |
| **`v0.3.0`** | 单会话长周期运行底座 | **多模型角色路由与自动降级**（`primary` / `fast` / `vision` + Token 用量统计）、**真长期记忆与 LLM 预压缩刷新**（`memory_search/save/list/forget` + `CompactionDivider`）、**`sub_run` 隔离上下文子任务**（原始产物落 `artifacts`）、**运行中实时插话纠偏**（Live Steering `POST /api/jobs/:id/steer`） |
| **`v0.4.0`** | 外部连接器、凭证金库与主动巡检 | **标准 MCP Host**（`@modelcontextprotocol/sdk`，Stdio & Streamable HTTP）、内置 **`web_fetch` / `web_search`**、**三级凭证金库**（`auto` / `ask` / `never` + `credential://` 出站边界注入 + **Live Accesses 一键急停**）、**Cron 定时调度 + 确定性 Cheap Gate**（无变化 0 Token 跳过） |
| **`v0.5.0`** | 云端隔离浏览器（Browser Use） | 独立 `dao-browser` 容器（`Dockerfile.browser` + `compose.browser.yaml`）、纯 Node 24 原生 WebSocket CDP 驱动 + **ARIA 无障碍元素树快照（`@eN`）**、敏感站点（云控制台/银行/支付/登录）强制审批与**每轮结束 / 30m 空闲自动清空 Cookies 与 Storage**、截图归档 `artifacts` 预览 |
| **`v0.6.0`** | 本机桌面操控（Computer Use） | Desktop 反向控制通道（`DeviceChannel`）+ **`cua-driver` 无障碍树操控**、**Dreamshift 式本地硬开关守卫（Local Guard）**：默认关闭、仅人类在 Desktop 本地确认开启限时租约、**服务端永不可远程静默开启**、`Cmd/Ctrl+Shift+K` 与远端双向一键急停；高敏应用（钥匙串/系统设置/终端）二次审批；预留 `RealtimeStreamDriver` 接口以平滑对接未来 Skydive 类 WebRTC 实时视觉模型 |
| **`v0.7.0`** | 可接管远程浏览器、隐私盲填与全能开发沙箱 | **Xvfb 有头云端浏览器容器**（SwiftShader WebGL、去 `HeadlessChrome` UA、`--disable-blink-features=AutomationControlled`、默认编排开箱即用）；**Agent 完整 12 项浏览器工具**（含 `press/scroll/wait/tabs` + 自主模式低打断，仅不可逆高危点击审批）；**隐私盲填弹框**（`browser_request_secret_input`，CDP Isolated World 校验权威域名直填、绝不入模入库、自动擦除页面回显、支持一键存金库）；**远程浏览器实时接管**（`browser_request_takeover` + 右上角随时接管，CDP Screencast 实时画面 + 鼠标/滚轮/中文 IME 转发 + 保留登录态 30m 选项）；**持久化开发工位沙箱**（`Dockerfile.sandbox` 开放 `/home/node` 自由装 `npm/pip/venv` 与常用研发工具链，仍保持零 `/data`/零密钥物理隔离）+ `deploy/cloud-init.yaml` 零 SSH 云主机初始化 |
| **`v0.8.0`** | 克制三栏工作台、对话内嵌浏览器预览卡与独立设置页 | **左侧极窄图标导航栏**（仅保留真实已落地入口：对话 / 远程浏览器 / 长期记忆 / 连接与金库 / 定时巡检 / 批准记录 / 设置）；**对话时间线内嵌浏览器预览卡片**（`job.artifact` 实时推送截图缩略图，点「打开预览」在右侧边栏并排拉起实时远程浏览器）；**右侧可折叠工作抽屉**（默认收起，支持「批准记录 + 生效租约急停」「远程浏览器并排接管（支持一键全屏）」「运行态」三标签切换）；**独立完整设置页**（替代拥挤小弹窗，按常规与权限 / 多模型路由 / 设备与配对 / 浏览器与桌面分栏扩展） |

- ✅ **自动化验证**：**34 项**覆盖存储迁移、配对限流、沙箱隔离、进程防伪、多模型故障转移、预压缩刷新、`sub_run`、实时插话、真实 Stdio MCP Server、三级金库与急停、Cheap Gate、CDP ARIA 浏览器、Isolated World 隐私盲填、实时 Screencast 接管与中文输入、Desktop Local Guard 及 Web 端到端的回归测试全部通过。

---

## 快速体验（开发与自部署）

### 前置依赖
- Node.js `>= 24.12.0`（或 Docker / Docker Compose）
- DeepSeek API Key（或任意 OpenAI-compatible 端点，配对后亦可直接在 Web 界面热配置多模型）

### 本机开发启动
```bash
cp .env.example .env
./install.sh server
# 生成新设备一次性配对码（默认 10 分钟有效，用完即焚）
node packages/server/main.ts pair
```

### Docker 三容器完整启动（控制面 + 开发工位沙箱 + Xvfb 云端浏览器）
```bash
# 默认一键拉起 dao 控制面 + dao-sandbox 持久化开发沙箱 + dao-browser (Xvfb 有头浏览器)
./install.sh docker

# 新购 Ubuntu 24.04 云主机零 SSH 初始化：直接将 deploy/cloud-init.yaml 贴入云厂商 User Data
```

### 自建 Headscale 零信任私网部署
```bash
# 公网 443 自动签发证书模式
./deploy/mesh/mesh.sh up mesh.example.com

# 国内云主机无 443 / 前置 Nginx·Caddy 反代模式
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# 邀请设备入网 & 签发 10 分钟一次性应用配对码
./deploy/mesh/mesh.sh invite
./deploy/mesh/mesh.sh pair
```

### 运行检查与测试
```bash
npm run check
npm test
```

---

## 文档索引

- [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md)
- [02 — Dao 架构、执行器、私网与零信任安全设计方案](docs/02-architecture-and-security-design.md)
- [03 — Dao 技术选型、工程清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)
- [architecture-diagram.html](docs/architecture-diagram.html) — 单文件可交互式 `v0.6.0` 架构设计图（浏览器打开即可查看分层拓扑、安全边界与 6 条核心链路动态演练）

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
