# 03 — Dao（道）技术选型、工程清单与分阶段路线图

> **版本**：v0.6.0（与 [02-architecture-and-security-design.md](02-architecture-and-security-design.md) 严格对齐）

---

## 1. 技术选型（已锁定并落地）

| 层次 | 选型 | 选型依据 |
| --- | --- | --- |
| **服务端运行时** | **Node.js 24+ (native TS strip) · Fastify 5 · Zod 4** | 零构建直接运行服务端 TS，原生支持 `node:sqlite` 与原生 `WebSocket`，无缝衔接 Pi SDK 与 MCP 生态 |
| **持久化存储** | **SQLite (`node:sqlite`, WAL) + `PRAGMA user_version` v3 迁移 + FTS5** | 零外部数据库依赖，14 张规范化表支持在线热备；企业多用户采用 Multi-Cell 独立 SQLite |
| **Web 前端** | **React 19 · TypeScript · Vite 8 · `remark-gfm`** | 极简单会话主时间线（含 `CompactionDivider`、实时插话、多模型/记忆/连接器/定时巡检控制台），Web 与 Desktop 共用产物 |
| **桌面端** | **Electron（私网瘦客户端 + 本地 Computer Use Local Guard）** | 云端部署引导（阿里云/腾讯云/火山引擎/华为云/Docker）、远端页面零 preload 物理隔离、内置 `cua-driver` 本地硬开关守卫 |
| **执行器与多模型** | **Pi (`@earendil-works/pi-coding-agent`) + 多 Provider 角色路由与故障降级** | 统一 `ExecutorAdapter` 抽象层，支持 `primary`/`fast`/`vision` 角色分配、`sub_run` 隔离上下文、Live Steering 与出境 LLM 代理 |
| **连接器与自动化** | **`@modelcontextprotocol/sdk` + 纯 Node CDP + `cua-driver` + Cron Cheap Gate** | Stdio/HTTP 标准 MCP Host、零 Playwright 膨胀的纯 Node 24 CDP ARIA 浏览器驱动、无障碍树桌面操控与 0-Token Cheap Gate 定时巡检 |
| **零信任私网与沙箱** | **Headscale + userspace `tailscaled` + `dao-sandbox` + `dao-browser`** | 零公网 Web 端口、`0660` 共享 GID 移除 `CAP_DAC_OVERRIDE`、双/三容器物理隔离、本机内核进程防伪校验 |

---

## 2. 当前工程目录（`v0.6.0`）

```text
dao/
├── Dockerfile                                   # Dao 控制面容器（共享 GID 1001）
├── Dockerfile.sandbox                           # 独立工作区执行沙箱容器（零 /data、零密钥）
├── Dockerfile.browser                           # 独立云端无头 Chromium 容器（仅内部 CDP）
├── compose.yaml                                 # 控制面 + 沙箱双容器编排
├── compose.browser.yaml                         # 可选云端浏览器叠加编排
├── deploy/mesh/                                 # Headscale 自建零信任私网 + 国内反代模式 + mesh.sh
├── docs/
│   ├── 01-landscape-and-benchmark-research.md
│   ├── 02-architecture-and-security-design.md   # 架构、执行器与零信任纵深防御方案
│   ├── 03-tech-stack-and-phased-roadmap.md      # 本文件
│   └── architecture-diagram.html                # v0.6.0 单文件可交互式架构图
├── packages/
│   ├── shared/protocol.ts                       # ActionRequest / Provider / Secret / MCP / Schedule / SSE 契约
│   ├── server/
│   │   ├── main.ts / config.ts / db.ts          # 入口、环境变量、SQLite WAL v3 迁移器
│   │   ├── auth.ts / localcaller.ts             # 三权解耦配对、Cookie/Bearer、单设备吊销、内核进程防伪
│   │   ├── provider.ts / llm-proxy.ts           # 多模型注册表、角色路由、出境代理租约注入
│   │   ├── memory.ts                            # MEMORY.md + FTS5 + LLM 预压缩强刷 + 密钥擦除
│   │   ├── secrets.ts / web-tools.ts / mcp.ts   # 三级凭证金库 + Live Accesses、web_fetch/search、标准 MCP Host
│   │   ├── scheduler.ts                         # 5 段 Cron + 确定性 Cheap Gate
│   │   ├── sandbox-worker.ts                    # 独立沙箱 Unix Socket 执行服务
│   │   ├── browser/{sensitive-sites,cdp,tools}.ts  # 纯 Node CDP ARIA 浏览器 + 敏感站点清痕
│   │   ├── device-channel.ts / computer-tools.ts   # Desktop 反向通道 + RealtimeStreamDriver 预留 + 桌面工具
│   │   ├── timeline.ts / app.ts / notify.ts     # 单车道队列、看门狗、实时插话、增量 SSE、Fastify 路由
│   │   └── executors/{types,pi}.ts              # ExecutorAdapter 与 PiAdapter（7 工位工具 + 4 记忆工具 + sub_run）
│   ├── web/                                     # React 19 单会话前端 + 控制台
│   └── desktop/                                 # Electron 云端引导、私网瘦客户端与 computer-guard.cjs (cua-driver)
└── tests/                                       # 32 项端到端与安全边界回归测试
```

---

## 3. 分阶段交付路线图

### 已完成里程碑（`v0.1.0 → v0.8.0`）

- **`v0.1.0` — 稳固内核闭环与云端引导**
  - [x] SQLite WAL + `PRAGMA user_version` 迁移、三权解耦配对与单设备吊销、分页 + `artifacts` 懒加载 + 增量 SSE、全局幂等与 `actionHash` 强校验、90s 看门狗 + 24h 审批 TTL；
  - [x] Headscale 自建私网（公网 443 与国内反代双模式、共享 GID `0660` Socket 移除 `CAP_DAC_OVERRIDE`）；
  - [x] Desktop 云端部署引导（阿里云/腾讯云/火山引擎/华为云/Docker + `dao://connect` 一键接入）与 Web 加密热配置模型。
- **`v0.2.0` — 工位全自主 + 外围零信任纵深防御**
  - [x] 解锁 `ls / find / grep / read / write / edit / bash`，默认 `autonomous` 模式（高危命令强制审批）；
  - [x] 落地 `dao-sandbox` 双容器隔离、控制面 `llm-proxy.ts` 出境密钥注入与 `localcaller.ts` 内核进程防伪。
- **`v0.3.0` — 单会话长周期底座**
  - [x] 多模型注册表（`primary` / `fast` / `vision`）、优先级自动降级、Token 用量统计与会话快捷切换；
  - [x] 长期记忆工具（`memory_search/save/list/forget`）、Fast 模型 Pre-Compaction Flush 与 `CompactionDivider`；
  - [x] `sub_run` 上下文隔离（`SessionManager.inMemory` + 产物落 `artifacts`）与运行中实时插话（Live Steering）。
- **`v0.4.0` — 连接器生态、三级金库与主动巡检**
  - [x] 标准 MCP Host（Stdio & Streamable HTTP）+ 内置 `web_fetch` / `web_search`；
  - [x] 三级凭证金库（`auto`/`ask`/`never` + `credential://` 出站注入）与 Live Accesses 一键急停；
  - [x] 5 段 Cron 调度器 + 确定性 Cheap Gate（无变化 0 Token 跳过）。
- **`v0.5.0` — 隔离云端 Browser Use**
  - [x] 独立 `dao-browser` 容器（`Dockerfile.browser` + `compose.browser.yaml`）与纯 Node 24 CDP ARIA 无障碍快照驱动；
  - [x] 敏感站点（云控制台/金融/支付/登录）审批门禁、每轮结束及空闲自动清理 Cookies/Storage 与截图产物预览。
- **`v0.6.0` — 受控 Desktop Computer Use（`cua-driver`）**
  - [x] Desktop 反向控制通道（`DeviceChannel`）+ `computer-guard.cjs` 本地硬开关守卫（默认关闭、本地限时授权、服务端永不可静默开启、本地与远端双向急停）；
  - [x] 接入 `cua-driver` 无障碍树工具集与高敏本机应用二次审批；预留 `RealtimeStreamDriver` 接口以承接未来 Skydive 类 WebRTC 实时视觉模型。
- **`v0.7.0` — 远程浏览器实时接管、隐私盲填弹框与持久化开发工位沙箱**
  - [x] `Dockerfile.browser` 升级为默认 Xvfb 有头 Chromium（SwiftShader WebGL + 正常桌面 UA + 持久化 Profile），默认纳入 `compose.yaml` 与 `deploy/mesh/compose.yaml`；
  - [x] 补齐 Agent 12 项完整浏览器工具与系统提示词指引（自主模式仅不可逆高危动作审批），落地 CDP Isolated World 隐私盲填（`browser_request_secret_input` + 回合临时脱敏防回显）与 CDP Screencast 实时接管画布（`browser_request_takeover` + 中文 IME 转发 + 登录态保留选项）；
  - [x] `Dockerfile.sandbox` 升级为可写用户态开发工位（持久化 `/home/node` 支持自由 `npm/pip/venv` 与编译工具链，保持零 `/data`/零密钥隔离）并新增 `deploy/cloud-init.yaml`。
- **`v0.8.0` — 克制三栏工作台、对话内嵌浏览器预览卡与独立设置页**
  - [x] 重构 Web 工作台为左图标栏 + 中主画布 + 右可折叠抽屉（默认收起；包含「批准记录 + 生效租约急停」「远程浏览器并排接管」「运行态」三标签，且支持一键全屏与自动收放）；
  - [x] 协议与服务端新增 `job.artifact` 增量推送与 `mediaArtifacts` 持久化水合，对话时间线自动渲染内嵌 `BrowserPreviewCard` 截图预览卡片并联动右侧实时浏览器；
  - [x] 将所有能力视图（长期记忆 / 连接与金库 / 定时巡检）与独立 `设置页`（常规与权限 / 多模型路由 / 设备与配对 / 浏览器与桌面）升级为完整工作区页面，移除拥挤旧弹窗并适配移动端响应式折叠。

### 下一阶段演进（`v0.8+`）

- [ ] **第二执行器 `DSHAdapter`**（deepseek-harness），跨执行器切换自动归一化私有推理签名；
- [ ] **实时多模态操控**：当开源或多厂商开放 WebRTC 实时屏幕+语音 Computer Use 协议后，实现 `RealtimeStreamDriver` 插件；
- [ ] **移动端原生壳与带外推送**：基于已预留的 Bearer 鉴权 + `NotificationSink`，接入钉钉 Stream / 飞书长连接及 iOS / Android / 鸿蒙 Push Kit + 生物识别审批；
- [ ] **企业级 Multi-Cell 管控**：OIDC/SSO 网关、一人一 Cell 自动化编排、SIEM 审计导出与成本配额熔断。

---

## 4. 长期坚持的反膨胀红线

- 始终坚持单会话、单连续时间线极简交互，不退化为复杂多文件夹/多 Bot 群聊重壳；
- 所有扩展能力（Shell / HTTP / MCP / Browser / Computer Use）必须先立隔离与急停边界，再开放给模型；
- 不引入重型外部中间件（Postgres / Redis / 独立向量库），保持个人单机一键启动与企业 Multi-Cell 复制的极低运维成本。
