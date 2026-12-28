<div align="center">

<a href="#快速部署">
  <img src="docs/assets/dao-hero.gif" alt="Dao — 100% 自部署个人自主智能体" width="880" />
</a>

<br />
<br />

**[English](README.md)** &nbsp;·&nbsp; **简体中文**

<p>
  <a href="https://github.com/Joeycz/dao/releases"><img src="https://img.shields.io/badge/版本-v0.9.0-2d5e4c?style=flat-square" alt="版本 v0.9.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/开源协议-MIT-4f6b5f?style=flat-square" alt="MIT 开源协议" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.12-2d5e4c?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/自动化测试-88%20项通过-3f7a63?style=flat-square" alt="88 项自动化测试通过" />
  <img src="https://img.shields.io/badge/部署方式-100%25%20完全自部署-1e2c27?style=flat-square" alt="100% 完全自部署" />
</p>

<h3>一个用户、一个长期在线的智能体、一条连续主时间线。</h3>

<p>
  用自然语言交代任务，合上电脑即可离开。<br />
  Dao 会在你自己的服务器上 7×24 小时持续执行——调研资料、操作浏览器、定时巡检并整理交付物，完成或需要确认时再主动通知你。
</p>

<p>
  <a href="#界面与实操演示">实操演示</a> &nbsp;·&nbsp;
  <a href="#会呼吸的-3d-水墨生命感">3D 水墨形态</a> &nbsp;·&nbsp;
  <a href="#为什么选择-dao">为什么选择 Dao</a> &nbsp;·&nbsp;
  <a href="#核心能力">核心能力</a> &nbsp;·&nbsp;
  <a href="#架构与安全边界">架构与安全</a> &nbsp;·&nbsp;
  <a href="#快速部署">快速部署</a> &nbsp;·&nbsp;
  <a href="#文档索引">文档</a>
</p>

</div>

---

## 界面与实操演示

### 1. 云端浏览器、隐私盲填登录与三栏实时接管
> 基于 1280×800 宽屏窗口使用 Openscreen 实录：Dao 打开供应商后台 → 遇登录页弹出 **CDP 隔离环境隐私盲填**（密码直填网页，不进对话与模型上下文）→ 全屏云端浏览器人工核验与交还 → 三栏同屏查看实时浏览器与低库存报告。

<div align="center">
  <img src="docs/assets/dao-demo-browser.gif" alt="Dao 云端浏览器演示：时间线实时预览卡、隐私盲填登录、全屏接管与三栏同屏工作台" width="880" />
</div>

### 2. 附件上传、正式交付物、人工审批与模型/账号直连
> 上传 `春季预订.csv` 附件 → 生成配货对比表格与可下载交付物 → 关键外发前触发人工审批确认 → 设置页自动获取可用模型与主流订阅账号 OAuth 直连。

<div align="center">
  <img src="docs/assets/dao-demo-workspace.gif" alt="Dao 完整交互实录：附件上传、结构化交付物、人工审批门禁、模型自动发现与订阅账号直连" width="880" />
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-browser.png"><img src="docs/assets/dao-browser.png" alt="三栏工作台：对话时间线、浏览器卡片与右侧实时云端浏览器同屏" width="100%" /></a>
      <br />
      <sub><strong>云端浏览器与三栏同屏工作台</strong><br />对话内实时预览卡与右侧可交互浏览器无缝联动</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-approval.png"><img src="docs/assets/dao-approval.png" alt="结构化交付物卡片与人工审批确认界面" width="100%" /></a>
      <br />
      <sub><strong>正式交付物与审批门禁</strong><br />对话内直接预览下载，外发/高危操作先确认</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-models.png"><img src="docs/assets/dao-models.png" alt="自动获取可用模型列表并实时检索切换" width="100%" /></a>
      <br />
      <sub><strong>自动获取模型列表</strong><br />兼容 OpenAI / Anthropic 协议与自建网关</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-accounts.png"><img src="docs/assets/dao-accounts.png" alt="Codex、Claude Code、GitHub Copilot 与 Kimi 订阅账号直连" width="100%" /></a>
      <br />
      <sub><strong>主流订阅账号直连</strong><br />Codex / Claude / Copilot / Kimi 加密续期</sub>
    </td>
  </tr>
</table>

---

## 会呼吸的 3D 水墨生命感

<table>
  <tr>
    <td width="220" align="center" valign="middle">
      <img src="docs/assets/dao-icon-motion.gif" alt="Dao 3D WebGL 水墨动态应用图标" width="192" />
    </td>
    <td valign="middle">
      <p>
        告别嘈杂的开发者后台和生硬头像，Dao 在网页端与 macOS 桌面端使用实时 <strong>WebGL 3D 体积光追水墨（InkOrb）</strong> 在宣纸底色上直接表达运行状态：
      </p>
      <table>
        <thead>
          <tr>
            <th align="left">状态</th>
            <th align="left">水墨形态</th>
            <th align="left">含义</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>静墨（Idle）</strong></td>
            <td>舒缓起伏的水墨云烟</td>
            <td>静候随时委派新任务</td>
          </tr>
          <tr>
            <td><strong>旋流（Working）</strong></td>
            <td>太极般流转的立体墨涡</td>
            <td>正在后台处理工具或操作云端浏览器</td>
          </tr>
          <tr>
            <td><strong>朱砂（Waiting）</strong></td>
            <td>一抹朱砂涟漪漾开</td>
            <td>等待你审批、扫码登录或接管浏览器</td>
          </tr>
          <tr>
            <td><strong>归静（Done）</strong></td>
            <td>墨韵轻散回稳</td>
            <td>任务完成，最终交付物已送达时间线</td>
          </tr>
        </tbody>
      </table>
      <p>
        配套原生 <strong>macOS 独立桌面客户端（<code>Dao.app</code>）</strong>——无原生标题栏的沉浸式侧栏、同源 WebGL 渲染图标、原生系统通知，以及内置用户态私网（<code>tsnet</code>），免装系统 Tailscale。
      </p>
    </td>
  </tr>
</table>

---

## 为什么选择 Dao

| 关键维度 | 终端 CLI 智能体 | 多 Bot / 多会话平台 | 闭源云端助理 | **Dao** |
| :--- | :---: | :---: | :---: | :---: |
| 合盖离机后继续在后台跑完 | 不支持 | 部分支持 | 支持 | **支持（7×24 服务器）** |
| 单时间线零心智负担（无会话海） | 不支持 | 不支持 | 部分支持 | **原生单时间线** |
| 有头浏览器实时接管与隐私盲填 | 不支持 | 极少 | 支持 | **支持（CDP 隔离环境）** |
| 副作用人工审批门禁与全局急停 | 弱 | 弱 | 有限 | **完整（`Cmd+Shift+K`）** |
| 100% 自部署 + 零信任私网直连 | 仅本机 | 可自建 | 不可自建 | **Headscale + 内置 DERP** |
| 订阅账号直连 + 多网关模型发现 | 部分支持 | 仅 API Key | 平台绑定 | **两者兼备** |

---

## 核心能力

### 1. 持久化单时间线与长期自主内核
- **可靠状态与断线续传**：基于 SQLite WAL 持久化时间线，支持游标分页、多端同步与增量 SSE 补齐。
- **运行中实时插话**：任务执行期间随时补充要求或纠偏，无需打断重来。
- **真长期记忆**：结构化 `MEMORY.md` + SQLite FTS5 全文检索引擎，配合超长会话自动预压缩归档。
- **时区感知定时巡检**：支持周期 Cron 与一次性定时任务，具备漏跑补发、失败主动通知、连续失败自动暂停与低成本前置探针。

### 2. 任意附件、可接管云端浏览器与正式交付物
- **全格式附件上传**：点击、拖拽或粘贴上传图片、PDF、Office 文档、CSV、压缩包与代码文件，视觉模型原生识图。
- **随时接管的有头浏览器**：Xvfb Chromium 默认单标签复用、按时间顺序嵌入单张实时预览卡，遇到登录或验证码一键大屏接管。
- **隐私盲填（Blind Fill）**：账号密码与验证码通过 CDP Isolated World 注入目标网页，敏感明文绝不进入聊天记录、日志或模型上下文。
- **正式交付物卡片**：通过 `deliver_file` 生成的文档与数据表直接以可预览、鉴权下载卡片交付到主对话。

### 3. 开放模型运行时与订阅账号直连
- **官方 Pi SDK 执行内核**：直接基于 `@earendil-works/pi-coding-agent`，不重复造 Agent 循环轮子。
- **模型列表自动发现**：自动拉取 OpenAI 与 Anthropic/Claude 协议网关的 `/v1/models`，支持关键词即时筛选切换。
- **内置订阅账号 OAuth 登录**：凭证加密保存在本地服务器并自动续期，支持 **Codex（ChatGPT Plus/Pro）**、**Claude Code（Claude Pro/Max）**、**GitHub Copilot** 与 **Kimi Code（国内直连）**。
- **多源容灾与数据边界**：主服务繁忙或异常时自动切换备用源，并严格阻断 `private` 私有模型任务静默外溢到公有云。

### 4. 零信任自建私网与纵深安全
- **默认零公网 Web/API 暴露**：自建 **Headscale + 内置 DERP** 仅需开放 `443/tcp` 与 `3478/udp`，全部业务流量走 WireGuard 加密私网与本机 Unix Socket。
- **一条链接接入私网**：复制 `dao://join` 链接到 `Dao.app`，内置 `tsnet` 自动入网，不修改也不干扰系统原有 Tailscale 或代理配置。
- **凭证金库与本机授权**：三级加密凭证金库（`auto` / `ask` / `never`）、标准 MCP Host，以及遵循本地显式租约与全局急停（`Cmd+Shift+K`）的桌面设备操控能力。

---

## 架构与安全边界

<div align="center">
  <img src="docs/assets/dao-architecture.svg" alt="Dao 零信任自部署架构图" width="880" />
</div>

<br />

| 层级 / 部署模式 | 真实隔离边界 | 推荐实践 |
| :--- | :--- | :--- |
| **控制面（`dao`）与工作站（`sandbox`）** | 控制面独占 `dao.db`、AES-256-GCM 加密密钥、OAuth 凭证与凭证金库；工作站容器无 `/data`、无 API Key、无宿主机 PID，且无法访问控制面内部管理接口。 | 生产环境首选，通过 `./install.sh docker` 或 `./install.sh mesh` 部署。 |
| **工作站内共享 `/workspace`** | 为确保附件分析、网页上传（`browser_upload`）与下载（`/workspace/downloads/`）对普通用户顺畅无阻，沙箱与浏览器在工作站容器内共享 `/workspace`。 | 建议部署在独立干净的服务器；避免在同一浏览器会话中登录网银或核心云主账号的同时运行外部脚本。 |
| **本机体验模式（`native-local`）** | 默认启用 `confirm-writes` 写前逐次确认，结合内核调用者识别与高危命令拦截，但不等同于容器级强隔离。 | 适合本地快速试用；7×24 高自主任务请使用 Docker 或私网模式。 |

---

<a id="快速部署"></a>

## 快速部署

所有部署模式均已内置官方 Pi SDK（无需预先安装独立 Agent CLI），默认适配中国大陆网络环境与镜像加速。

### 1. 本机快速体验（macOS / Linux）
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh local
```

### 2. Docker 完整部署（推荐：NAS / 家庭主机 / 云服务器）
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh docker
# 新购 Ubuntu 24.04 云主机零 SSH 初始化：直接将 deploy/cloud-init.yaml 贴入云厂商 User Data
```

### 3. 自建 Headscale 零信任私网部署
与 Docker 单机版复用同一套数据卷，开启或关闭私网均完整保留历史会话、长期记忆与凭证。
```bash
# 公网 443 自动签发证书 + 3478/udp STUN 直连模式
./install.sh mesh mesh.example.com

# 国内云主机前置 Nginx / Caddy 反代模式
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# 生成客户端一键入网链接与一次性配对码（粘贴到 Dao.app 即可自动接入）
./deploy/mesh/mesh.sh join-link
```

### 4. macOS 独立桌面客户端
```bash
npm --prefix packages/desktop install
./scripts/build-mesh-helper.sh    # 编译内置 tsnet 私网组件（需 Go 环境；连接私网模式必需）
npm run desktop                   # 开发模式运行
npm run desktop:package           # 打包独立 macOS Dao.app（含 WebGL 水墨图标）
```

<details>
<summary><strong>日常运维、一致性备份与平滑升级</strong></summary>

```bash
./install.sh status                # 查看容器与服务运行状态
./install.sh doctor                # 全面体检 SQLite / 沙箱 / 浏览器 / 模型与磁盘
./install.sh backup                # SQLite VACUUM INTO 在线一致性备份 + SHA-256 校验
./install.sh restore <备份.tar.gz> # 完整性校验恢复（默认吊销快照中的旧设备会话）
./install.sh update                # 先自动备份（失败即中止），再构建并平滑重启
./install.sh pair [设备名]          # 签发 10 分钟一次性新设备配对链接
```

</details>

<details>
<summary><strong>本地开发检查与自动化测试（88 项）</strong></summary>

```bash
npm run check   # 严格 TypeScript 类型检查
npm test        # 构建前端并运行全部 88 项自动化测试
```

</details>

---

## 文档索引

| 文档 | 内容说明 |
| :--- | :--- |
| [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md) | 标杆项目分析与产品定位演进 |
| [02 — 架构、执行器、私网与零信任安全设计](docs/02-architecture-and-security-design.md) | 隔离架构、Headscale 私网、凭证金库与审批模型 |
| [03 — 技术选型、工程清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md) | 工程实现清单与版本演进记录 |
| [04 — v0.9 移动端协议、跨重启恢复与私网演进](docs/04-mobile-protocol-and-v09-architecture.md) | 多端协议规范、长任务断点与内嵌网络演进评估 |
| [单文件可交互式架构设计图](docs/architecture-diagram.html) | 可直接在浏览器中打开查看的交互架构蓝图 |

---

<div align="center">
  <a href="LICENSE">MIT License</a> © 2026 Cheng Zheng
</div>
