# 02 — Dao（道）架构、执行器、私网与零信任安全设计方案

> **版本**：v2.6（同步至 `v0.6.0` 已落地架构）
> **状态**：`v0.1.0 → v0.6.0` 单会话完整能力与零信任纵深防御均已落地并通过 32 项自动化回归测试
> **核心决策锁定**：
> 1. **全云端单一真源执行**：所有状态、记忆、工作区与执行器均运行在自部署服务端（Single-Cell）；Web、Desktop 及后续移动端全部作为无状态/轻缓存客户端通过私网同步。
> 2. **外围零信任 + 工位全自主**：放弃「改每个文件都弹窗」的低效模式，转向「工作区自由干活 + 外围强隔离」（双容器物理沙箱、出境 LLM/凭证代理、内核进程防伪、三级权限金库、敏感站点自动清痕与 Desktop 本地硬开关守卫）。
> 3. **模型无关执行与渐进演进**：以 `Pi` 为核心跑通多模型角色路由与自动降级、`sub_run` 隔离、Live Steering、标准 MCP、CDP ARIA 浏览器与 `cua-driver` 桌面操控；为未来 `DSH` 及 Skydive 类 WebRTC 实时视觉模型预留 `ExecutorAdapter` / `RealtimeStreamDriver` 标准化接口。

---

## 1. 系统边界与五条架构不变量（Invariants）

1. **One Stream, Bounded Payload**：用户始终面对单会话主时间线；大体积文件预览、工具原始输出与产出物全部剥离至独立 `artifacts` 存储按需懒加载，时间线与 SSE 流只传输轻量元数据与增量 Delta。
2. **Fail-Closed Side Effects**：任何具备外部或磁盘副作用的动作（文件写入/编辑、未来的命令执行/外发 HTTP/MCP 写入），执行前必经确定性 Sentinel 校验与人类确认；审批决议强绑定内容摘要 `actionHash`，服务中断后绝不自动重放未完成的副作用回合。
3. **Zero Public Web Surface by Default**：控制面默认仅监听共享组 `0660` Unix Socket（无公网 Web 端口，本机开发模式仅绑定 `127.0.0.1`），零信任私网与身份认证由外置 Headscale + userspace `tailscaled` 网关承担。
4. **Decoupled Identity & Least Privilege**：永久 `instance_id`、内部会话密钥 `session_secret` 与短期可轮换配对码三者物理隔离；所有容器启用 `read_only`、`cap_drop: [ALL]`、`no-new-privileges`，**禁止**为访问 Unix Socket 给网络网关授予 `CAP_DAC_OVERRIDE`。
5. **Hard Security Gate Before Shell / Network Tools**：一期在 Pi 仅开放受控 `/workspace` 文本读写时允许同容器运行；**二期一旦开放 `bash`、浏览器、MCP 或外部 HTTP 工具，必须先完成「控制面容器 vs 执行沙箱容器」物理拆分**，确保执行沙箱永远接触不到 `DEEPSEEK_API_KEY`、`dao.db`、会话密钥与第三方原始凭证。

---

## 2. 总体分层拓扑（Phase 1 落地态 + Phase 2 演进边界）

```mermaid
flowchart TD
    subgraph L1["L1 · 客户端层（全瘦客户端 · 单会话时间线）"]
        WEB["Web SPA (React 19 · 分页 + 增量 SSE + Outbox)"]
        DESK["Desktop 瘦客户端 (Electron · 可配置私网地址 · 沙箱渲染)"]
        MOB["[Phase 2] 移动端 iOS / Android / 鸿蒙 (Bearer + Push)"]
    end

    subgraph L2["L2 · 零信任自建私网层（无公网 Web 端口）"]
        HS["Headscale 控制/中继 (TLS-ALPN-01 或 反代/自签证书模式)"]
        GW["userspace tailscaled 网关 (cap_drop: ALL · 无 CAP_DAC_OVERRIDE · 仅挂 socket 卷)"]
        SOCK["Unix Socket 0660 (共享 GID · 仅透传受控身份头)"]
    end

    subgraph L3["L3 · Dao 控制平面 (Node.js 24 + Fastify + SQLite WAL)"]
        AUTH["鉴权与限流 (Cookie/Bearer · 短期配对码 · 单设备吊销 · DAO_OWNER_LOGIN)"]
        LANE["单会话串行队列 (看门狗 · 审批 TTL · 幂等表 · 优雅停机)"]
        SSE["增量事件流 (job.delta / Last-Event-ID / 连接上限)"]
        SENT["Sentinel 审批门禁 (通用 ActionRequest · actionHash 绑定 · 审计)"]
        DB["SQLite WAL + user_version 迁移 (jobs / approvals / artifacts / sessions / idempotency_keys / audit_events)"]
        MEM["记忆与压缩引擎 (上下文水位监控 · 压缩前强刷 · MEMORY.md + FTS5)"]
    end

    subgraph L4["L4 · 执行平面 (Phase 1 进程内适配 → Phase 2 物理沙箱容器拆分)"]
        ADAPT["ExecutorAdapter 抽象层 (脱敏日志 · 受控退避重试 · Checkpoint 防脑裂)"]
        PI["PiAdapter (Phase 1 默认 · DeepSeek · 受控工作区 O_NOFOLLOW)"]
        DSH["[Phase 2] DSHAdapter (deepseek-harness)"]
        WS["受控工作区 /workspace (禁隐藏/软硬链 · ctimeMs 二次核验)"]
    end

    subgraph L5["L5 · 外部服务与 Phase 2 边界代理"]
        VAULT["[Phase 2] Sealed Vault & LLM/Egress Proxy (虚拟句柄替换 + 双向擦除)"]
        LLM["DeepSeek / 兼容 LLM API"]
        PUSH["[Phase 2] 通知通道 (APNs / FCM / 鸿蒙 Push / 钉钉 Stream)"]
    end

    WEB --> HS
    DESK --> HS
    MOB -.-> HS
    HS --> GW
    GW --> SOCK
    SOCK --> AUTH
    AUTH --> LANE
    LANE --> DB
    LANE --> SSE
    LANE --> MEM
    LANE --> ADAPT
    ADAPT --> PI
    ADAPT -.-> DSH
    PI --> SENT
    SENT --> LANE
    SENT --> DB
    PI --> WS
    PI --> LLM
    LANE -.-> PUSH
    SENT -.-> VAULT
    VAULT -.-> LLM
```

---

## 3. 健壮性设计（彻底消除 P0 写放大、死锁与上下文崩溃）

### 3.1 SQLite Schema v1 与版本迁移（告别单大 JSON Blob）

移除 `PRAGMA locking_mode=EXCLUSIVE`（改用标准 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`，保证支持 `sqlite3 .backup` / Litestream 在线热备），引入 `PRAGMA user_version` 顺序迁移器，拆分为 **6 张核心表**：

| 表名 | 核心字段 | 设计目的 |
| --- | --- | --- |
| `meta` | `key TEXT PRIMARY KEY, value TEXT` | 持久化不可变的 `instance_id`、`session_secret`（与配对码完全解耦） |
| `pairing_codes` | `code_hash PRIMARY KEY, expires_at, used_at, revoked_at` | 支持短期一次性/可轮换配对码，替代永久静态密钥文件 |
| `sessions` | `id PRIMARY KEY, auth_type ('cookie'\|'bearer'), device_name, created_at, last_seen_at, expires_at, revoked_at` | 支持单设备吊销与后续原生移动端 Bearer 鉴权 |
| `jobs` | `seq INTEGER PRIMARY KEY AUTOINCREMENT, id UNIQUE, prompt, status, output, error, executor, created_at, updated_at` | 不再内联 2 MiB 预览；按 `seq` 支持高效游标分页 |
| `approvals` | `id PRIMARY KEY, job_id, kind, title, summary, target, action_hash, artifact_id, decision, created_at, decided_at, expires_at` | 通用审批记录，仅存短摘要与 `action_hash`，大内容通过 `artifact_id` 关联 |
| `artifacts` | `id PRIMARY KEY, job_id, mime_type, byte_size, sha256, content BLOB/TEXT, created_at` | 存放完整文件写入预览、Diff 与产出物，前端展开时按 `GET /api/artifacts/:id` 懒加载 |
| `idempotency_keys` | `scope_key PRIMARY KEY, request_hash, status_code, response_json, expires_at` | 统一覆盖 `POST /jobs`、`POST /approvals/:id`、`POST /jobs/:id/cancel`，15 分钟内重复重试原样回放 |
| `audit_events` | `id INTEGER PRIMARY KEY AUTOINCREMENT, actor, event_type, job_id, approval_id, detail_json, created_at` | 仅追加的脱敏审计轨迹（配对、吊销、审批决议、越界拦截、超时中止） |

### 3.2 增量同步与防断线风暴协议

彻底修复原方案「每 120ms 写整条 Job + 双倍全量快照 + `writableNeedDrain` 直接杀流」的三重放大缺陷：

1. **分页初始化 + 无重复拉取**：
   - 前端首次加载或状态失步时调 `GET /api/jobs?limit=30`（仅返回最近 30 条轻量任务与审批摘要，不含大体积 `artifact.content`），向上滚动按 `?before=<seq>&limit=30` 翻页；
   - 随后建立 `GET /api/events?after=<lastEventId>`（或携带 `Last-Event-ID` 头），**服务端建连不再重发全量历史 Snapshot**，只发送 `event: ready` 与 `after` 之后的增量事件（若游标过旧超出内存环缓冲，下发 `event: resync` 提示客户端按分页重新同步）。
2. **细粒度增量 SSE 事件**：
   - `event: job.created` — 新任务入队；
   - `event: job.delta` — 仅发送本 120ms 窗口内新增的 `delta` 文本片段（几十到几百字节），而不是重发整个 `output` 与全部审批预览；数据库只在状态切换、审批挂起、定时低频检查点（如每 2 秒）和回合结束时持久化 `output`，写入量下降两个数量级；
   - `event: job.status` — 状态流转（`queued -> running -> waiting -> completed/failed/cancelled`）；
   - `event: approval.created` / `event: approval.decided` — 审批卡创建与决议同步（仅含摘要与 `artifactId`）；
   - `event: ping` — 每 20 秒心跳。
3. **连接治理与背压保护**：
   - 每个 `session` 限制最大并发 SSE 连接数（默认 5 条，超出时淘汰最旧连接），防止多标签页泄漏；
   - 遇到 `stream.writableNeedDrain` 时允许短暂等待 `drain`（上限 5 秒）并折叠连续 `job.delta`，仅在持续不可写超时后再断开，避免移动网络轻微抖动触发重连风暴。

### 3.3 单车道队列看门狗、重试与防脑裂机制

| 故障场景 | 一期确定性保护策略 |
| --- | --- |
| **上游推理 TCP 半开 / 卡死** | **Silence Watchdog**：任务处于 `running` 态时监控最后一次收到流式事件的时间 `lastActivityAt`；超过 **90 秒**无进展自动触发 `AbortController` 并标记失败（进入 `waiting` 等待人类审批时暂停计时）。 |
| **审批单无人理会长期占位** | **Approval TTL**：每条审批默认有效期 **24 小时**（可配置），超时自动转为 `expired`（等效拒绝），释放单车道队列避免永久死锁。 |
| **容器/进程收到 `SIGTERM`** | 优雅停机给当前 `abort()` 最多 **5 秒**收尾窗口；超时强制标记任务中断、刷盘退出，防止 Docker 10 秒 `SIGKILL` 破坏文件。 |
| **DeepSeek 偶发 429 / 502 / 503** | 在 `PiAdapter` 开启有界指数退避重试（最多 3 次，2s / 5s / 10s），**仅限纯模型推理网络错误**，绝不对已执行的写文件/外部工具重放。 |
| **工具已写盘、随后总结失败（脑裂）** | 每次批准的副作用工具执行成功后，立即把该工具结果检查点写入 `sessions/checkpoint.jsonl` 并追加一条工作区变更摘要进 `jobs` / 记忆提示；即使后续总结报错，下一轮仍知晓工作区已被修改，不会失忆覆盖。 |
| **排障黑盒** | 对 UI 仍返回脱敏中文提示（绝不透出上游 Body/API Key/宿主机路径），同时向服务端 `stderr` 输出结构化脱敏诊断日志（`jobId`、错误类别 `auth|rate_limit|context_overflow|timeout|network|tool`、HTTP 状态码、耗时）。 |
| **单会话上下文无限膨胀** | 在 `PiAdapter` 监控会话 token 估算/文件体积水位（默认达上下文窗口 75% 触发）：先运行一次受控**压缩前记忆强刷（Pre-Compaction Flush）**将关键事实写入 `memory/MEMORY.md`（≤4KB，经密钥正则扫描），再归档旧历史并生成滚动摘要开启新段，保证几周长聊不撞窗。 |

---

## 4. 可扩展性设计（平滑支撑 DSH、类 Muse 工具、多端与企业版）

### 4.1 通用执行器与审批协议（`packages/shared/protocol.ts`）

解除对 `Pi` 和 `write/edit` 的硬编码耦合：

```ts
// 通用动作请求（Phase 1 仅启用 file.write / file.edit，Phase 2 扩展其余类型）
export type ActionKind = 'file.write' | 'file.edit' | 'shell.exec' | 'http.request' | 'mcp.call' | 'browser.action'

export interface ActionRequest {
  kind: ActionKind
  title: string              // 如 "写入文件 notes/today.md"
  target: string             // 文件路径 / 域名 / 命令主体
  summary: string            // ≤512B 人类可读摘要（或 diff 概览）
  artifactContent?: string   // 完整内容，存入 artifacts 表，不内联到时间线
  actionHash: string         // canonical JSON + content 的 SHA-256，审批提交时强校验
}

export interface ExecutorAdapter {
  readonly id: 'pi' | 'dsh'
  readonly displayName: string
  run(input: ExecutorRunInput, hooks: ExecutorHooks): Promise<ExecutorRunResult>
}
```

- **Phase 1**：实现 `PiAdapter`（默认内置），前端审批卡按 `kind` 渲染通用布局，展开完整内容时懒加载 `GET /api/artifacts/:id`。
- **Phase 2**：新增 `DSHAdapter` 挂载同一接口（跨执行器切换时剥离私有 `thinking` 签名，保持时间线与记忆无缝续接），无需改动队列、数据库或前端核心组件。

### 4.2 多端（Desktop / iOS / Android / 鸿蒙）与通知演进契约

| 维度 | Phase 1 实现（Web + Desktop 瘦客户端） | Phase 2 扩展（iOS / Android / 鸿蒙） |
| --- | --- | --- |
| **客户端形态** | Web SPA + Electron 纯私网瘦客户端（首次打开直接进入「云服务部署/连接引导页」，覆盖阿里云/腾讯云/火山引擎/华为云/Docker 指引、AI 代装 Prompt、`dao://connect?...` 一键接入、`/api/health` 探测与页内离线恢复；严格隔离本地引导窗口与远端应用窗口，远端页面零 preload 且不可篡改服务器地址） | 原生壳 / 鸿蒙 ArkTS 瘦客户端 + 可选托管云 Dao Cloud 傻瓜式一键开通，直接消费同一套 `dao://connect`、REST、增量 SSE 与 `artifacts` 协议 |
| **首次初始化向导** | 统一 3 步状态接力：`1. 部署/连接云服务（Desktop 本地）` → `2. 设备配对（支持 #pair hash 预填，不落 HTTP 日志）` → `3. 模型热配置（POST /api/provider，AES-256-GCM 加密存库、只写不回显、免重启生效，支持 DAO_LOCK_PROVIDER=1 企业锁定）` | 移动端扫码 `dao://connect` 一步完成入网 + 配对 |
| **认证机制** | 鉴权中间件同时支持 `Cookie (dao_session)` 与 `Authorization: Bearer <token>`（统一查 `sessions` 表并支持按设备吊销） | 移动端安全存储（Keychain / Keystore / HUKS）持有设备级 Bearer Token + 生物识别本地解锁 |
| **后台唤醒通知** | 控制面预留 `NotificationSink` 事件钩子接口（任务完成 / 新审批卡挂起时触发） | 挂载 APNs / FCM / 鸿蒙 Push Kit / 钉钉 Stream / 飞书机器人，手机切后台也能秒级收到审批提醒 |
| **企业 Multi-Cell** | 支持环境变量 `DAO_OWNER_LOGIN`（默认 `owner@dao.invalid`）及可选只读策略文件 `DAO_ORG_POLICY_PATH` | 一人一容器一 SQLite（独立故障域），企业只读策略只能收紧不能放宽 |

---

## 5. 零信任安全设计（Phase 1 基线 + Phase 2 物理沙箱门禁）

### 5.1 容器与私网边界加固（修复所有 P1 漂移）

1. **消除 `CAP_DAC_OVERRIDE`**：
   - 在 `Dockerfile` 中创建固定共享组（如 `gid 1001`, `dao-sock`），将 `node` 用户加入该组；
   - `dao` 监听 Unix Socket 后设置 `chmod 0660` 与属组 `dao-sock`；
   - `deploy/mesh/compose.yaml` 中 `gateway` 容器通过 `group_add: ["1001"]` 获得访问该 Socket 的最小权限，**彻底删除 `cap_add: [DAC_OVERRIDE]`**。
2. **补齐全栈容器加固**：
   - [deploy/mesh/compose.yaml](../deploy/mesh/compose.yaml) 中的 `dao` 服务与根目录 `compose.yaml` 对齐：`read_only: true`、`tmpfs: [/tmp]`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`；
   - `headscale` 服务同样补齐 `cap_drop: [ALL]` 与 `security_opt: [no-new-privileges:true]`。
3. **国内云主机友好的 Headscale TLS 双模式**：
   - 模式 A（默认）：直连公网 443 + `TLS-ALPN-01` 自动签发；
   - 模式 B（国内无 443 / 已有反代）：支持通过环境变量切换为内部监听 + 前置 Nginx/Caddy 或自有证书（`HEADSCALE_TLS_CERT_PATH` / `KEY_PATH`），避免因国内备案或端口限制卡死部署。
4. **私网 HTTPS 与无侵入入网演进**：
   - 一期私网在 `mesh.sh` 中优先支持 HTTPS（或内网 CA 证书）并在 Desktop 中保留安全来源校验；对于不愿覆盖系统 Tailscale 账号的桌面用户，二期在 Desktop 瘦客户端内嵌 `tsnet` 用户态代理映射至 `http://127.0.0.1:<随机端口>`，同时解决「不接管系统 Tailscale」与「恢复浏览器 Secure Context（WebAuthn / Web Push / Clipboard）」两个痛点。

### 5.2 配对、会话与审批防篡改

- **三权分立的密钥体系**：
  - `instance_id`：首次初始化生成的随机 UUID，写入 `meta` 表，永久不变；
  - `session_secret`：仅驻留服务端 `meta` 表，用于对 session token 做 HMAC-SHA256；
  - `pairing_code`：通过 CLI / `mesh.sh pair` 生成的**短期一次性配对码（默认 10 分钟有效，用完即焚）**，不再永久暴露固定静态密钥；轮换或吊销配对码不影响已登录设备。
- **爆破防护**：`POST /api/pair` 内置令牌桶限流（单来源 5 次/分钟，连续失败指数退避并写 `audit_events`）。
- **审批防偷梁换柱**：前端提交 `POST /api/approvals/:id` 时必须回传 `{ decision, actionHash }`；服务端校验 `actionHash` 一致后才放行，且文件写盘前依旧保留二次 `lstat` + `nlink === 1` + `O_NOFOLLOW` + `ctimeMs` 校验。
- **本机模式明确边界**：在文档和启动提示中明确声明「本机 `127.0.0.1` 裸跑仅用于开发调试；生产部署必须走容器 + 私网 Socket 隔离」。

### 5.3 已落地外围纵深防御（`v0.2.0 → v0.6.0`）

1. **双容器物理隔离 + 出境代理（`v0.2.0`）**：
   - **`dao` 控制面容器**：独占 `/data`（`dao.db`、`session_secret`、AES-256-GCM 加密模型密钥与凭证金库）、`llm-proxy.ts` 出境代理与 Sentinel 引擎；
   - **`dao-sandbox` 沙箱容器**（`Dockerfile.sandbox`）：仅挂载 `/workspace` 与 `0660` 共享 Socket，零 `/data`、零 API Key、`cap_drop: [ALL]`、`read_only: true`、PIDs/内存硬限；
   - **本机内核调用者进程防伪**（`localcaller.ts`）：本机开发模式下反查 TCP 对端进程树（Fail-Closed），禁止 `bash` 子进程调用配对、审批、模型、金库、MCP、定时任务与设备急停等人类专属管理接口。
2. **三级凭证金库 + Live Accesses 一键急停（`v0.4.0`）**：
   - `secrets.ts`（独立 HKDF 派生的 AES-256-GCM 密钥）实现 `auto` / `ask` / `never` 三级治理与 `credential://<name>` 句柄替换；`ask` 凭证与 `ask` MCP 工具审批通过后签发 15 分钟限时租约，可在控制台随时单条撤销或一键急停全部；响应体双向执行 `scrubSecrets` 脱敏擦除。
3. **隔离云端浏览器 + 敏感站点清痕（`v0.5.0`）**：
   - 独立 `dao-browser` 容器（`Dockerfile.browser` + `compose.browser.yaml`）无权访问 `/data` 与 `/workspace`；纯 Node 24 原生 WebSocket CDP 驱动提取 ARIA 无障碍元素树（`@eN`）；云控制台、银行、支付、登录等高敏站点访问与高危点击触发 `browser.action` 审批，并在每轮结束及 30 分钟空闲时自动执行 `Network.clearBrowserCookies` + `Storage.clearDataForOrigin`。
4. **Desktop Computer Use 本地硬开关守卫（`v0.6.0`）**：
   - `packages/desktop/computer-guard.cjs` 实现 Dreamshift 式 Local Guard：默认关闭（Fail-Closed）、仅允许人类在 Desktop 本地弹窗确认开启限时租约（30m / 2h，到期自动收回）、**服务端物理上不存在任何可远程开启的接口**、支持本地 `Cmd/Ctrl+Shift+K` 与远端双向一键急停；仅白名单透传 `cua-driver` 无障碍树命令，钥匙串/系统设置/终端等高敏本机应用叠加 Sentinel `computer.action` 二次审批。
   - `packages/server/device-channel.ts` 同步预留 `RealtimeStreamDriver` 接口，用于未来平滑对接 Skydive 类 WebRTC 实时画面+语音操控模型，当前保持 100% 模型无关。
