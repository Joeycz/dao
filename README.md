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

**`v0.1.0 (Phase 1 完成)` — Pi + Web + Desktop 纯私网瘦客户端 + 零信任私网完整首版**

- ✅ **存储与增量同步**：SQLite WAL（支持在线热备）+ `PRAGMA user_version` 迁移 + 8 张规范化表；`/api/jobs` 游标分页 + `/api/artifacts/:id` 预览懒加载 + 增量 SSE（`job.delta` / `Last-Event-ID` / 单会话连接上限 / 温和背压）
- ✅ **配对与多端鉴权**：永久 `instance_id`、内部 `session_secret` 与短期一次性配对码三权解耦；`/api/pair` 令牌桶限流；Cookie + `Authorization: Bearer` 双鉴权与单设备吊销；`DAO_OWNER_LOGIN` 参数化
- ✅ **执行器与可靠性**：`ExecutorAdapter` 抽象 + `PiAdapter`（DeepSeek）生产加固：90s 静默看门狗、24h 审批 TTL、5s 优雅停机、有界退避重试、脱敏 stderr 诊断、写盘 Checkpoint 防脑裂、75% 水位 Pre-Compaction Memory Flush（`MEMORY.md` + FTS5）
- ✅ **零信任私网与云端引导瘦客户端**：共享 GID 1001 + `0660` Socket 彻底移除 `CAP_DAC_OVERRIDE`；`deploy/mesh` 全容器加固 + 国内反代模式（`DAO_MESH_TLS=proxy`）；Electron Desktop 首屏即进入云服务引导页（阿里云 / 腾讯云 / 火山引擎 / 华为云 / Docker 指引 + AI 代装 Prompt + `dao://connect` 一键接入 + Dao 托管云预留位 + 页内离线恢复）；Web / Desktop 统一 3 步初始化向导，支持页面内加密热配置模型 API Key（免改 `.env` 重启）
- ✅ **自动化验证**：14 项覆盖安全边界、健壮性与前端端到端的回归测试全部通过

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
# 生成新设备一次性配对码（默认 10 分钟有效，用完即焚）
node packages/server/main.ts pair
```

### Docker 单机启动
```bash
./install.sh docker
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
- [02 — Dao v2 架构、执行器、私网与零信任安全设计方案](docs/02-architecture-and-security-design.md)
- [03 — Dao v2 技术选型、工程改造清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)
- [architecture-diagram.html](docs/architecture-diagram.html) — 单文件可交互式 v2 架构设计图（浏览器直接打开即可查看 5 条链路动画演练与审计修复明细）

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
