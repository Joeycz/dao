# 02 — 架构、执行器、网络与零信任安全设计

> 本文档定义 `dao`（道）的系统边界、核心不变量、数据与控制流，作为 Phase 1 编码阶段的唯一架构契约。

---

## 1. 总体架构与四大不可妥协不变量

### 1.1 四条架构不变量（Invariants）
1. **One Stream, Isolated Sub-Runs**：用户面对的永远是单一主时间线；一切多步执行、网页调研、命令调用都在上下文隔离的 `Sub-Run` 中完成，绝不让海量原始工具输出污染主会话。
2. **Model Never Sees Raw Secrets**：大模型推理上下文、提示词、工具返回值、沙箱文件系统与环境变量中永远不出现明文 API Key、OAuth Refresh Token 或密码。
3. **Deterministic Sentinel Before Side Effects**：一切具备外部副作用或越界风险的动作，在执行前必经确定性 Sentinel 策略引擎判定（`allow | ask | deny`）；Agent 永远不能通过自调用或伪造本机请求批准自己的审批单。
4. **Zero Public Web Surface by Default**：控制面 API 与 PWA 默认仅监听 `127.0.0.1` 或 `0600` Unix Socket，网络曝光与认证由外置零信任接入层（Tailscale / Headscale / OIDC 网关 / 钉钉 Stream）解耦承担。

### 1.2 系统分层架构图

```mermaid
flowchart TD
    subgraph Client["交互与审批终端层"]
        PWA["响应式 PWA (桌面/手机 + WebAuthn + Web Push)"]
        IM["IM 长连接渠道 (钉钉 Stream / 飞书 / Telegram)"]
    end

    subgraph Ingress["零信任接入边界 (默认无公网 Web 暴露)"]
        SOCK["Unix Socket 0600 / 127.0.0.1:5370"]
        MESH["Tailscale / Headscale Sidecar 或企业 OIDC 网关"]
    end

    subgraph Control["dao 控制平面 (Node.js + TypeScript + SQLite WAL)"]
        TL["Main Timeline Coordinator (单会话编排与串行 Lane)"]
        MEM["Memory & Archive (Markdown + Pre-Compaction Flush + FTS5)"]
        SCHED["Scheduler (确定性 Cheap Gate 前置门)"]
        SENTINEL["Sentinel Policy & Approval Broker (allow / ask / deny)"]
        VAULT["Sealed Vault & Out-of-Band Credential Proxy"]
        AUDIT["Audit Store (SQLite WAL 脱敏审计轨迹)"]
    end

    subgraph Exec["执行平面 (可插拔隔离运行时)"]
        RELAY["Stdio Relay (偏移缓存 / 重启热续接)"]
        SUB["Isolated JobRun Workers (独立 Sub-Run 上下文)"]
        SBX["OCI Container / Local 受限沙箱"]
        TOOLS["MCP Tools / Playwright 浏览器 / 受限 CLI"]
    end

    EXT["外部服务与 LLM API"]

    PWA --> MESH
    MESH --> SOCK
    IM <--> TL
    SOCK --> TL
    SOCK --> SENTINEL
    TL --> MEM
    SCHED --> SUB
    TL --> SUB
    SUB --> RELAY
    RELAY --> SBX
    SBX --> TOOLS
    TOOLS --> SENTINEL
    SENTINEL --> AUDIT
    SENTINEL --> VAULT
    VAULT --> EXT
```

---

## 2. 单会话交互与分层记忆架构（攻克“单会话无限膨胀”悖论）

### 2.1 单主时间线的 5 类高信噪比节点
主会话之所以不会变成杂乱无章的控制台日志，是因为时间线表严格限制为结构化事件类型：

| 事件类型 | 作用 | 是否常驻主模型滑窗 |
| --- | --- | --- |
| `UserMessage` | 用户输入的指令、追问或附件引用 | 是（最近窗口） |
| `AgentReply` | 主智能体的即时回答、澄清或任务派发回执 | 是（最近窗口） |
| `JobCard` | 后台异步任务的实时折叠进度卡（状态、步骤计数、耗时、Abort 按钮） | 仅保留状态与标题 |
| `ApprovalCard` | Sentinel 挂起产生的交互式审批卡（风险等级、精确参数 diff、授权范围、批准/拒绝） | 仅保留决策结果 |
| `DoneCard` | 后台任务完成后的结构化交付摘要（结论 ≤1KB、产物链接、验证证据、后续建议） | 是（摘要文本） |
| `CompactionDivider` | 上下文滚动压缩锚点，点击可回溯历史原文 | 替换更早历史 |

### 2.2 主对话快车道 vs 后台 `JobRun` Sub-Run 隔离
- **Main Serial Lane（快车道）**：单用户严格串行执行，负责轻问答、查阅记忆、拆分意图、回答任务状态以及**决定是否派发后台任务**，保证响应迅速且无状态竞态。
- **Background `JobRun`（隔离慢车道）**：凡涉及多步网页调研、文件读写、命令执行、MCP 批量调用或定时任务，一律派发为独立的 `JobRun`：
  - 每个 `JobRun` 拥有独立的提示词上下文、独立的工作目录 `workspaces/<job_id>/` 与独立的工具调用日志表 `job_events`；
  - 动辄上百 KB 的网页 HTML、命令输出、报错堆栈**只写入 `job_events` 与内容寻址产物表**，绝不进入主时间线上下文；
  - 任务结束时，强制收敛为一份结构化 `DoneCard`（≤1KB 结论 + 产物 ID）回写主时间线。

### 2.3 三层透明记忆体系（零向量数据库依赖）
借鉴 Letta 的分层记忆与 Dreamshift / `zhi` 的实战经验，默认仅用**明文 Markdown + SQLite FTS5**即可完成可靠长期记忆：

1. **Tier 1 — Core Memory Blocks（核心常驻块，≤4KB）**
   - 存放用户画像、语言偏好、工作目录、安全红线与活跃项目索引（`~/.dao/memory/MEMORY.md`），每次主对话回合按预算注入。
2. **Tier 2 — Pre-Compaction Flush & Rolling Summary（压缩前强刷与滚动摘要）**
   - 当主会话或长 `JobRun` 的上下文使用率达到水位线（如 75%），在执行滑窗截断**之前**强制运行一轮提取任务，将尚未落盘的用户偏好、明确决策、踩坑结论写入 Tier 3，随后生成折叠摘要节点。
3. **Tier 3 — Plain Markdown Memory + SQLite FTS5 档案**
   - 长期记忆落盘为人类可读、Git 可管理的 `~/.dao/memory/<slug>.md`（Frontmatter 含 `type: user | feedback | project | reference`、`updated`、`source`），写入前强制经过 **Secret 扫描器**（拦截 API Key、私钥、明文密码）；删除操作进入 `.trash/` 保留 180 天可撤销。
   - 历史时间线、任务摘要与记忆全文同步索引进 **SQLite FTS5**（复用 `zhi` 验证的 CJK 中文分词策略），通过 `memory_search` 与 `history_search` 工具按需召回。

---

## 3. 后台执行器（Executor）与高可靠生命周期设计

### 3.1 可插拔执行驱动（`ExecutorDriver`）
| 驱动类型 | 适用场景 | 隔离措施 |
| --- | --- | --- |
| **`ContainerExecutor`**（服务器与企业默认） | 7×24 云端/内网自部署、处理不可信外部网页/邮件 | Rootless Docker/OCI；`--cap-drop=ALL`、`--security-opt=no-new-privileges`；只读根文件系统 + 仅挂载 `workspaces/<job_id>/`；CPU/内存/超时硬上限；**禁用直连公网，唯一出口指向宿主机 Sentinel Egress Proxy** |
| **`LocalProcessExecutor`**（个人本机开发模式） | macOS / Linux 零 Docker 快速体验 | 受限工作目录子进程；严格清洗环境变量（`cleanEnv` 剔除内部 Socket 与所有密钥）；搭配内核级本地调用进程校验防止伪造人类请求 |

### 3.2 多模型引擎无锁定抽象（`ModelEngine`）
通过统一接口屏蔽底层差异，支持按任务类型路由与额度耗尽自动降级：
- **Native API Tool-Loop**（Anthropic / OpenAI 兼容 / 本地 Ollama）：控制粒度最细，每次 Tool Call 均在主进程内同步经过 Sentinel 拦截，适合 Phase 1 核心闭环。
- **CLI Engine Adapter**（Claude Code / Codex 后台进程模式，Phase 2 扩展）：跨引擎切换遵循 `zhi` 的归一化红线——剥离不可伪造的私有 `thinking` 签名，外来工具调用降级为文本叙述，防止历史回放报错。

### 3.3 `JobRun` 状态机与重启自愈

```text
queued ──► preparing ──► running ◄──► waiting_approval (挂载审批单，无超时崩溃)
                           │  ▲
                           ▼  │ (continue / answer)
                       judging_stop
                           │
             ┌─────────────┼─────────────┐
             ▼             ▼             ▼
         completed       failed       cancelled
```

- **Relay 热续接（Phase 2 强化）**：对长时运行的 CLI 子进程，通过独立 `relay` 进程持有 stdin/stdout 与字节偏移缓存（上限 64MB）及 `0600` Unix Socket；控制面服务升级重启时仅断开 attach，子进程与正在执行的工具调用不中断，重启后按 offset 无缝重连。
- **静默看门狗（Silence Watchdog）**：独立追踪 `aliveAt`（输出文本/工具进展事件），区分准备期与引擎执行期；无进展超过阈值（默认文本态 30m / 工具打开态 180m）安全中止并进入结构化故障策略（`quota` 切备用引擎并在 `resetsAt` 唤醒切回；`transient` 退避重试；`session` 原地重建；`auth/request` 直接告警不死循环）。
- **回合后置仲裁器（Stop-Judge）**：当任务因非高风险原因停顿时，调用轻量模型判定 `continue | answer | escalate`；任何结构解析异常一律 Fail-Safe 为 `escalate`，且严禁代签审批单。
- **定时任务 Cheap Gate**：周期巡检先运行确定性脚本（如 HTTP ETag、RSS 哈希、Git HEAD diff），无变化直接标记 `skipped`，**零大模型 Token 消耗**。

---

## 4. 网络连接与断线韧性方案

核心理念：**不做自研 VPN 客户端与原生多端壳**，用最薄的契约对接最成熟的零信任网络基础设施。

### 4.1 控制面监听契约
- 默认仅绑定 `127.0.0.1:5370` 或 `/run/dao/http.sock`（权限 `0600`）；
- 强制校验 `Host`、`Origin` 与自定义请求头 `X-Dao-Client`，阻断浏览器跨站请求（CSRF / DNS Rebinding）；
- 在 Unix Socket 反代模式下，严格丢弃客户端自行传入的 `X-Forwarded-User`、`Tailscale-*` 等身份头，仅信任受控代理写入的身份。

### 4.2 三种标准部署接入 Profile
| Profile | 适用对象 | 接入与认证机制 | 公网 Web 端口 |
| --- | --- | --- | --- |
| **Profile A — Localhost** | 个人本机使用 | `127.0.0.1:5370` + 内核调用者进程校验（区分本人浏览器 vs Agent Shell） | 无 |
| **Profile B — Private Mesh Sidecar** | 个人 VPS / 家庭服务器（推荐） | `docker-compose.mesh.yml` 搭配标准 Tailscale 或自建 Headscale Sidecar，`tailscale serve` 转发至 Unix Socket；手机用标准 Tailscale App + PWA | 无 |
| **Profile C — Enterprise Zero-Trust** | 企业内网与合规团队 | 通过 Unix Socket / mTLS 挂载企业现有 Cloudflare Access / Pomerium / Nginx + OIDC 网关；搭配 **钉钉 Stream / 飞书长连接 / 企业微信 / Slack** 零入站端口通道 | 无 |

> **零公网双向审批通道**：依托钉钉 Stream（或飞书/Telegram 长连接），`dao` 只发起出站长连接，即可在手机 IM 上下达任务、接收任务进度与点击审批卡片，**无需开放任何防火墙入站端口或申请公网域名证书**。

### 4.3 弱网韧性三件套
1. **服务端幂等（`Idempotency-Key`）**：所有变更型写接口强制支持幂等键，按 `user + method + path + key` 在 SQLite 中缓存 15 分钟响应并比对请求体 SHA-256（同 Key 不同参数返回 `422`），彻底防止弱网重试导致任务重复执行。
2. **客户端离线发件箱（`Outbox`）**：PWA 将未确认送达的消息持久化在 `localStorage/IndexedDB`，断网重连后携带原 `Idempotency-Key` 自动重放，界面清晰区分“待发送 / 已送达”。
3. **直通心跳 SSE + Web Push**：事件流禁缓冲直通，每 20 秒推送心跳注释，支持 `Last-Event-ID` 断点补齐历史事件；标签页关闭时通过 RFC 8291 端到端加密的 Web Push（或 IM 通道）送达需要人工处理的审批提醒。

---

## 5. 零信任安全架构（Sentinel Gate + Sealed Vault）

### 5.1 审批与凭证代理注入时序图

```mermaid
sequenceDiagram
    participant Agent as "Sub-Run Agent (沙箱)"
    participant Proxy as "Sentinel Gate & Policy"
    participant Human as "人类操作者 (PWA / 钉钉)"
    participant Vault as "Sealed Vault (宿主机)"
    participant Ext as "外部 API / 目标站点"

    Agent->>Proxy: "调用工具/出网 (携带虚拟句柄 credential://github/default)"
    Proxy->>Proxy: "确定性策略求值 (风险分级 / 域名白名单 / 参数校验)"
    alt "命中 allow (只读低风险)"
        Proxy->>Vault: "读取受限凭证或短时 Token"
        Vault->>Ext: "在出境边界替换注入真实 Authorization"
        Ext-->>Proxy: "返回响应 (脱敏剥离潜在密钥回显)"
        Proxy-->>Agent: "返回安全结果"
    else "命中 ask (外发写入 / 高危命令 / 非白名单出站)"
        Proxy->>Proxy: "冻结 JobRun 并生成带 rev 哈希的 ApprovalCard"
        Proxy-->>Human: "带外推送审批卡片 (展示精确动作与影响面)"
        Human->>Proxy: "人类在场确认 (WebAuthn Passkey 生物验证 + rev 校验)"
        Proxy->>Vault: "签发单次/限时执行租约"
        Vault->>Ext: "仅在边界注入真实凭证并执行"
        Ext-->>Proxy: "返回结果"
        Proxy->>Proxy: "写入不可篡改 audit_events 审计轨迹"
        Proxy-->>Agent: "解冻 JobRun 并返回执行结果"
    else "命中 deny (硬红线 / 越权)"
        Proxy-->>Agent: "硬拒绝并记录安全告警审计"
    end
```

### 5.2 五层纵深防御明细
1. **带外凭证代理（Surrogate Handle 机制）**
   - 配置给 Agent 的永远是逻辑引用名（如 `credential://github/work`、`credential://dingtalk/bot`），真实密钥加密保存在宿主机 `Sealed Vault`（macOS Keychain / Linux AES-256-GCM 加密文件或 root 只读 `/etc/dao/secrets`）。
   - 宿主机代理在请求离开边界瞬间完成替换注入，并对响应体与工具日志执行 **Secret Scrubber** 双向擦除，即使遭遇 Prompt Injection 诱骗模型打印环境变量或回显 Header，也拿不到明文凭证。
2. **确定性策略引擎（`allow | ask | deny`）**
   - 不依赖“让另一个 LLM 判断是否安全”作为唯一防线，而是以确定性规则表为第一道硬闸：
     - 文件操作越出 `workspace/`、命中敏感路径（`~/.ssh`, `~/.aws`, `.env`）→ `deny` / `ask`；
     - 出站 HTTP 域名不在任务白名单、方法为非幂等写操作（`POST/PUT/DELETE`）→ `ask`；
     - Shell 命令命中破坏性或提权模式 → `deny` / `ask`；
     - 金额、外发邮件/消息、代码推送到主分支 → 强制 `ask`（且个人配置不得弱于企业 `org-policy.json`）。
3. **同机进程防伪（Local Caller Kernel Check）**
   - 本机单用户模式下，控制面对每个 `127.0.0.1` TCP 连接反查内核对端进程（Linux `/proc` + `cgroup` / `SO_PEERCRED`；macOS `lsof` + 进程树与环境变量）。
   - 凡是由 `dao` 派生的进程、受控浏览器或**查询失败/超时（Fail-Closed）**的请求，一律降级为 `agent` 角色，对所有审批决议、策略修改、密钥管理接口直接返回 `403`。
4. **生物识别在场确认、`rev` 防偷梁换柱与 Live Accesses 急停**
   - 高风险审批支持 **WebAuthn Passkey（`userVerification: "required"`）** 绑定设备生物识别；
   - 每条审批单包含参数规范化后的哈希版本 `rev`，若 Agent 修改了执行参数或目标 URL，旧审批立即作废并需重新确认；
   - 提供独立的 **Live Accesses 面板**：集中展示当前所有生效中的临时授权租约（已放行域名、已解封连接器、剩余有效期），支持**一键立即吊销（End Now）**。
5. **高敏站点痕迹擦除与 OAuth 回调隔离**
   - 受控浏览器（Playwright）内置高敏域名列表（云控制台、支付后台、密码库、管理面），任务结束或空闲 30 分钟自动清空 Cookie / LocalStorage / SessionStorage；
   - 第三方 OAuth 登录回调绑定单次 15 分钟 `HttpOnly/SameSite=Lax` Cookie，防跨浏览器账号劫持。

---

## 6. 个人版 → 企业版平滑演进模型（Single-Cell to Multi-Cell Fleet）

`dao` 坚决不在核心运行时中揉入复杂的“多人共用一个群聊/多 Bot 权责网”，而是采用更清晰、故障隔离更彻底的 **Cell 架构**：

| 维度 | 个人自部署版（Single-Cell） | 企业自部署版（Multi-Cell Fleet） |
| --- | --- | --- |
| **运行拓扑** | 1 个 `dao` 进程 + 1 个 SQLite WAL + 1 组可选沙箱容器 | 每位员工或自动化岗位 1 个独立 Single-Agent Cell（独立容器/Linux UID、独立 SQLite、独立记忆与凭证域） |
| **策略控制** | 用户自定义 `policy.json` | 叠加企业管理员下发的**只读强制层 `org-policy.json`**（子 Cell 只能收紧不能放宽，例如全局禁止某类出网或强制人工审批） |
| **身份认证** | 本机内核校验 / Tailscale 私有身份 | 企业 OIDC / SSO（通过外置网关或反向代理注入身份） |
| **审批入口** | 响应式 PWA + 个人 Telegram / 钉钉 | PWA + 钉钉 Stream / 飞书 / 企业微信（按组织架构路由至对应负责人） |
| **可观测与合规** | 本地 `audit_events` 回放面板 | 各 Cell 审计日志、Token 成本与审批记录只读汇聚导出至企业 SIEM / 日志平台 |
