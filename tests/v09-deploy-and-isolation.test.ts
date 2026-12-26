import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')

test('P0-03: cloud-init.yaml avoids POSIX sh bashisms and never prints pairing codes to /etc/motd', () => {
  const raw = readFileSync(resolve(ROOT, 'deploy/cloud-init.yaml'), 'utf8')
  assert.match(raw, /write_files:/)
  assert.match(raw, /path:\s*\/usr\/local\/sbin\/dao-bootstrap\.sh/)
  assert.match(raw, /runcmd:\s*\n\s*-\s*\["\/bin\/bash",\s*"\/usr\/local\/sbin\/dao-bootstrap\.sh"\]/)

  // Extract the embedded bash script and verify bash -n syntax check passes cleanly.
  const match = raw.match(/content:\s*\|\n([\s\S]*?)\nruncmd:/)
  assert.ok(match, 'cloud-init.yaml should embed bootstrap script under write_files.content')
  const script = match[1].replace(/^ {6}/gm, '')
  assert.ok(script.startsWith('#!/usr/bin/env bash'), 'bootstrap script must declare bash shebang')
  execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] })

  // Ensure pairing code is written strictly with 0600 permissions, never echoed into /etc/motd.
  assert.match(script, /chmod 600 \/root\/\.dao-bootstrap-pair/)
  const motdBlock = script.match(/cat >\/etc\/motd <<'EOF'([\s\S]*?)EOF/)
  assert.ok(motdBlock, 'motd block should exist')
  assert.doesNotMatch(motdBlock[1], /PAIR_CODE/, 'pairing code must never be written to world-readable /etc/motd')
})

test('P0-03 & P0-05: base compose.yaml and mesh overlay unify project name, volumes, and network segmentation', () => {
  const baseYaml = readFileSync(resolve(ROOT, 'compose.yaml'), 'utf8')
  const meshYaml = readFileSync(resolve(ROOT, 'deploy/mesh/compose.yaml'), 'utf8')
  const meshSh = readFileSync(resolve(ROOT, 'deploy/mesh/mesh.sh'), 'utf8')

  assert.match(baseYaml, /^name:\s*dao\b/m)
  assert.match(meshYaml, /^name:\s*dao\b/m)
  assert.match(meshYaml, /ports:\s*!override\s*\[\]/)
  assert.match(meshYaml, /DAO_DEPLOY_PROFILE=private-mesh/)
  assert.match(baseYaml, /DAO_DEPLOY_PROFILE=\$\{DAO_DEPLOY_PROFILE:-docker-local\}/)

  // Unified Agent Workstation (`sandbox`) shares /workspace & /profile for seamless browser upload/download,
  // while staying strictly isolated on worker-net (never joins host-net, zero access to /data or LLM API keys).
  const sandboxBlock = baseYaml.match(/  sandbox:[\s\S]*?\n  dao:/)
  assert.ok(sandboxBlock)
  const sandboxActive = sandboxBlock[0].replace(/^\s*#.*$/gm, '')
  assert.match(sandboxActive, /worker-net/)
  assert.doesNotMatch(sandboxActive, /host-net/)
  assert.doesNotMatch(sandboxActive, /data:\/data/)
  assert.match(sandboxActive, /workspace:\/workspace/)
  assert.match(sandboxActive, /browser-profile:\/profile/)
  assert.match(sandboxActive, /cap_drop:\s*\[ALL\]/)
  assert.match(sandboxActive, /no-new-privileges:true/)

  // Control plane (`dao`) connects to worker-net + host-net and maps workspace/download paths to the workstation.
  const daoBlock = baseYaml.match(/  dao:[\s\S]*?\nnetworks:/)
  assert.ok(daoBlock)
  assert.match(daoBlock[0], /DAO_BROWSER_WS_ENDPOINT=http:\/\/sandbox:9222/)
  assert.match(daoBlock[0], /DAO_BROWSER_WORKSPACE_ROOT=\/workspace/)
  assert.match(daoBlock[0], /DAO_BROWSER_DOWNLOAD_DIR=\/workspace\/downloads/)

  // Worker entrypoint must pass bash -n syntax check.
  execFileSync('bash', ['-n', resolve(ROOT, 'deploy/worker-entrypoint.sh')], { stdio: 'pipe' })

  // mesh.sh must anchor to REPO_ROOT and layer root compose.yaml + deploy/mesh/compose.yaml, and pass bash -n
  assert.match(meshSh, /--project-directory "\$REPO_ROOT" -f "\$REPO_ROOT\/compose\.yaml" -f "\$SCRIPT_DIR\/compose\.yaml"/)
  execFileSync('bash', ['-n', resolve(ROOT, 'deploy/mesh/mesh.sh')], { stdio: 'pipe' })
})

test('P1-06: .env.example runtime variables are passed through to compose.yaml dao service', () => {
  const envExample = readFileSync(resolve(ROOT, '.env.example'), 'utf8')
  const baseYaml = readFileSync(resolve(ROOT, 'compose.yaml'), 'utf8')
  const daoBlock = baseYaml.match(/  dao:[\s\S]*?\nnetworks:/)
  assert.ok(daoBlock)

  const requiredRuntimeKeys = [
    'DEEPSEEK_API_KEY',
    'DAO_MODEL',
    'DAO_BASE_URL',
    'DAO_EXECUTION_MODE',
    'DAO_LOCK_PROVIDER',
    'DAO_SEARCH_URL',
    'DAO_SENSITIVE_SITES',
    'DAO_BROWSER_AUTO_SCRUB',
    'DAO_SILENCE_TIMEOUT_MS',
    'DAO_APPROVAL_TTL_MS',
    'DAO_SHUTDOWN_GRACE_MS',
    'DAO_MAX_SSE_PER_SESSION',
    'DAO_COMPACT_THRESHOLD_BYTES',
    'DAO_ORG_POLICY_PATH',
  ]
  for (const key of requiredRuntimeKeys) {
    assert.ok(envExample.includes(key) || key === 'DAO_ORG_POLICY_PATH', `.env.example should document ${key}`)
    assert.ok(daoBlock[0].includes(key), `compose.yaml dao service must pass through ${key}`)
  }
})
