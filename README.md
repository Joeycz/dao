# 道（dao）— 自部署单会话自主智能体运行时

*Self-Hosted Single-Session Autonomous Agent Runtime for Individuals & Enterprises*

> **执（zhi）** 负责「执会话之端」——本地优先的 AI 编程会话归档与跨工具无损续聊；
> **道（dao）** 负责「大道至简」——全云端执行、单会话单智能体、零信任私网与确定性审批门禁的自部署个人与企业助理。

---

## 为什么做 `dao`

1. **终端 CLI 智能体太脆弱**：需要人实时盯着，合上笔记本即中断，缺乏后台队列与可审计的副作用门禁。
2. **多会话 / 多 Bot 平台太重**：大量项目文件夹、多 Bot 交接与多端重壳带来极高的心智与维护成本，且容易在安全边界上妥协。
3. **云端个人智能体不可私有化**：Meta Muse 验证了「单 Bot + 单连续时间线 + 后台隔离执行 + Sentinel 审批卡」的极简高信任交互，但完全闭源且强绑定公有云。

`dao` 的目标很明确：**用极简的单会话交互范式，承载生产级后台执行韧性与零信任私网安全边界，做一套个人开箱即用、企业可按单元（Single-Cell → Multi-Cell）横向扩展的自部署方案。**

---

## 核心架构支柱（v2 设计）

1. **全云端单一真源 + 瘦客户端同步**
   所有对话状态、记忆、工作区与执行器均运行在自部署服务端；Web、Desktop（一期定位纯私网瘦客户端）以及二期 iOS / Android / 鸿蒙端只通过零信任私网同步。
2. **单会话、单智能体极简交互**
   只有一条连续时间线（消息流 + 实时进度 + 交互式审批卡），不引入复杂多会话侧边栏；v2 架构将大体积文件预览剥离至独立 `artifacts` 按需懒加载，并采用增量 SSE + 分页同步，杜绝大包写放大与断线重连风暴。
3. **内置成熟执行器，不重复造 Agent Loop**
   通过统一 `ExecutorAdapter` 抽象对接社区执行器：一期聚焦跑通 **`Pi`（DeepSeek）** 端到端闭环（受控工作区 `O_NOFOLLOW` + 审批前后 `ctimeMs` 双检），二期平滑扩展 **`DSH`（deepseek-harness）**。
4. **默认零公网 Web 暴露私网**
   服务端默认仅监听 Unix Socket（私网模式）或 `127.0.0.1`（开发模式），搭配自建 Headscale + userspace `tailscaled` 网关，无第三方账号依赖、无公网 Web 端口暴露。
5. **渐进式零信任安全门禁**
   一期所有工作区写/编辑动作必须经人类审批确认，重启绝不自动重放未完成的副作用回合；二期在开放 `bash`、浏览器、MCP 与外部 API 之前，强制落地 `dao-control` 与 `dao-sandbox` 双容器物理隔离与 `Sealed Vault` 带外凭证代理。

---

## 当前进展

**`Phase 1 (v0.1)` — 基础骨架已落地，v2 架构重构方案已定稿**

- ✅ 竞品与标杆工程深度调研（Meta Muse / Dreamshift / OpenClaw / Letta / OpenHands / `zhi`）
- ✅ v2 架构、安全边界与分阶段改造方案定稿（含交互式架构图 `docs/architecture-diagram.html`）
- ✅ Phase 1 初始骨架：`packages/server`（Fastify 5 + Node 24 `node:sqlite` + Pi SDK）、`packages/web`（React 19）、`packages/desktop`（Electron 瘦客户端）、`deploy/mesh`（Headscale + tailscaled）、基础安全与 Web 回归测试
- 🚧 下一步：按 [03-tech-stack-and-phased-roadmap.md](docs/03-tech-stack-and-phased-roadmap.md) 执行 Batch 1 → Batch 3 的 v2 健壮性/可扩展性/安全性重构

---

## 快速体验（开发与自部署）

### 前置依赖
- Node.js `>= 24.12.0`（或 Docker / Docker Compose）
- DeepSeek API Key（或其他 OpenAI-compatible 端点）

### 本机开发启动
```bash
cp .env.example .env
# 在 .env 中填入 DEEPSEEK_API_KEY
./install.sh server
```

### Docker 单机启动
```bash
./install.sh docker
```

### 自建 Headscale 零信任私网部署
```bash
./deploy/mesh/mesh.sh up mesh.example.com
./deploy/mesh/mesh.sh invite
./deploy/mesh/mesh.sh key
```

### 运行检查与测试
```bash
npm run check
npm test
```

---

## 文档索引

- [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md)
- [02 — Dao v2 架构、执行器、私网与零信任安全设计方案](docs/02-architecture-and-security-design.md)
- [03 — Dao v2 技术选型、工程改造清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)
- [architecture-diagram.html](docs/architecture-diagram.html) — 单文件可交互式 v2 架构设计图（浏览器直接打开即可查看 5 条链路动画演练与审计修复明细）

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
