<div align="center">

<a href="#quickstart">
  <img src="docs/assets/dao-hero.gif" alt="Dao — Self-Hosted Autonomous Personal Assistant" width="880" />
</a>

<br />
<br />

**English** &nbsp;·&nbsp; **[简体中文](README.zh-CN.md)**

<p>
  <a href="https://github.com/Joeycz/dao/releases"><img src="https://img.shields.io/badge/release-v0.9.0-2d5e4c?style=flat-square" alt="Release v0.9.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f6b5f?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.12-2d5e4c?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/tests-88%20passing-3f7a63?style=flat-square" alt="88 Automated Tests" />
  <img src="https://img.shields.io/badge/hosting-100%25%20self--hosted-1e2c27?style=flat-square" alt="100% Self-Hosted" />
</p>

<h3>One user. One long-lived autonomous assistant. One continuous timeline.</h3>

<p>
  Delegate tasks in plain language, close your laptop, and walk away.<br />
  Dao keeps working 24/7 on your own server — browsing, analyzing files, running schedules, and delivering finished results — notifying you only when work completes or needs your decision.
</p>

<p>
  <a href="#see-dao-in-action">Demo</a> &nbsp;·&nbsp;
  <a href="#living-3d-ink-presence">3D Ink Presence</a> &nbsp;·&nbsp;
  <a href="#why-dao">Why Dao</a> &nbsp;·&nbsp;
  <a href="#capabilities">Capabilities</a> &nbsp;·&nbsp;
  <a href="#architecture--security">Architecture &amp; Security</a> &nbsp;·&nbsp;
  <a href="#quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="#documentation">Docs</a>
</p>

</div>

---

## See Dao in Action

### 1. Live Cloud Browser, Blind Credential Fill &amp; Human Takeover
> Recorded on a 1280×800 Dao workspace with Openscreen — Dao opens an internal supplier portal, pauses at the login page with a **CDP Isolated World Blind Fill** modal (credentials never enter chat or LLM context), hands over the fullscreen live browser, and returns to a 3-column split view with a structured low-stock summary.

<div align="center">
  <img src="docs/assets/dao-demo-browser.gif" alt="Dao Cloud Browser Demo — Live Preview Card, CDP Isolated World Blind Fill, Fullscreen Takeover & 3-Column Workspace" width="880" />
</div>

### 2. Attachments, Structured Deliverables, Approval Gate &amp; Models
> Attaching `春季预订.csv`, generating a structured allocation table and downloadable deliverable, confirming an external send at the approval gate, and configuring models via auto-discovery and subscription login.

<div align="center">
  <img src="docs/assets/dao-demo-workspace.gif" alt="Dao Interactive Workspace Demo — File Attachments, Structured Deliverables, Human Approval Gate, Model Discovery & Subscription Login" width="880" />
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-browser.png"><img src="docs/assets/dao-browser.png" alt="3-column workspace with live cloud browser drawer and inline preview card" width="100%" /></a>
      <br />
      <sub><strong>Live Cloud Browser &amp; 3-Column Split View</strong><br />Inline timeline card synced side-by-side with interactive Chromium</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-approval.png"><img src="docs/assets/dao-approval.png" alt="Deliverable card and one-click human approval gate" width="100%" /></a>
      <br />
      <sub><strong>Deliverables &amp; Approval Gate</strong><br />Preview/download outputs and confirm external side effects</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-models.png"><img src="docs/assets/dao-models.png" alt="Automatic model discovery and inline search dropdown" width="100%" /></a>
      <br />
      <sub><strong>Auto Model Discovery</strong><br />Fetch &amp; filter models from OpenAI / Anthropic gateways</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="docs/assets/dao-accounts.png"><img src="docs/assets/dao-accounts.png" alt="Built-in OAuth login for Codex, Claude Code, Copilot and Kimi" width="100%" /></a>
      <br />
      <sub><strong>Direct Subscription Login</strong><br />Encrypted OAuth for Codex, Claude, Copilot &amp; Kimi</sub>
    </td>
  </tr>
</table>

---

## Living 3D Ink Presence

<table>
  <tr>
    <td width="220" align="center" valign="middle">
      <img src="docs/assets/dao-icon-motion.gif" alt="Dao 3D WebGL Ink-in-Water App Icon" width="192" />
    </td>
    <td valign="middle">
      <p>
        Instead of a noisy developer console or static bot avatar, Dao renders a real-time <strong>3D volumetric WebGL ink-in-water presence</strong> (<em>InkOrb</em>) across Web and the native macOS app:
      </p>
      <table>
        <thead>
          <tr>
            <th align="left">State</th>
            <th align="left">Visual Expression</th>
            <th align="left">Meaning</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Idle</strong></td>
            <td>Calm, breathing Xuan-paper ink plume</td>
            <td>Ready for delegation</td>
          </tr>
          <tr>
            <td><strong>Working</strong></td>
            <td>Swirling Taiji-like volumetric vortex</td>
            <td>Running background tools or cloud browser</td>
          </tr>
          <tr>
            <td><strong>Waiting</strong></td>
            <td>Warm cinnabar-vermilion ripple</td>
            <td>Needs your approval, login, or live takeover</td>
          </tr>
          <tr>
            <td><strong>Done</strong></td>
            <td>Gentle ink diffusion settling back</td>
            <td>Deliverables ready in your timeline</td>
          </tr>
        </tbody>
      </table>
      <p>
        Pairs with the native <strong>macOS Desktop App (<code>Dao.app</code>)</strong> — frameless traffic-light chrome, matching WebGL-rendered icon, native notifications, and built-in userspace private mesh (<code>tsnet</code>) requiring zero system VPN changes.
      </p>
    </td>
  </tr>
</table>

---

## Why Dao

| Capability | Terminal CLI Agents | Multi-Bot Platforms | Closed Cloud Assistants | **Dao** |
| :--- | :---: | :---: | :---: | :---: |
| Keeps running after closing laptop | No | Partial | Yes | **Yes (24/7 server)** |
| Single continuous timeline (zero thread sprawl) | No | No | Partial | **Yes** |
| Live headful browser takeover &amp; blind password fill | No | Rare | Yes | **Yes (CDP Isolated World)** |
| Explicit human approval gate &amp; global kill switch | Partial | Partial | Limited | **Yes (`Cmd+Shift+K`)** |
| 100% self-hosted with private WireGuard mesh | Local only | Self-hostable | No | **Yes (Headscale + DERP)** |
| Subscription OAuth + OpenAI / Anthropic gateways | Partial | API keys only | Locked | **Yes (both)** |

---

## Capabilities

### 1. Continuous Single-Timeline Runtime
- **Durable State &amp; Replay**: SQLite WAL timeline with cursor pagination and incremental SSE catch-up across Web and Desktop devices.
- **Live Mid-Run Steering**: Send follow-up instructions while a job is running without aborting or losing context.
- **Real Long-Term Memory**: Structured `MEMORY.md` + SQLite FTS5 full-text recall, plus automatic pre-compaction archiving before long sessions grow bloated.
- **Timezone-Aware Automation**: Recurring cron and one-shot scheduled jobs with misfire catch-up, failure alerting, auto-pause, and lightweight shell pre-checks.

### 2. Attachments, Cloud Browser &amp; Deliverables
- **Arbitrary File Uploads**: Pick, drag-and-drop, or paste images, PDFs, Office docs, CSVs, ZIPs, or source files; multimodal models inspect images natively.
- **Takeover-Ready Cloud Browser**: Headful Xvfb Chromium with single-tab reuse, chronological inline preview cards, and one-click fullscreen human takeover.
- **Blind Credential Fill**: Passwords and OTPs are injected via a CDP Isolated World directly into the target page — secrets never enter chat history, logs, or LLM context.
- **First-Class Deliverables**: Files produced via `deliver_file` appear as clean preview and authenticated download cards directly in the conversation.

### 3. Open AI Runtime &amp; Subscription Accounts
- **Official Pi SDK Core**: Built directly on `@earendil-works/pi-coding-agent` without reinventing an agent loop.
- **Automatic Model Discovery**: Query `/v1/models` on OpenAI-compatible and Anthropic-compatible gateways with inline search filtering.
- **Built-In Subscription Login**: Encrypted OAuth flows with auto-refresh for **Codex (ChatGPT Plus/Pro)**, **Claude Code (Claude Pro/Max)**, **GitHub Copilot**, and **Kimi Code**.
- **Strict Failover Boundary**: Automatic failover across configured providers while strictly preventing `private` model jobs from spilling over to external public endpoints.

### 4. Zero-Trust Private Mesh &amp; Defense in Depth
- **No Public Web/API Port**: Self-hosted **Headscale + embedded DERP** needs only `443/tcp` and `3478/udp`; all control-plane traffic stays inside WireGuard and Unix sockets.
- **One-Link Desktop Join**: Paste a `dao://join` link into `Dao.app` to connect via the bundled userspace `tsnet` helper without touching your host's Tailscale setup.
- **Encrypted Vault &amp; Extensibility**: 3-tier Secrets Vault (`auto` / `ask` / `never`), standard MCP Host (Streamable HTTP / Stdio), and local Desktop CUA with explicit lease &amp; `Cmd+Shift+K` kill switch.

---

## Architecture &amp; Security

<div align="center">
  <img src="docs/assets/dao-architecture.svg" alt="Dao Zero-Trust Self-Hosted Architecture" width="880" />
</div>

<br />

| Layer / Mode | Isolation Guarantee | Recommended Practice |
| :--- | :--- | :--- |
| **Control Plane (`dao`) vs. Workstation (`sandbox`)** | Control Plane exclusively owns `dao.db`, AES-256-GCM provider keys, OAuth tokens, and the Secrets Vault. The Workstation container has **zero access** to `/data`, API keys, host PIDs, or internal control-plane endpoints. | Preferred production deployment via `./install.sh docker` or `./install.sh mesh`. |
| **Shared `/workspace` inside Workstation** | Sandbox shell and headful Chromium share `/workspace` so attachments, `browser_upload`, and `/workspace/downloads/` work seamlessly without manual transfers. | Deploy on a dedicated clean server; avoid logging into banking or root cloud consoles alongside untrusted scripts. |
| **Native Local Mode (`native-local`)** | Defaults to `confirm-writes` (per-action confirmation) with kernel local-caller verification and high-risk command guards, without OS-level container isolation. | Great for local trial; switch to Docker / Private Mesh for autonomous 24/7 execution. |

---

<a id="quickstart"></a>

## Quickstart

All modes bundle the official Pi SDK (no separate Agent CLI required) and support domestic mirror acceleration out of the box.

### 1. Local Quick Trial (macOS / Linux)
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh local
```

### 2. Full Docker Deployment (NAS / Home Server / VPS)
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh docker
# Zero-SSH Ubuntu 24.04 cloud init: paste deploy/cloud-init.yaml into your provider's User Data
```

### 3. Self-Hosted Private Mesh (Headscale + Embedded DERP)
Reuses the exact same business data volumes as Docker local mode — switch freely without losing history, memories, or credentials.
```bash
# Direct ACME TLS on 443/tcp + STUN on 3478/udp
./install.sh mesh mesh.example.com

# Behind an existing Nginx / Caddy reverse proxy
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# Generate one-click join link & one-time pairing code for Dao Desktop
./deploy/mesh/mesh.sh join-link
```

### 4. macOS Desktop App
```bash
npm --prefix packages/desktop install
./scripts/build-mesh-helper.sh    # Builds bundled tsnet helper (requires Go; needed for Private Mesh)
npm run desktop                   # Launch in development mode
npm run desktop:package           # Package standalone macOS Dao.app with WebGL icon
```

<details>
<summary><strong>Day-2 Operations, Online Backup &amp; Maintenance</strong></summary>

```bash
./install.sh status                # Container & service status
./install.sh doctor                # Verify SQLite, sandbox, Chromium, provider & disk health
./install.sh backup                # Online SQLite VACUUM INTO snapshot + SHA-256 checksum
./install.sh restore <file.tar.gz> # Verified restore (revokes stale device sessions by default)
./install.sh update                # Auto-backup first, then rebuild & restart cleanly
./install.sh pair [device-name]    # Issue a 10-minute one-time device pairing link
```

</details>

<details>
<summary><strong>Development &amp; Automated Verification (88 Tests)</strong></summary>

```bash
npm run check   # Strict TypeScript check
npm test        # Build web bundle & run all 88 automated tests
```

</details>

---

## Documentation

| Document | Topic |
| :--- | :--- |
| [01 — Landscape &amp; Benchmark Research](docs/01-landscape-and-benchmark-research.md) | Product benchmarks and architectural lessons |
| [02 — Architecture &amp; Zero-Trust Design](docs/02-architecture-and-security-design.md) | Executor isolation, Headscale private mesh, Vault &amp; approval model |
| [03 — Tech Stack &amp; Roadmap](docs/03-tech-stack-and-phased-roadmap.md) | Engineering inventory and release progression |
| [04 — Mobile v1 Protocol &amp; Restart Recovery](docs/04-mobile-protocol-and-v09-architecture.md) | Cross-client API contract, long-job recovery &amp; mesh evolution |
| [Interactive Architecture Diagram](docs/architecture-diagram.html) | Standalone interactive visual blueprint |

---

<div align="center">
  <a href="LICENSE">MIT License</a> © 2026 Cheng Zheng
</div>
