# 03 — Dao（道）v2 技术选型、工程改造清单与分阶段路线图

> **版本**：v2.0（与 [02-architecture-and-security-design.md](02-architecture-and-security-design.md) 严格对齐）

---

## 1. 技术选型（已锁定）

| 层次 | 选型 | 选型依据 |
| --- | --- | --- |
| **服务端运行时** | **Node.js 24+ (native TS strip) · Fastify 5 · Zod 4** | 零构建直接运行服务端 TS，原生支持 `node:sqlite`，与 Pi SDK / MCP / 办公通道生态无缝衔接 |
| **持久化存储** | **SQLite (`node:sqlite`, WAL 模式) + `PRAGMA user_version` 迁移 + FTS5** | 零外部数据库依赖，个人单命令即可部署；移除 `locking_mode=EXCLUSIVE` 支持在线热备；企业多用户采用 Multi-Cell 独立 SQLite |
| **Web 前端** | **React 19 · TypeScript · Vite 8** | 极简单会话主时间线，Web 与 Desktop 瘦客户端共用同一套前端产物 |
| **桌面端（Phase 1）** | **Electron（纯私网瘦客户端）** | 严格不打包本地 Server；提供自定义私网地址管理、系统原生窗口体验与受限渲染沙箱 |
| **默认执行器（Phase 1）** | **Pi（`@earendil-works/pi-coding-agent` + DeepSeek）** | 通过 `ExecutorAdapter` 抽象层挂载，开箱支持国内 DeepSeek；二期平滑接入 `DSH` |
| **零信任私网** | **Headscale + userspace `tailscaled` + 0660 Shared-GID Unix Socket** | 彻底自部署无第三方账号依赖；零公网 Web 端口；支持公网 443 直连与国内反代/自有证书双模式 |

---

## 2. 目录结构规划（v2 目标形态）

```text
dao/
├── docs/
│   ├── 01-landscape-and-benchmark-research.md
│   ├── 02-architecture-and-security-design.md   # v2 架构与零信任安全契约
│   ├── 03-tech-stack-and-phased-roadmap.md      # 本文件
│   └── architecture-diagram.html                # v2 交互式架构图（单文件）
├── packages/
│   ├── shared/
│   │   └── protocol.ts              # 通用 ActionRequest / Approval / Job / SSE 增量事件契约
│   ├── server/
│   │   ├── main.ts                  # 启动入口、0660 共享组 Socket、优雅停机
│   │   ├── config.ts                # 环境变量解析、DAO_OWNER_LOGIN、安全校验
│   │   ├── db.ts                    # SQLite WAL + PRAGMA user_version 迁移器 + 6+2 张核心表
│   │   ├── auth.ts                  # instance_id / session_secret / 短期配对码 / Cookie+Bearer / 限流
│   │   ├── app.ts                   # Fastify 路由、分页 API、Artifacts 懒加载、增量 SSE 与背压治理
│   │   ├── timeline.ts              # 单车道队列、看门狗、审批 TTL、通用幂等表、actionHash 校验
│   │   ├── memory.ts                # MEMORY.md 读写、Secret 扫描、压缩前强刷、FTS5 检索
│   │   ├── notify.ts                # NotificationSink 接口（Phase 1 Noop/Log，Phase 2 Push/IM）
│   │   └── executors/
│   │       ├── types.ts             # ExecutorAdapter 统一接口
│   │       └── pi.ts                # PiAdapter（受控工作区、重试、脱敏 stderr、Checkpoint 防脑裂、上下文压缩）
│   ├── web/
│   │   ├── client.ts                # 分页拉取 + 增量 SSE (Last-Event-ID) + 全动作 Outbox/重试
│   │   ├── main.tsx                 # 配对、设备管理/吊销、对话主视图
│   │   └── Timeline.tsx             # 通用 ApprovalCard（按需拉取 Artifact 预览）
│   └── desktop/
│       ├── main.cjs                 # 纯私网瘦客户端（可配置私网地址、修复 data: 拦截、沙箱安全策略）
│       └── package.json
├── deploy/
│   └── mesh/
│       ├── compose.yaml             # 全容器加固 + 共享 GID 移除 CAP_DAC_OVERRIDE
│       ├── mesh.sh                  # up / pair（短期一次性码）/ invite / nodes / revoke / down
│       └── headscale/               # config.yaml（支持 ACME 与反代双模式）+ policy.hujson
└── tests/
    ├── db-and-auth.test.ts          # 迁移、配对限流、密钥解耦、单设备吊销、幂等重放
    ├── timeline-robustness.test.ts  # 增量 SSE、Artifact 懒加载、看门狗超时、审批 TTL、重启防重放
    ├── pi.test.ts                   # 受控工作区 TOCTOU、重试、Checkpoint 防脑裂、上下文压缩
    └── web.test.ts                  # 端到端配对、断线重发、审批 actionHash 校验、懒加载预览
```

---

## 3. 分阶段交付路线图

### Phase 1 — v0.1 稳固内核闭环（已完成：Pi + Web + Desktop 私网瘦客户端）

按三大改造批次推进，全部核心能力与回归测试均已落地通过：

- **Batch 1 · 存储、鉴权与同步内核重构（已完成）**
  - [x] 拆分 SQLite 核心表 + `PRAGMA user_version` 迁移，移除 `locking_mode=EXCLUSIVE` 支持在线热备；
  - [x] 拆分 `instance_id`、`session_secret` 与短期一次性配对码；`/api/pair` 加限流；`sessions` 支持 Cookie/Bearer 与单设备吊销；
  - [x] 改造 `/api/jobs` 分页 + `/api/artifacts/:id` 懒加载 + 增量 SSE（`job.delta` / `Last-Event-ID` / 连接上限 / 温和背压）；
  - [x] 统一 `idempotency_keys` 覆盖 `/jobs`、`/approvals/:id`、`/cancel`，审批提交强校验 `actionHash`。
- **Batch 2 · 执行器抽象、Pi 生产加固与记忆闭环（已完成）**
  - [x] 抽离 `ExecutorAdapter` 与通用 `ActionRequest` / `Approval` 协议；
  - [x] `timeline` 补齐 90s 静默看门狗、24h 审批 TTL 与 5s 优雅停机超时；
  - [x] `PiAdapter` 补齐有界指数退避重试、服务端脱敏 `stderr` 诊断日志、工具写盘后 Checkpoint 防脑裂、以及水位触发的 Pre-Compaction Memory Flush（`MEMORY.md` + FTS5）。
- **Batch 3 · 私网加固与 Desktop 瘦客户端落地（已完成）**
  - [x] `deploy/mesh/compose.yaml` 全容器加固，用共享 GID 1001 + `0660` Socket 彻底移除 `gateway` 的 `CAP_DAC_OVERRIDE`；
  - [x] `mesh.sh` 增加短期一次性 `pair`、`sessions`、`revoke-session` 命令，Headscale 兼容国内反代/自有证书模式（`compose.proxy.yaml`）；`DAO_OWNER_LOGIN` 参数化；
  - [x] `packages/desktop/main.cjs` 改为私网瘦客户端优先（支持自定义私网地址与配置持久化，修复 `data:` URL 拦截 Bug）；
  - [x] 完成 14 项核心安全、健壮性与端到端回归测试（`npm run check && npm test` 全绿）。

### Phase 2 — v0.2 物理沙箱拆分、真实工具生态、DSH 与移动端（iOS / Android / 鸿蒙）

- [ ] **物理隔离硬门禁**：拆分 `dao-control` 与 `dao-sandbox` 双容器，上线 `Sealed Vault` 带外凭证代理与 `Secret Scrubber`；
- [ ] **类 Muse 工具能力开放**：在双容器隔离前提下，安全开放受控 Shell、白名单 HTTP、MCP Client、Playwright 受控浏览器（高敏站点自动清痕）与定时 Cheap Gate 任务；
- [ ] **接入 `DSH`（deepseek-harness）**：实现 `DSHAdapter`，支持安装选型或跨执行器归一化切换；
- [ ] **无侵入私网 + Secure Context**：私网全链路 HTTPS 化，Desktop 瘦客户端内嵌 `tsnet` 本地回环代理（不覆盖用户本机 Tailscale 账号）；
- [ ] **移动端与带外推送**：基于已预留的 Bearer 鉴权 + `NotificationSink`，接入钉钉 Stream / 飞书长连接与 iOS / Android / 鸿蒙原生瘦客户端（Push Kit + 生物识别审批）。

### Phase 3 — v0.3 企业级 Multi-Cell 管控

- [ ] `org-policy.json` 企业只读强制策略叠加（子 Cell 只能收紧不能放宽）；
- [ ] 企业 OIDC / SSO 网关集成与一人一 Cell 编排脚本；
- [ ] 集中式脱敏审计导出（SIEM）与 Token 成本配额熔断。

---

## 4. 反膨胀红线

- Phase 1 不在未做双容器隔离前给 `Pi` 开放 `bash` 或任意联网工具；
- Phase 1 不在 Desktop 中塞入本地 Server、不引入 Postgres / Redis / 独立向量库；
- Phase 1 不做多会话文件夹与多 Bot 群聊 UI，始终保持单会话心智。
