<div align="center">

<a href="#quickstart">
  <img src="docs/assets/dao-hero.gif" alt="Dao — Self-Hosted Autonomous Personal Assistant" width="840" />
</a>

<br />

**English** · **[简体中文](README.zh-CN.md)**

<p>
  <a href="https://github.com/Joeycz/dao/releases"><img src="https://img.shields.io/badge/version-v0.9.0-3f7a63?style=flat-square" alt="Version v0.9.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f6b5f?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.12-2d634f?style=flat-square" alt="Node.js >= 24.12" />
  <img src="https://img.shields.io/badge/tests-88%20passing-3f7a63?style=flat-square" alt="88 Automated Tests" />
  <img src="https://img.shields.io/badge/deployment-100%25%20Self--Hosted-22302b?style=flat-square" alt="100% Self-Hosted" />
</p>

<p>
  <strong>One user. One long-lived autonomous assistant. One continuous timeline — running 24/7 on your own server.</strong><br />
  Close your laptop and walk away. Dao keeps browsing, researching, scheduling, and preparing deliverables in the background, notifying you only when it finishes or needs your decision.
</p>

</div>

---

## See Dao in Action

<div align="center">
  <img src="docs/assets/dao-demo-workspace.gif" alt="Dao Interactive Workspace Demo — Attachments, Cloud Browser, Deliverables, Approval & OAuth Models" width="840" />
</div>

<br />

<table>
  <tr>
    <td width="210" align="center" valign="middle">
      <img src="docs/assets/dao-icon-motion.gif" alt="Dao 3D WebGL Ink-in-Water App Icon" width="168" />
    </td>
    <td valign="middle">
      <h3>Living 3D Ink-in-Water Presence</h3>
      <p>
        Instead of a noisy developer console or a cartoonish bot avatar, Dao renders a real-time <strong>3D volumetric WebGL ink-in-water presence</strong> (<em>InkOrb</em>) that shifts fluidly across states:
      </p>
      <ul>
        <li><strong>Idle</strong> — calm, breathing Xuan-paper ink plume ready for delegation.</li>
        <li><strong>Working</strong> — swirling Taiji-like vortex while running background tools &amp; cloud browsing.</li>
        <li><strong>Waiting</strong> — warm cinnabar-vermilion ripple signaling a human approval, login, or takeover.</li>
        <li><strong>Done</strong> — gentle ink diffusion settling back once deliverables arrive.</li>
      </ul>
      <p>
        Native <strong>macOS Desktop App</strong> with frameless traffic-light chrome, built-in userspace private mesh (<code>tsnet</code>, zero system VPN required), and matching WebGL-rendered app icon.
      </p>
    </td>
  </tr>
</table>

---

## Why Dao

- **CLI agents are fragile**: close your terminal and the task dies; no durable queue, no scheduled check-ins, no remote browser takeover, and no audited boundary for risky actions.
- **Multi-bot platforms are bloated**: dozens of threads, bot handoffs, and admin dashboards turn a personal assistant into a second job.
- **Cloud assistants lock you in**: Dao brings the clean single-timeline autonomous assistant experience to **your own hardware, your own private mesh, and your own AI accounts** with zero dependency on any Dao cloud service.

---

## Key Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>Continuous Single-Timeline Runtime</h4>
      <ul>
        <li>Durable SQLite WAL timeline with cursor pagination &amp; incremental SSE replay</li>
        <li>Mid-run live steering without aborting the active job</li>
        <li>Long-term memory (<code>MEMORY.md</code> + FTS5) with automatic pre-compaction archiving</li>
        <li>Timezone-aware cron &amp; one-shot scheduler with misfire catch-up and cheap shell gates</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>Attachments, Cloud Browser &amp; Deliverables</h4>
      <ul>
        <li>Drag-and-drop, paste, or pick <strong>any file type</strong> (images, PDF, Office, CSV, ZIP, code); multimodal models see images natively</li>
        <li>Headful Xvfb Chromium with single-tab reuse, chronological inline preview cards &amp; fullscreen live takeover</li>
        <li><strong>CDP Isolated World Blind Fill</strong>: enter passwords/OTPs without secrets ever entering LLM context</li>
        <li>First-class <code>deliver_file</code> cards with in-chat preview &amp; authenticated download</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>Flexible AI Models &amp; Subscription Login</h4>
      <ul>
        <li>Built on official <strong>Pi SDK</strong> (no reinvented tool loop)</li>
        <li><strong>Automatic model discovery</strong> (<code>/v1/models</code>) for OpenAI-compatible &amp; Anthropic-compatible gateways</li>
        <li>Built-in <strong>OAuth subscription login</strong> for <strong>Codex (ChatGPT Plus/Pro)</strong>, <strong>Claude Code (Claude Pro/Max)</strong>, <strong>GitHub Copilot</strong>, and <strong>Kimi Code</strong></li>
        <li>Multi-provider failover with strict <code>private → external</code> data-boundary isolation</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h4>Zero-Trust Mesh &amp; Defense in Depth</h4>
      <ul>
        <li>Self-hosted <strong>Headscale + embedded DERP</strong> (<code>443/tcp</code> &amp; <code>3478/udp</code>); no public Web/API port needed</li>
        <li>Desktop bundles a userspace <code>tsnet</code> helper — paste one <code>dao://join</code> link and connect without touching system Tailscale</li>
        <li>Control Plane (<code>dao</code>) and Agent Workstation (<code>sandbox</code>) split into isolated containers &amp; networks</li>
        <li>3-tier encrypted Secrets Vault (<code>auto</code> / <code>ask</code> / <code>never</code>), MCP Host, and Desktop global kill switch (<code>Cmd+Shift+K</code>)</li>
      </ul>
    </td>
  </tr>
</table>

---

## Architecture & Security Boundary

<div align="center">
  <img src="docs/assets/dao-architecture.svg" alt="Dao Zero-Trust Self-Hosted Architecture" width="880" />
</div>

### Honest Security Boundaries
- **Control Plane vs. Workstation Isolation**: In Docker / Private Mesh modes, the Control Plane (`dao`) owns `dao.db`, encrypted provider keys, OAuth tokens, and the Secrets Vault, while the Agent Workstation (`sandbox`, housing the execution shell and headful Chromium) has **zero access** to `/data`, API keys, or host PIDs, and is blocked from reaching internal control-plane endpoints.
- **Shared Workstation Boundary (Deploy on a Clean Host)**: To keep file workflows (`browser_upload`, `/workspace/uploads/`, `/workspace/downloads/`) seamless, the sandbox shell and cloud browser share `/workspace` inside the workstation container. We recommend deploying Dao on a dedicated clean host and avoiding banking/root cloud consoles in the same browser session as untrusted scripts.
- **Native Local Mode**: Defaults to `confirm-writes` (per-action approval) with local kernel caller verification and high-risk command guards; use Docker mode for autonomous execution.

---

<a id="quickstart"></a>

## Quickstart (3 Self-Hosted Modes)

All modes ship with the official Pi SDK pre-bundled (no separate Agent CLI needed) and support domestic mirror acceleration out of the box.

### 1. Local Quick Trial (macOS / Linux)
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh local
```

### 2. Full Docker Deployment (Recommended for NAS / Home Server / VPS)
```bash
git clone https://github.com/Joeycz/dao.git && cd dao
./install.sh docker
# Zero-SSH Ubuntu 24.04 cloud provisioning: paste deploy/cloud-init.yaml into User Data
```

### 3. Self-Hosted Private Mesh (Headscale + Embedded DERP)
Shares the exact same business data volumes as Docker local mode — switch back and forth without losing history, memories, or credentials.
```bash
# Automatic ACME TLS on 443/tcp + STUN on 3478/udp
./install.sh mesh mesh.example.com

# Behind an existing reverse proxy (Nginx / Caddy)
DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up mesh.example.com

# Generate one-click join link for Dao Desktop & one-time pairing code
./deploy/mesh/mesh.sh join-link
```

### 4. macOS Desktop App
```bash
npm run desktop          # Run in development mode
npm run desktop:package  # Build standalone macOS Dao.app with built-in tsnet & WebGL icon
```

### 5. Day-2 Operations & Maintenance
```bash
./install.sh status               # Service health & status
./install.sh doctor               # Check SQLite, sandbox, Chromium, provider & disk
./install.sh backup               # Online SQLite VACUUM INTO snapshot + SHA-256 checksum
./install.sh restore <file.tar.gz> # Verified restore (revokes stale device sessions)
./install.sh update               # Auto-backup first, then rebuild & restart
./install.sh pair [device-name]   # Issue 10-minute one-time pairing link
```

---

## Development & Verification

```bash
npm run check   # Strict TypeScript check
npm test        # Build web bundle & run all 88 automated tests
```

## Documentation

- [01 — Landscape & Benchmark Research](docs/01-landscape-and-benchmark-research.md)
- [02 — Architecture, Executor, Private Mesh & Zero-Trust Design](docs/02-architecture-and-security-design.md)
- [03 — Tech Stack, Engineering Inventory & Roadmap](docs/03-tech-stack-and-phased-roadmap.md)
- [04 — Mobile v1 Protocol, Restart Recovery & Mesh Evolution](docs/04-mobile-protocol-and-v09-architecture.md)
- [Interactive Architecture Diagram](docs/architecture-diagram.html)

---

## License

[MIT](LICENSE) © 2026 Cheng Zheng
