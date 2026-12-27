import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { createPiAdapter } from '../packages/server/executors/pi.ts'
import type { ExecutorRunInput } from '../packages/server/executors/types.ts'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const connectDesktop = require('../packages/desktop/connect.cjs') as {
  isAllowedAppRequestUrl: (url: string, origin: string) => boolean
  isAllowedDownloadUrl: (url: string, origin: string) => boolean
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XQAAAAASUVORK5CYII=',
  'base64',
)

function headers(host: string, cookie: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'web',
    'idempotency-key': randomUUID(),
    cookie,
    ...extra,
  }
}

test('Chat attachments: upload arbitrary files, enforce safe inline/download, persist on jobs, and sanitize filenames', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-uploads-'))
  const capturedInputs: ExecutorRunInput[] = []
  const cfg = configuration({
    DAO_HOME: dir,
    DEEPSEEK_API_KEY: 'sk-test-upload',
    DAO_LOCAL_CALLERS: 'off',
    DAO_MAX_UPLOAD_BYTES: String(256 * 1024),
  })
  const app = createApp(cfg, {
    executor: {
      id: 'fake',
      displayName: 'Fake',
      async run(input, hooks) {
        capturedInputs.push(input)
        hooks.onText(`收到 ${input.attachments?.length ?? 0} 个附件`)
      },
    },
  })

  try {
    const host = cfg.origin.host
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'web', 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: { token: app.dao.auth.bootstrapCode! },
    })
    assert.equal(pairRes.statusCode, 200)
    const cookie = pairRes.headers['set-cookie']!.toString().split(';')[0]!

    // 1. Upload PNG image with Chinese filename
    const pngRes = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: headers(host, cookie, {
        'content-type': 'application/octet-stream',
        'x-upload-filename': encodeURIComponent('设计稿-封面.png'),
        'x-upload-mime': 'image/png',
      }),
      payload: PNG_1X1,
    })
    assert.equal(pngRes.statusCode, 200)
    const pngBody = pngRes.json() as { ok: true; attachment: { id: string; filename: string; mimeType: string; isImage: boolean; workspacePath: string } }
    assert.equal(pngBody.attachment.filename, '设计稿-封面.png')
    assert.equal(pngBody.attachment.mimeType, 'image/png')
    assert.equal(pngBody.attachment.isImage, true)
    assert.match(pngBody.attachment.workspacePath, /^\/workspace\/uploads\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{8}-设计稿-封面\.png$/)

    // 2. Upload PDF + dotfile + path traversal name -> sanitized safely
    const pdfRes = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: headers(host, cookie, {
        'content-type': 'application/octet-stream',
        'x-upload-filename': encodeURIComponent('../../.secret-report.pdf'),
      }),
      payload: Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'),
    })
    assert.equal(pdfRes.statusCode, 200)
    const pdfAtt = (pdfRes.json() as { attachment: { id: string; filename: string; mimeType: string; isImage: boolean; workspacePath: string } }).attachment
    assert.equal(pdfAtt.filename, 'file-secret-report.pdf')
    assert.equal(pdfAtt.mimeType, 'application/pdf')
    assert.equal(pdfAtt.isImage, false)
    assert.ok(!pdfAtt.workspacePath.includes('..'))
    const hostPath = app.dao.uploads.resolveHostPath(pdfAtt.workspacePath)
    assert.ok(hostPath && existsSync(hostPath))

    // 3. Upload HTML file -> download must NEVER allow inline rendering (XSS protection)
    const htmlRes = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: headers(host, cookie, {
        'content-type': 'application/octet-stream',
        'x-upload-filename': encodeURIComponent('note.html'),
        'x-upload-mime': 'text/html',
      }),
      payload: Buffer.from('<script>alert(1)</script>'),
    })
    assert.equal(htmlRes.statusCode, 200)
    const htmlAtt = (htmlRes.json() as { attachment: { id: string; isImage: boolean } }).attachment
    assert.equal(htmlAtt.isImage, false)

    const htmlDl = await app.inject({
      method: 'GET',
      url: `/api/uploads/${htmlAtt.id}/download?inline=1`,
      headers: { host, cookie },
    })
    assert.equal(htmlDl.statusCode, 200)
    assert.match(String(htmlDl.headers['content-disposition']), /^attachment;/)
    assert.equal(htmlDl.headers['x-content-type-options'], 'nosniff')

    // PNG inline preview works cleanly when ?inline=1
    const pngInline = await app.inject({
      method: 'GET',
      url: `/api/uploads/${pngBody.attachment.id}/download?inline=1`,
      headers: { host, cookie },
    })
    assert.equal(pngInline.statusCode, 200)
    assert.match(String(pngInline.headers['content-disposition']), /^inline;/)
    assert.equal(pngInline.headers['content-type'], 'image/png')

    // Unauthenticated download must fail with 401
    const unauthDl = await app.inject({
      method: 'GET',
      url: `/api/uploads/${pngBody.attachment.id}/download`,
      headers: { host },
    })
    assert.equal(unauthDl.statusCode, 401)

    // Oversized binary upload rejected (413), and global 128 KB JSON limit still enforced on /api/jobs
    const tooBigUpload = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: headers(host, cookie, {
        'content-type': 'application/octet-stream',
        'x-upload-filename': 'huge.bin',
      }),
      payload: Buffer.alloc(300 * 1024, 0x41),
    })
    assert.equal(tooBigUpload.statusCode, 413)

    const hugeJson = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: headers(host, cookie, { 'content-type': 'application/json' }),
      payload: JSON.stringify({ prompt: 'x'.repeat(160 * 1024) }),
    })
    assert.equal(hugeJson.statusCode, 413)

    // Unknown attachment ID rejected cleanly
    const badJob = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: headers(host, cookie, { 'content-type': 'application/json' }),
      payload: { prompt: '', attachmentIds: [randomUUID()] },
    })
    assert.equal(badJob.statusCode, 400)

    // Empty prompt with valid attachments succeeds and persists on jobs
    const jobRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: headers(host, cookie, { 'content-type': 'application/json' }),
      payload: { prompt: '', attachmentIds: [pngBody.attachment.id, pdfAtt.id] },
    })
    assert.equal(jobRes.statusCode, 200)

    // Wait briefly for fake executor
    for (let i = 0; i < 40 && capturedInputs.length === 0; i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    assert.equal(capturedInputs.length, 1)
    assert.equal(capturedInputs[0]!.attachments?.length, 2)

    const pageRes = await app.inject({
      method: 'GET',
      url: '/api/jobs?limit=10',
      headers: { host, cookie },
    })
    assert.equal(pageRes.statusCode, 200)
    const page = pageRes.json() as { jobs: Array<{ attachments?: Array<{ id: string; filename: string }> }> }
    assert.equal(page.jobs[0]?.attachments?.length, 2)
    assert.equal(page.jobs[0]?.attachments?.[0]?.filename, '设计稿-封面.png')

    // Desktop allowlist permits blob: previews and /api/uploads/:uuid/download
    assert.equal(connectDesktop.isAllowedAppRequestUrl('blob:http://127.0.0.1:5370/abc', 'http://127.0.0.1:5370'), true)
    assert.equal(
      connectDesktop.isAllowedDownloadUrl(`http://127.0.0.1:5370/api/uploads/${pdfAtt.id}/download`, 'http://127.0.0.1:5370'),
      true,
    )
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PiAdapter attaches multimodal image blocks for vision models and workspace paths only for text-only models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-pi-att-'))
  const capturedBodies: Array<Record<string, unknown>> = []
  const mockLlm = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    capturedBodies.push(parsed)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end([
      `data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', content: '已收到附件' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''))
  })
  await new Promise<void>(r => mockLlm.listen(0, '127.0.0.1', () => r()))
  const port = (mockLlm.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}/v1`

  try {
    const cfg = configuration({ DAO_HOME: dir, DAO_LOCAL_CALLERS: 'off' })
    const app = createApp(cfg)
    const imgAtt = await app.dao.uploads.save({ filename: 'shot.png', mimeHint: 'image/png', data: PNG_1X1 })
    const txtAtt = await app.dao.uploads.save({ filename: 'data.csv', mimeHint: 'text/csv', data: Buffer.from('a,b\n1,2\n') })
    await app.close()

    // Case 1: vision-capable OpenAI-compatible model (gpt-4o) receives image_url + workspace paths
    const visionAdapter = createPiAdapter({
      dataDir: dir,
      apiKey: 'sk-vision',
      baseUrl,
      model: 'gpt-4o',
      api: 'openai-completions',
    })
    let out1 = ''
    await visionAdapter.run(
      { jobId: randomUUID(), prompt: '看看这两份材料', attachments: [imgAtt, txtAtt] },
      {
        signal: new AbortController().signal,
        onText: d => { out1 += d },
        onActivity() {},
        approve: async () => true,
        onCheckpoint() {},
      },
    )
    assert.equal(out1, '已收到附件')
    const visionBodyStr = JSON.stringify(capturedBodies[0])
    assert.match(visionBodyStr, /image_url/)
    assert.match(visionBodyStr, /\/workspace\/uploads\//)
    assert.match(visionBodyStr, /data\.csv/)

    // Case 2: text-only model (my-text-only-llm) receives workspace paths WITHOUT image_url
    const dir2 = mkdtempSync(join(tmpdir(), 'dao-pi-att-text-'))
    try {
      const app2 = createApp(configuration({ DAO_HOME: dir2, DAO_LOCAL_CALLERS: 'off' }))
      const img2 = await app2.dao.uploads.save({ filename: 'shot.png', mimeHint: 'image/png', data: PNG_1X1 })
      await app2.close()
      const textAdapter = createPiAdapter({
        dataDir: dir2,
        apiKey: 'sk-text',
        baseUrl,
        model: 'custom-text-only-model',
        api: 'openai-completions',
      })
      await textAdapter.run(
        { jobId: randomUUID(), prompt: '', attachments: [img2] },
        {
          signal: new AbortController().signal,
          onText() {},
          onActivity() {},
          approve: async () => true,
          onCheckpoint() {},
        },
      )
      const textBodyStr = JSON.stringify(capturedBodies[1])
      assert.doesNotMatch(textBodyStr, /image_url/)
      assert.match(textBodyStr, /\/workspace\/uploads\//)
    } finally {
      rmSync(dir2, { recursive: true, force: true })
    }
  } finally {
    await new Promise<void>(r => mockLlm.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})
