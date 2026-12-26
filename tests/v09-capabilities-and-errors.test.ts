import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { assessShellCommand } from '../packages/server/executors/pi.ts'

test('P3-01 & P3-02: GET /api/capabilities exposes v1 contract, errors return machine-readable codes, and modular pi.ts keeps assessShellCommand', async () => {
  assert.equal(assessShellCommand('cat /var/run/docker.sock', '/tmp/dao').risky, true)
  assert.equal(assessShellCommand('ls -la', '/tmp/dao').risky, false)

  const home = mkdtempSync(join(tmpdir(), 'dao-p3-cap-'))
  const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'test-key' }))
  try {
    const host = '127.0.0.1:5370'

    // 401 UNAUTHORIZED
    const unauth = await app.inject({ method: 'GET', url: '/api/capabilities', headers: { host } })
    assert.equal(unauth.statusCode, 401)
    assert.equal(unauth.json().code, 'UNAUTHORIZED')

    // 403 FORBIDDEN on invalid host
    const badHost = await app.inject({ method: 'GET', url: '/api/health', headers: { host: 'evil.example.com' } })
    assert.equal(badHost.statusCode, 403)
    assert.equal(badHost.json().code, 'FORBIDDEN')

    // Pair and inspect /api/capabilities
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'ios', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, deviceName: 'iPhone', mode: 'bearer' },
    })
    assert.equal(pair.statusCode, 200)
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}` }

    const capRes = await app.inject({ method: 'GET', url: '/api/capabilities', headers: authHdr })
    assert.equal(capRes.statusCode, 200)
    const cap = capRes.json()
    assert.equal(cap.apiVersion, '1.0')
    assert.equal(cap.serviceVersion, '0.9.0')
    assert.deepEqual(cap.authModes, ['cookie', 'bearer'])
    assert.equal(cap.sse.supportsBootResync, true)
    assert.ok(cap.sse.bootId)
    assert.equal(cap.features.deliverables, true)
    assert.equal(cap.features.pushTokens, true)

    // 404 NOT_FOUND with machine-readable code
    const missingArt = await app.inject({ method: 'GET', url: `/api/artifacts/${randomUUID()}`, headers: authHdr })
    assert.equal(missingArt.statusCode, 404)
    assert.equal(missingArt.json().code, 'NOT_FOUND')

    // 400 BAD_REQUEST with machine-readable code
    const badBody = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'x-dao-client': 'ios', 'idempotency-key': randomUUID() },
      payload: { prompt: '' },
    })
    assert.equal(badBody.statusCode, 400)
    assert.equal(badBody.json().code, 'BAD_REQUEST')
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})
