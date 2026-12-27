<div align="center">

<a href="#快速部署">
  <img src="docs/assets/dao-hero.gif" alt="道（Dao）— 自部署个人自主智能体" width="840" />
</a>

<br />

**[English](README.md)** · **简体中文**

<p>
  <a href="https://github.com/Joeycz/dao/releases"><img src="https://img.shields.io/badge/version-v0.9.0-3f7a63?style=flat-square" alt="版本 v0.9.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f6b5f?style=flat-square" alt="MIT 开源协议" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.12-2d634f?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/tests-88%20passing-3f7a63?style=flat-square" alt="88 项自动化测试" />
  <img src="https://img.shields.io/badge/部署方式-100%25%20完全自部署-22302b?style=flat-square" alt="100% 完全自部署" />
</p>

<p>
  <strong>一个用户、一个长期在线的智能体、一条连续主时间线——完全运行在你自己的服务器上。</strong><br />
  用自然语言交代任务，合上电脑即可离开；Dao 会在云端后台继续调研、操作浏览器、执行定时巡检并交付最终成果，完成或需要确认时再主动通知你。
</p>

</div>

---

## 界面与核心交互演示

<div align="center">
  <img src="docs/assets/dao-demo-workspace.gif" alt="Dao 交互界面演示：附件上传、云端浏览器、表格交付物、人工审批与模型/账号直连" width="840" />
</div>

<br />

<table>
  <tr>
    <td width="210" align="center" valign="middle">
      <img src="docs/assets/dao-icon-motion.gif" alt="Dao 3D WebGL 水墨动态图标" width="168" />
    </td>
    <td valign="middle">
      <h3>会呼吸的 3D 水墨生命感</h3>
      <p>
        告别复杂的开发者后台和生硬的卡通头像，Dao 用原生 <strong>WebGL 3D 体积光追水墨（InkOrb）</strong> 在宣纸底色上直接表达运行状态：
      </p>
      <ul>
        <li><strong>静墨（Idle）</strong>——舒缓起伏的水墨云烟，随时待命接收委派。</li>
        <li><strong>旋流（Working）</strong>——太极般流畅旋转，表示正在后台自主处理或浏览网页。</li>
        <li><strong>朱砂（Waiting）</strong>——一抹朱砂涟漪漾开，提醒你需要人工审批、扫码或接管浏览器。</li>
        <li><strong>归静（Done）</strong>——墨韵轻散回稳，任务结果与可下载交付物已就绪。</li>
      </ul>
      <p>
        搭配无原生标题栏的 <strong>macOS 独立桌面客户端（Dao.app）</strong>，内置用户态私网（<code>tsnet</code>，免装系统 Tailscale）与同源 WebGL 渲染的应用图标。
      </p>
    </td>
  </tr>
</table>

---

## 为什么做 Dao

1. **终端 CLI 智能体太脆弱**：必须一直开着电脑盯着，合盖即中断，缺少后台队列、长期记忆、主动通知和可审计的副作用门禁。
2. **多会话 / 多 Bot 平台太重**：成堆的会话列表、多 Bot 交接和复杂后台把个人助理变成了额外的心智负担。
3. **闭源云端助理无法私有化**：Dao 把「单时间线 + 云端自主执行 + 人工审批与浏览器接管」的极简高信任体验完整带回**你自己的服务器、自己的私网与自己的 AI 账号**，不强依赖任何官方云服务。

---

## 核心能力一览

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>单会话长周期自主内核</h4>
      <ul>
        <li>SQLite WAL 持久化时间线、游标分页与断线增量 SSE 续传</li>
        <li>任务运行中支持实时「插话」补充要求，无需打断重来</li>
        <li>真长期记忆（<code>MEMORY.md</code> + FTS5 全文检索）与超长会话自动预压缩归档</li>
        <li>时区感知的周期 / 一次性定时任务、漏跑补发、失败通知与自动暂停</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>任意附件、可接管浏览器与正式交付物</h4>
      <ul>
        <li>支持点击、拖拽、粘贴上传<strong>任意类型附件</strong>（图片、PDF、Office、表格、压缩包、代码等），视觉模型原生识图</li>
        <li>有头云端浏览器（Xvfb Chromium）：默认单标签复用、按时间顺序嵌入单张实时预览卡，随时大屏人工接管</li>
        <li><strong>CDP Isolated World 隐私盲填</strong>：遇到账号密码/验证码弹窗直填网页，绝不进入模型上下文</li>
        <li>统一 <code>deliver_file</code> 交付物卡片，在对话内直接预览排版与安全下载</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>多模型自动发现与订阅账号直连</h4>
      <ul>
        <li>基于官方 <strong>Pi SDK</strong> 执行器，不重复造 Agent 循环轮子</li>
        <li><strong>自动获取模型列表</strong>（<code>/v1/models</code>），兼容 OpenAI 与 Claude / Anthropic 协议及自建网关</li>
        <li>内置 <strong>OAuth 订阅账号直接登录</strong>：支持 <strong>Codex（ChatGPT Plus/Pro）</strong>、<strong>Claude Code（Claude Pro/Max）</strong>、<strong>GitHub Copilot</strong>、<strong>Kimi Code（国内直连）</strong></li>
        <li>多服务自动容灾切换，且严格保障私有模型不静默外溢至公有云</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>零信任自建私网与纵深安全隔离</h4>
      <ul>
        <li>自建 <strong>Headscale + 内置 DERP</strong>（仅需 <code>443/tcp</code> 与 <code>3478/udp</code>），默认不向公网暴露 Web/API</li>
        <li>桌面端内置 <code>tsnet</code> 用户态私网组件，粘贴一条 <code>dao://join</code> 链接即可跨网直连，不干扰本机已有网络</li>
        <li>控制面（<code>dao</code>）与智能体工作站（<code>sandbox</code>）容器及网络物理隔离</li>
        <li>三级加密凭证金库（<code>auto</code> / <code>ask</code> / <code>never</code>）、标准 MCP Host、桌面端全局急停（<code>Cmd+Shift+K</code>）</li>
      </ul>
    </td>
  </tr>
</table>

---

## 架构与安全边界

<div align="center">
  <img src="docs/assets/dao-architecture.svg" alt="Dao 零信任自部署架构图" width="880" />
</div>

### 诚实的安全边界说明
- **控制面与工作站物理隔离**：Docker / Private Mesh 模式下，控制面（`dao`）独占 `dao.db`、加密 API Key、OAuth 凭证和凭证金库；智能体工作站（`sandbox`，内置执行沙箱与有头 Chromium）无 `/data`、无密钥、无宿主机 PID，且控制面主动阻断内部容器访问管理接口。
- **工作站内共享 `/workspace`（建议干净服务器部署）**：为了让附件分析、网页上传（`browser_upload`）与浏览器下载（`/workspace/downloads/`）对普通用户顺畅无阻，工作站内的沙箱和浏览器共享 `/workspace`。建议部署在独立干净的云主机上，避免在同一浏览器中登录网银或核心云控制台的同时运行外部脚本。
- **本机无沙箱模式**：`native-local` 默认启用 `confirm-writes` 写前逐次确认，结合内核调用者防伪与高危命令拦截，但不等同于 OS 级强沙箱；高自主场景请优先使用 Docker 部署。

---

<a id="快速部署"></a>

## 快速体验与自部署

所有安装模式均内置官方 Pi SDK，无需提前安装任何独立 Agent CLI，默认适配中国大陆网络与镜像源。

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
与 Docker 单机版复用同一套数据卷，开启或关闭私网均不丢失历史会话、记忆与凭证。
```bash
# 公网 443 自动签发证书 + 3478/udp STUN 直连模式
./install.sh mesh mesh.example.com

# 国内云主机无 443 / 前置 Nginx·Caddy 反代模式
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# 生成客户端一键入网与配对链接（粘贴到 Dao Desktop 即可自动接入）
./deploy/mesh/mesh.sh join-link
```

### 4. macOS 桌面客户端
```bash
npm run desktop          # 开发模式运行
npm run desktop:package  # 打包独立 macOS Dao.app（内置 tsnet 与 WebGL 水墨图标）
```

### 5. 日常运维、一致性备份与升级
```bash
./install.sh status                # 查看容器与服务状态
./install.sh doctor                # 全面体检 SQLite / 沙箱 / 浏览器 / 模型 / 磁盘
./install.sh backup                # SQLite VACUUM INTO 在线一致性备份 + SHA-256 校验
./install.sh restore <备份.tar.gz> # 完整性校验恢复（默认吊销快照中的旧设备会话）
./install.sh update                # 先自动备份（失败即中止），再构建并平滑重启
./install.sh pair [设备名]          # 签发 10 分钟一次性新设备连接串
```

---

## 本地检查与测试

```bash
npm run check   # 严格 TypeScript 类型检查
npm test        # 构建前端并运行全部 88 项自动化测试
```

## 文档索引

- [01 — 竞品与标杆工程深度调研](docs/01-landscape-and-benchmark-research.md)
- [02 — Dao 架构、执行器、私网与零信任安全设计方案](docs/02-architecture-and-security-design.md)
- [03 — Dao 技术选型、工程清单与分阶段路线图](docs/03-tech-stack-and-phased-roadmap.md)
- [04 — v0.9 移动端协议 v1、长任务跨重启恢复与私网演进评估](docs/04-mobile-protocol-and-v09-architecture.md)
- [单文件可交互式架构设计图](docs/architecture-diagram.html)

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
