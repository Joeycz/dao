# 04 — Dao v0.9 移动端协议准备、长任务跨重启恢复与私网演进评估

> 本文档对应 Dao v0.9 的 `P3-01`、`P3-02`、`P3-03` 及 `P2-02` 架构评估成果。目标是为 Android / iOS / HarmonyOS 客户端预留稳定协议边界，并审慎评估复杂能力（`tsnet` 内置客户端、跨重启任务续接）的工程取舍，避免在单机 SQLite 核心尚未稳定前过早引入重型基础设施。

---

## 一、`P3-01` Pi Adapter 职责收敛

`v0.9.0` 已将原先 1085 行的 `packages/server/executors/pi.ts` 拆分为 4 个低耦合、无多余抽象层的模块：

| 模块 | 职责边界 | 说明 |
| --- | --- | --- |
| `packages/server/executors/pi.ts` | Pi SDK 会话生命周期、`ModelRuntime`、`sub_run`、预压缩代理租约与重试/故障转移调度 | 保持 ~440 行；不自研 LLM Tool Loop，严格复用官方 `@earendil-works/pi-coding-agent` |
| `packages/server/executors/workspace-tools.ts` | `/workspace` 路径边界、TOCTOU/链接防护、`orgPolicy`、`deliver_file` 及受控 Shell 门禁 | 与具体执行器解耦，后续接入 DSH / Codex / Claude Code 可直接复用 |
| `packages/server/executors/memory-tools.ts` | `memory_search` / `memory_save` / `memory_list` / `memory_forget` 工具定义 | 统一走 `MemoryStore` 与 `scrubSecrets` |
| `packages/server/executors/retry-policy.ts` | 错误分类、高危 Shell 正则、可中断退避等待、工具摘要格式化 | 纯函数，零副作用，便于独立单测 |

**多执行器兼容性**：`Timeline`、`Approval`、`SecretsVault`、`BrowserInteractions`、`DeviceChannel` 均仅依赖 `ExecutorAdapter` + `ExecutorHooks` 接口，后续引入 DSH / Claude Code / Codex 时无需重写时间线与审批系统，且现有 `sessions/main.jsonl` 保持 100% 向前兼容。

---

## 二、`P3-02` 移动端（Android / iOS / HarmonyOS）协议 v1 规范

移动端一期仅覆盖 7 项核心能力：**设备配对、单会话消息、后台任务状态、任务审批与取消、主动通知、交付物预览/下载、远程浏览器接管**。

### 2.1 能力发现与版本协商

- **健康探针（免鉴权）**：`GET /api/health`
  - 返回 `service: "dao"`, `version: "0.9.0"`, `instanceId`, `deployProfile`, `isolationLevel`, `executionMode`, `sandboxHealthy`, `configured`。
- **能力发现（鉴权后）**：`GET /api/capabilities`
  - 返回 `apiVersion: "1.0"`, `serviceVersion`, `authModes: ["cookie", "bearer"]`, `sse: { bootId, heartbeatMs, supportsCursorReplay, supportsBootResync }`, `features: { browser, browserTakeover, browserBlindInput, desktopComputerUse, deliverables, pushTokens, liveSteering, schedules, mcp, secretsVault }`。
  - **兼容策略**：仅做向后兼容的字段增量扩展；破坏性变更将启用 `/api/v2/` 路径前缀并在 `apiVersion` 声明。

### 2.2 设备身份与 Bearer Token 生命周期

1. **配对**：移动端扫描/粘贴 `dao://connect?url=...&code=...` 后，调用 `POST /api/pair`：
   ```json
   { "token": "<one-time-code>", "deviceName": "iPhone 16 Pro", "mode": "bearer" }
   ```
   - 响应返回 `{ ok: true, sessionId, accessToken, expiresAt }`。
   - 移动端必须将 `accessToken` 存入系统安全存储（iOS Keychain / Android Keystore / HarmonyOS HUKS）。
2. **鉴权头**：所有业务请求携带 `Authorization: Bearer <accessToken>`；所有 `POST` 必须携带 `X-Dao-Client: ios|android|harmonyos` 与 `Idempotency-Key: <uuid-v4>`。
3. **撤销与过期**：
   - 任意设备调用 `POST /api/sessions/:id/revoke`、`POST /api/logout` 或 CLI `revoke-session` 后，服务端立即关闭该会话的全部 SSE、浏览器流与设备通道。
   - 移动端收到 `401`（`code: "UNAUTHORIZED"`）后必须清空本地 Token 并回到配对引导页。

### 2.3 统一机器可读错误码

服务端错误响应统一格式：`{ "error": "中文提示", "code": "<ApiErrorCode>" }`：

| HTTP 状态码 | `code` | 客户端处理建议 |
| --- | --- | --- |
| `400` | `BAD_REQUEST` | 展示表单/参数校验错误，不重试 |
| `401` | `UNAUTHORIZED` | 清空凭证并引导重新配对 |
| `403` | `FORBIDDEN` | 提示私网身份或策略权限不足 |
| `404` | `NOT_FOUND` | 目标任务/审批/交付物不存在或已过期，刷新列表 |
| `409` | `CONFLICT` | 状态冲突（如另一台设备已决策审批），执行状态同步 |
| `422` | `PAYLOAD_MISMATCH` | 同一 `Idempotency-Key` 绑定了不同参数，生成新 UUID |
| `429` | `RATE_LIMITED` | 触发限流，按指数退避等待后提示用户重试 |
| `503` | `SERVICE_UNAVAILABLE` | 模型未配置或依赖服务不可用，引导检查设置 |
| `500` | `INTERNAL_ERROR` | 展示友好错误并允许用户手动重试 |

### 2.4 SSE 增量同步与重启一致协议

1. 首屏拉取 `GET /api/jobs?limit=30`，记录返回的 `lastEventId` 与 `bootId`。
2. 建立事件流：`GET /api/events?after=<lastEventId>&boot=<bootId>`。
3. 若服务端发生重启，`boot` 与当前进程 `timeline.bootId` 不一致，服务端立即下发 `event: resync`，客户端重新拉取 `/api/jobs?limit=30` 并更新 `bootId`。
4. 核心事件类型：`ready` / `resync` / `ping` / `job.created` / `job.delta` / `job.output.reset` / `job.status`（含 `waitingReason`） / `job.artifact` / `approval.created` / `approval.decided` / `browser.takeover.requested|resolved` / `browser.blind_input.requested|resolved` / `notification`。

### 2.5 推送注册与远程接管

- **离线推送令牌**：移动端配对成功后调用 `POST /api/devices/push-token`（`{ platform: "ios"|"android"|"harmonyos", token }`）注册推送标识；退出登录调用 `POST /api/devices/push-token/delete`。
  - *注*：v0.9 仅存储令牌与定义服务端协议，实际 APNs / FCM / Push Kit 出站中继遵循「零强制官方云」原则，后续将提供可自部署的无状态 Push Relay（参考 `../agents/dreamshift/push-relay`）。
- **交付物下载**：调用 `GET /api/artifacts/:id/download`（带 Bearer Token），遵循 `Content-Disposition` 保存或调用系统预览。
- **远程浏览器接管**：移动端复用 `GET /api/browser/stream`（JPEG 帧流）+ `POST /api/browser/input`（点击/文本/导航）+ `POST /api/browser/takeover/:id/complete` 即可实现与 Web/Desktop 完全一致的接管与盲填体验。

---

## 三、`P2-02` 私网客户端演进评估（`tsnet` vs 系统 Tailscale CLI）

参考本地工程 `../agents/dreamshift/mesh/` 的设计：

- **现状（v0.9）**：服务端已完整自建 Headscale + DERP + `tailscaled --tun=userspace-networking` 网关容器，客户端当前通过系统 Tailscale CLI 加入私网；Desktop 端已区分 DNS（未入网）、TLS、401/403（身份未授权）与端口连通四类故障诊断。
- **内置 `tsnet` 用户态客户端评估**：
  - **优势**：Desktop 与移动端内置基于 Go `tsnet`（或独立轻量 sidecar）的用户态私网栈，不修改宿主全局路由表、不顶替用户已加入的官方 Tailscale / 企业 VPN 网络、连接串可一步完成入网 + 配对。
  - **工程成本**：需维护 macOS (arm64/x64) / Windows / Linux 跨平台 Go 编译产物签名与公证、移动端 NetworkExtension / VpnService 权限审核，维护面显著扩大。
  - **结论**：v0.9 保持零额外二进制依赖（先彻底理顺 Headscale 单卷统一、连接诊断与一键脚本），在 v1.0 阶段以可选 `dao-mesh-helper` sidecar（Go `tsnet` 封装）落地 Desktop 嵌入式私网，确保完全向后兼容现有 Headscale 服务端。

---

## 四、`P3-03` 长任务跨服务重启恢复架构评估

参考本地工程 `../agents/dreamshift/server/` 的进程解耦与续接思路，对 Dao 长任务跨重启恢复评估如下：

### 4.1 现状与核心约束

- **当前安全策略（v0.9）**：
  - **排队中任务（`queued`）**：关键执行配置（`requested_provider_id`、`allow_failover`、`execution_mode`）已持久化到 SQLite v4，重启后自动恢复执行且保留原路由策略。
  - **执行中/等待中任务（`running` / `waiting`）**：重启时标记为 `failed`（`job.interrupted_on_restart`），**严禁盲目自动重放**，因为 `write`/`bash`/`browser_click`/`mcp` 可能已经产生了不可逆外部副作用。
  - **Pi 对话历史**：`sessions/main.jsonl` 仅在单轮完整提交时原子 `renameSync(pending, main)`，且写入动作实时记录 `pending-checkpoints.log`，避免工作区与会话历史脑裂。

### 4.2 下一阶段（v1.0）演进路径（不自研复杂分布式工作流引擎）

1. **阶段 A — 优雅排空（Graceful Drain）**：服务更新前增加 `POST /api/admin/drain`（或 SIGTERM 可配置长排空窗口），停止接新任务、等待当前运行中回合自然收尾，将升级中断概率降到最低。
2. **阶段 B — 独立执行 Worker 进程解耦**：将 Pi 执行回合放到独立常驻 `dao-worker` 进程（通过本地 Unix Socket 向控制面回传事件与审批请求），这样重启控制面 Web/API 进行热更新时，正在运行的 Pi 回合不断流，控制面重启后重新附着（re-attach）读取增量事件。
3. **阶段 C — 副作用检查点恢复**：仅对**未发生任何外部副作用（`hadSideEffect === false`）**的纯只读研究/总结任务提供「重启后自动续接或一键续跑」选项；凡已产生 `file.write` / `shell.exec` / `browser` / `mcp` 副作用的任务，依然坚持显式人工确认后再继续，守住零重复扣费/零重复外发的安全底线。
