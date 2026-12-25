# 03 — 技术选型、目录规划与分阶段路线图

> 本文档确立 `dao`（道）的技术栈选型依据、未来的模块化目录蓝图、分阶段交付里程碑、反膨胀红线，以及**进入 Phase 1 编码前需要拍板的 4 个核心决策**。

---

## 1. 技术选型与取舍论证

| 层次 | 选型 | 选择理由 | 被否决方案与取舍原因 |
| --- | --- | --- | --- |
| **控制平面与运行时** | **Node.js 22+ · TypeScript (ESM, strict) · Fastify 5 · Zod 4** | 与 `@modelcontextprotocol/sdk`、Playwright、WebAuthn、钉钉/飞书 SDK 生态无缝契合；与作者主力全栈及 Dreamshift `server/` 一致，迭代快且类型契约严谨；Fastify 插件化清晰、吞吐充裕 | **Rust / Go**：虽然适合 `zhi` 这类纯本地 CLI/扫描器，但编写大量 OAuth、MCP 连接器、IM SDK 与浏览器编排胶水代码的迭代速度显著慢于 TS；核心沙箱边界交由 OCI 容器与内核完成，不需要靠语言本身充当隔离层 |
| **存储与全文检索** | **SQLite（`WAL` 模式，`better-sqlite3` 或 `node:sqlite`）+ FTS5（CJK 分词）+ 明文 Markdown** | 零外部依赖，个人 `docker compose up` 或单命令即可启动；单 Cell 并发写入在 WAL 下足够可靠；复用 `zhi` 验证过的中文 FTS5 方案与 Dreamshift 兼容的 Markdown 记忆目录 | **PostgreSQL / Redis / 独立向量库**：在单机与个人自部署场景属于过度基建，大幅抬高部署门槛；企业多 Cell 场景天然按 Cell 拆分独立 SQLite 文件，故障域反而更小 |
| **前端界面** | **React 19 · TypeScript · Vite · Tailwind CSS（响应式 PWA）** | 一套代码同时覆盖桌面宽屏与手机主屏幕安装；支持键盘优先操作（如 Dreamshift 的 `1–9` 审批快捷键）、WebAuthn Passkey 与 Web Push 通知 | **Electron / iOS Swift / Android Kotlin**：多端 UI 对等会带来数倍维护负担，是单人及精干团队最大的时间黑洞 |
| **沙箱与执行器** | **Rootless Docker / OCI CLI 封装 + 受限子进程驱动** | 直接复用操作系统级容器隔离（`--cap-drop=ALL`、只读根、网络受控），零额外重型 Docker SDK 依赖；本机无 Docker 时优雅降级为受限进程驱动 | **自研 VM / Firecracker 集群**：对个人自部署与初期 MVP 过重，可作为未来企业托管版可选驱动 |
| **工具与浏览器协议** | **官方 `@modelcontextprotocol/sdk`（Stdio & Streamable HTTP）+ Playwright** | 直接接入社区存量 MCP 工具生态，避免造私有插件协议；受控浏览器与敏感站点清理可确定性测试 | **私有工具协议**：生态封闭且增加维护负担 |
| **秘密存储** | **macOS Keychain / Linux AES-256-GCM 加密文件（或 root 只读目录）** | 无外部 SaaS 依赖；密钥永不写入 `.env` 给子进程继承或落入日志 | **明文 JSON / 环境变量直传 Agent**：一旦遭遇 Prompt Injection 即全盘泄露 |

---

## 2. 未来编码阶段的模块化目录蓝图

> 注：**当前 Phase 0 不创建以下源码目录或空文件**，仅作架构对齐与后续编码蓝图。

```text
dao/
├── README.md
├── LICENSE
├── .gitignore
├── docs/
│   ├── 01-landscape-and-benchmark-research.md
│   ├── 02-architecture-and-security-design.md
│   └── 03-tech-stack-and-phased-roadmap.md
├── packages/                        # [Phase 1 创建]
│   ├── shared/                      # Zod 契约、事件模型、策略 Schema、Error 枚举
│   ├── server/
│   │   ├── app.ts                   # Fastify 实例、Host/Origin 校验、Unix Socket 监听
│   │   ├── db/                      # SQLite WAL Schema、迁移、Idempotency 缓存、FTS5 索引
│   │   ├── timeline/                # 单主时间线存储、Main Serial Lane、SSE 广播与心跳
│   │   ├── runner/                  # JobRun 状态机、Sub-Run 隔离、Stop-Judge、看门狗、Handover
│   │   ├── relay/                   # [Phase 2] Stdio Relay 进程与 offset 热续接
│   │   ├── engines/                 # ModelEngine 接口：Native API Tool-Loop / CLI Adapter
│   │   ├── executors/               # ExecutorDriver：LocalProcess / ContainerExecutor
│   │   ├── sentinel/                # 确定性策略求值器、Approval Broker (rev 绑定)、Live Accesses
│   │   ├── vault/                   # Sealed Vault、Surrogate Handle 映射、带外 HTTP 凭证代理、Secret Scrubber
│   │   ├── callers/                 # 内核级本地调用者进程校验 (SO_PEERCRED / lsof, Fail-Closed)
│   │   ├── memory/                  # Markdown 读写、Pre-Compaction Flush、Secret 扫描、.trash
│   │   ├── scheduler/               # Cron 调度与确定性 Cheap Gate
│   │   ├── browser/                 # [Phase 2] Playwright 受控实例与敏感站点会话自动擦除
│   │   └── channels/                # [Phase 2] 钉钉 Stream / 飞书 / Telegram / Web Push 适配器
│   └── web/                         # React 19 响应式 PWA（单主时间线、审批卡、Live Accesses、审计回放）
├── deploy/                          # [Phase 1/2 创建]
│   ├── docker-compose.yml           # 个人一键自部署（单容器 + SQLite 卷）
│   ├── docker-compose.mesh.yml      # Private Mesh Profile（Tailscale/Headscale Sidecar）
│   └── org-policy.example.json      # [Phase 3] 企业强制策略覆盖模板
└── tests/                           # 策略引擎/状态机/防伪校验单测 + Playwright E2E
```

---

## 3. 分阶段研发路线图（防止摊子铺大烂尾）

### Phase 0 — 调研与架构定稿（当前已完成）
- 完成 Meta Muse、Dreamshift、OpenClaw、Letta、OpenHands 及自有项目 `zhi` 深度调研；
- 输出总体架构、单会话分层记忆、私网接入 Profile、零信任安全模型与技术栈规划。

### Phase 1 — v0.1 Kernel MVP（目标：7–10 天可交付、可运行、可核验）
只打穿最硬的垂直闭环，确保每一行代码都扎实可测试：
- [ ] **单主时间线 PWA**：消息流 + `JobCard` 折叠进度卡 + `ApprovalCard` 审批卡 + `DoneCard` 交付摘要 + 一键终止；
- [ ] **双车道执行器**：Main Serial Lane 轻量响应 + 隔离的后台 `JobRun` Sub-Run（Native API Tool-Loop + 标准 MCP Client）；
- [ ] **Sentinel 核心门禁**：确定性 `allow | ask | deny` 策略引擎 + 参数 `rev` 绑定 + Live Accesses 一键吊销 + 不可篡改 `audit_events` 审计回放；
- [ ] **带外凭证代理（Surrogate Handle）**：内置示例 HTTP/GitHub 工具，模型只见虚拟引用，真实 Token 仅在宿主机边界注入 + 双向 Secret Scrubber；
- [ ] **同机进程防伪**：本机回环调用者校验（Fail-Closed 拒绝 Agent 自批）；
- [ ] **三层透明记忆**：Markdown 记忆读写（含 Secret 扫描）、压缩前强刷与 SQLite FTS5 中文检索；
- [ ] **韧性与部署**：`Idempotency-Key` + SSE 20s 心跳断线重连 + `docker-compose.yml` 一键自部署 + 核心安全边界单元测试与 Playwright E2E。

### Phase 2 — 容器沙箱、受控浏览器与零公网移动审批（v0.2）
- [ ] **`ContainerExecutor` + 出站代理网关**：Rootless OCI 容器默认隔离，全流量经宿主机 Sentinel 域名白名单代理；
- [ ] **Playwright 受控浏览器**：高敏站点回合结束自动清痕；
- [ ] **零公网移动端审批**：接入 **钉钉 Stream**（及可选飞书/Telegram）长连接收发任务与审批卡；补充 **WebAuthn Passkey** 生物验证审批与 RFC 8291 Web Push；
- [ ] **CLI 引擎与 Relay 热续接**：接入 Claude Code / Codex CLI 适配层与 `stdio` Relay（重启不断任务），以及定时巡检 Cheap Gate。

### Phase 3 — 企业级 Multi-Cell 管控与治理（v0.3+）
- [ ] **`org-policy.json` 企业强制策略层**（子 Cell 只读叠加，只能收紧不能放宽）；
- [ ] **OIDC / SSO 企业身份集成**与 Multi-Cell 部署编排 CLI；
- [ ] **预算熔断与集中审计导出**（对接企业 SIEM / 可观测平台）；
- [ ] **Tailscale / Headscale 一键私网组网模板**与完整自部署安全审计清单。

---

## 4. 反膨胀红线（Explicit Non-Goals）

在 v0.1–v0.2 阶段，以下事项**明确不做**：
- 不做多会话文件夹迷宫、多人共享聊天室或多 Bot 团队协作 UI；
- 不自研原生 iOS / Android / Electron 桌面壳或私有 Go VPN 协议栈；
- 不引入任何必选的重型外部基础设施（无 Postgres、无 Redis、无 Elasticsearch、无独立向量库）；
- 不允许任何绕过 Sentinel 的“全自动静默提权”后门或让 LLM 自我批准高风险操作；
- 不在没有单测和 E2E 验证的情况下宣称安全边界生效。

---

## 5. 开工前待拍板的 4 个关键决策

在启动 Phase 1 编码前，请确认以下 4 项取舍：

1. **Phase 1 默认模型驱动**：
   - *推荐*：先做轻量的 **Native API Tool-Loop（Anthropic / OpenAI 兼容 + 标准 MCP Host）**——每次工具调用都能同步精准拦截，不依赖宿主机安装第三方 CLI；Phase 2 再加 Claude Code / Codex CLI 适配层。
   - *备选*：Phase 1 直接包装本机 Claude Code / Codex CLI 进程。
2. **首个端到端标杆演示场景（选 1–2 个打穿）**：
   - *推荐*：① **网页/信息源调研与监控 → 生成结构化报告 → 命中审批卡后外发通知**；② **接入 GitHub API（带外 Surrogate Token 注入）→ 只读检索自动放行，创建 Issue/写入动作触发审批卡**。
   - *备选*：优先面向本地开发脚本 / 运维自动化场景。
3. **移动端带外审批首接渠道**：
   - *推荐*：**PWA + 钉钉 Stream**（国内个人与企业均零公网入站端口配置，可复用既有经验）。
   - *备选*：**PWA + Telegram Bot** 或 **PWA + 飞书长连接**。
4. **GitHub 仓库可见性节奏**：
   - *推荐*：先在本地 / Private 仓库完成 Phase 1（v0.1 可运行 + 有真实截图/Demo + 安全测试全绿）后再公开为 Public，避免出现早期空仓库。
   - *备选*：直接创建 Public 仓库同步公开演进。
