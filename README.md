# 道（dao）— 自部署单会话自主智能体运行时

*Self-Hosted Single-Session Autonomous Agent Runtime for Individuals & Enterprises*

> **执（zhi）** 负责「执会话之端」——本地优先的 AI 编程会话归档与跨工具无损续聊；
> **道（dao）** 负责「大道至简」——单会话、单智能体、后台异步执行、零信任审批门禁的自部署个人与企业助理。

---

## 为什么做 `dao`

2026 年的 AI Agent 工具普遍陷入两端失衡：

1. **终端 CLI 智能体太脆弱**：需要人实时盯着（不断问 "should I continue?"），合上笔记本即中断，密钥直接放在 `process.env` 中，既无法在后台持续工作，也缺乏可审计的副作用门禁。
2. **多会话 / 多 Bot 自部署平台太重**：以 Dreamshift、Dify、LobeChat 为代表的平台叠加了大量项目文件夹、多 Bot 团队交接与多端原生客户端，心智与维护成本极高，且部分默认采用 `bypass-permissions` 无沙箱运行，在企业内部处理不可信外部网页/邮件时风险偏高。
3. **云端个人智能体不可私有化**：Meta Muse 验证了「单 Bot + 单连续时间线 + 后台隔离 VM + Sentinel 审批卡片」的极简高信任交互，但完全闭源且强绑定厂商公有云，个人与企业无法自部署或接入内网私有系统。

`dao` 的目标很简单：**用 Meta Muse 的极简交互范式，承载 Dreamshift 级别的后台执行韧性与零信任安全边界，做一套个人开箱即用、企业可按单元（Cell）横向扩展的自部署方案。**

---

## 核心架构支柱

1. **单会话、单智能体极简交互（One Stream, Isolated Sub-Runs）**
   主界面只有一条连续时间线（`消息 + 后台任务进度卡 + Sentinel 审批卡 + 结果交付卡`）。多步任务、网页调研与脚本执行全部在隔离的 `Sub-Run` 上下文中完成，仅将高信噪比摘要与产物引用回写主线，避免单会话上下文膨胀与污染。
2. **高可靠后台执行器（Resilient Background Executor）**
   关掉浏览器页面任务继续推进；独立的 `stdio` Relay 进程使 Agent 子进程可跨越主服务重启无缝续接；定时巡检配备确定性前置门（Cheap Gate），无变化时零大模型 Token 消耗；配合静默看门狗与结构化故障降级策略。
3. **零信任 Sentinel 门禁与密封凭证（Zero-Trust Sentinel Gate & Sealed Secrets）**
   大模型与执行沙箱永远拿不到明文 API Key / OAuth Token，由宿主机侧带外代理在请求出境边界替换注入；一切外部写入、高危命令、非白名单出网均由确定性策略引擎（`allow | ask | deny`）拦截挂起，经人类在场确认（WebAuthn 生物识别 / 带外审批卡）后放行，并支持 Live Accesses 一键吊销。
4. **默认零公网暴露网络（Private-by-Default Networking）**
   服务默认仅监听 `127.0.0.1` 或 `0600` Unix Socket；通过可插拔接入层支持本机直连、Tailscale/Headscale 私有网格 Sidecar、企业 Zero-Trust OIDC 网关以及钉钉 Stream 等无需公网入站的双向审批通道。写接口强制 `Idempotency-Key` 配合客户端 `Outbox` 与心跳 SSE，保障弱网不断联、不重复触发。
5. **个人到企业的平滑单元模型（Single-Cell to Multi-Cell Fleet）**
   个人版只需单进程 + SQLite WAL + 响应式 PWA；企业版在不污染核心交互模型的前提下，为每位员工或岗位部署独立的 Single-Agent Cell，并在外层叠加只读组织策略（`org-policy.json`）、SSO/OIDC 身份、预算熔断与集中式审计导出。

---

## 当前状态

**`Phase 0 — 竞品调研、架构设计与安全模型定稿`**

当前阶段专注于明确边界与关键技术决策，尚未编写业务源码。

## 文档索引

- [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md)：Meta Muse、Dreamshift（源码级机制拆解与取舍）、OpenClaw、Letta、OpenHands 及自有项目 `zhi` 的全景对比。
- [02 — 架构、执行器、网络与零信任安全设计](docs/02-architecture-and-security-design.md)：总体架构图、单会话分层记忆、后台执行器状态机、私网接入 Profile、Sentinel + Sealed Vault 审批时序与企业 Multi-Cell 演进。
- [03 — 技术选型、目录规划与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)：栈选型论证、未来目录蓝图、v0.1→v0.3 里程碑、反膨胀红线与开工前待拍板的 4 个决策。

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
