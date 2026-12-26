import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

async function startUploadMockCdpServer() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const sockets = new Set<import('node:stream').Duplex>()
  let hasFileInput = true
  let fillReturnsFileInput = false

  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = server.address()
      const port = addr && typeof addr !== 'string' ? addr.port : 0
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]))
      return
    }
    res.writeHead(404).end()
  })

  server.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    let buf = Buffer.alloc(0)
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f
        const masked = (buf[1]! & 0x80) !== 0
        let len = buf[1]! & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        buf = buf.subarray(offset + maskLen + len)
        if (opcode === 8) { socket.end(); return }
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!

        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        const params = msg.params ?? {}
        calls.push({ method: msg.method, params })

        let result: Record<string, unknown> = {}
        if (msg.method === 'Runtime.evaluate') {
          const expr = String(params.expression || '')
          if (expr.includes('IS_FILE_INPUT')) {
            result = { result: { value: fillReturnsFileInput ? 'IS_FILE_INPUT' : 'OK' } }
          } else if (expr.includes('querySelectorAll') && expr.includes('input[type="file"]')) {
            result = hasFileInput ? { result: { objectId: 'obj-file-auto-1' } } : { result: { value: null } }
          } else if (expr.includes('querySelector(') && expr.includes('input[type="file"]')) {
            result = hasFileInput ? { result: { objectId: 'obj-file-css-1' } } : { result: { value: null } }
          } else {
            result = { result: { value: JSON.stringify({ url: 'https://example.com/compose', origin: 'https://example.com', title: 'Compose', readyState: 'complete', isHtml: true, textLen: 42 }) } }
          }
        } else if (msg.method === 'Runtime.callFunctionOn') {
          const fn = String(params.functionDeclaration || '')
          if (fn.includes('accept=')) {
            result = { result: { value: JSON.stringify({ label: 'input[type="file"] accept=image/*,video/* multiple', multiple: true, accept: 'image/*,video/*', disabled: false }) } }
          } else if (fn.includes('this.files ? this.files.length')) {
            result = { result: { value: 2 } }
          } else if (fn.includes('IS_FILE_INPUT')) {
            result = { result: { value: fillReturnsFileInput ? 'IS_FILE_INPUT' : 'OK' } }
          }
        } else if (msg.method === 'DOM.describeNode') {
          result = { node: { backendNodeId: 777 } }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0

  return {
    endpoint: `http://127.0.0.1:${port}`,
    calls,
    setHasFileInput(v: boolean) { hasFileInput = v },
    setFillReturnsFileInput(v: boolean) { fillReturnsFileInput = v },
    emitEvent(method: string, params: Record<string, unknown>) {
      const frame = encodeWsText(JSON.stringify({ method, params }))
      for (const s of sockets) s.write(frame)
    },
    async close() {
      for (const s of sockets) s.destroy()
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test('browser workstation: auto download path, DOM.setFileInputFiles upload, path guards, and browser_fill file-input error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-browser-ws-'))
  const workspaceRoot = join(dir, 'workspace')
  const outsideFile = join(dir, 'outside-secret.txt')
  mkdirSync(join(workspaceRoot, 'img'), { recursive: true })
  mkdirSync(join(workspaceRoot, '.ssh'), { recursive: true })
  mkdirSync(join(workspaceRoot, '.hidden'), { recursive: true })
  writeFileSync(join(workspaceRoot, 'img', 'cover.png'), Buffer.from('fake-png-bytes'))
  writeFileSync(join(workspaceRoot, 'img', 'clip.mp4'), Buffer.from('fake-mp4-bytes'))
  writeFileSync(join(workspaceRoot, '.hidden', 'secret.png'), Buffer.from('hidden-png'))
  writeFileSync(join(workspaceRoot, 'img', 'hard-orig.png'), Buffer.from('hard-bytes'))
  linkSync(join(workspaceRoot, 'img', 'hard-orig.png'), join(workspaceRoot, 'img', 'hard-link.png'))
  writeFileSync(join(workspaceRoot, 'empty.png'), Buffer.alloc(0))
  writeFileSync(join(workspaceRoot, '.env'), 'SECRET=1\n')
  writeFileSync(join(workspaceRoot, 'private.key'), 'PRIVATE KEY\n')
  writeFileSync(join(workspaceRoot, '.ssh', 'id_rsa'), 'SSH KEY\n')
  writeFileSync(outsideFile, 'host secret')
  symlinkSync(outsideFile, join(workspaceRoot, 'img', 'escape.png'))

  const mock = await startUploadMockCdpServer()
  const db = openDatabase(dir)
  const secrets = createSecretsVault(db, 'test-secret-key')
  const browser = createCdpBrowserManager({
    endpoint: mock.endpoint,
    downloadPath: '/workspace/downloads',
    db,
  })
  const interactions = createBrowserInteractions({
    db,
    browser,
    secrets,
    notify: { emit: () => {}, notify: () => {} } as never,
    emit: () => {},
  })

  try {
    const tools = createBrowserTools({
      browser,
      interactions,
      secrets,
      getExecutionMode: () => 'autonomous',
      browserWorkspaceRoot: '/workspace',
      blockedPathPrefixes: ['restricted'],
    })({
      jobId: 'job-test-1',
      workspaceRoot,
      dataDir: dir,
      hooks: {
        onActivity: () => {},
        approve: async () => true,
        onDelta: () => {},
      } as never,
      onSideEffect: () => {},
      getSecrets: () => [],
    })

    const uploadTool = tools.find(t => t.name === 'browser_upload')
    const fillTool = tools.find(t => t.name === 'browser_fill')
    assert.ok(uploadTool, 'browser_upload tool should be registered')
    assert.ok(fillTool, 'browser_fill tool should be registered')

    // 1. Upload both workspace-relative and /workspace/... logical paths via auto-matched file input.
    const uploadRes = await uploadTool.execute('call-1', {
      paths: ['img/cover.png', '/workspace/img/clip.mp4'],
    } as never, undefined, undefined, undefined as never)
    const uploadText = (uploadRes.content[0] as { text: string }).text
    assert.match(uploadText, /注入 2 个文件/)
    assert.match(uploadText, /cover\.png/)
    assert.match(uploadText, /clip\.mp4/)

    // Verify Browser.setDownloadBehavior was sent automatically on connect.
    const dlCall = mock.calls.find(c => c.method === 'Browser.setDownloadBehavior')
    assert.ok(dlCall, 'Browser.setDownloadBehavior should be configured on connect')
    assert.equal(dlCall.params.behavior, 'allow')
    assert.equal(dlCall.params.downloadPath, '/workspace/downloads')

    // Verify DOM.setFileInputFiles received TOCTOU-staged /workspace/.dao-uploads/... paths + resolved backendNodeId.
    const setFilesCall = mock.calls.find(c => c.method === 'DOM.setFileInputFiles')
    assert.ok(setFilesCall, 'DOM.setFileInputFiles should be invoked')
    assert.equal(setFilesCall.params.backendNodeId, 777)
    const sentFiles = setFilesCall.params.files as string[]
    assert.equal(sentFiles.length, 2)
    assert.match(sentFiles[0]!, /^\/workspace\/\.dao-uploads\/[^/]+\/cover\.png$/)
    assert.match(sentFiles[1]!, /^\/workspace\/\.dao-uploads\/[^/]+\/clip\.mp4$/)

    // 2. Download progress events are tracked cleanly.
    mock.emitEvent('Browser.downloadWillBegin', {
      guid: 'dl-1',
      suggestedFilename: 'report.pdf',
      url: 'https://example.com/report.pdf',
    })
    mock.emitEvent('Browser.downloadProgress', { guid: 'dl-1', state: 'completed' })
    await new Promise(r => setTimeout(r, 30))
    const downloads = browser.getRecentDownloads()
    assert.equal(downloads.length, 1)
    assert.equal(downloads[0]!.savedPath, '/workspace/downloads/report.pdf')
    assert.equal(downloads[0]!.state, 'completed')

    // 3. Security guards: reject traversal, symlink escape, sensitive files, and empty files.
    await assert.rejects(
      () => uploadTool.execute('call-2', { paths: ['../outside-secret.txt'] } as never, undefined, undefined, undefined as never),
      /工作区外/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-3', { paths: ['img/escape.png'] } as never, undefined, undefined, undefined as never),
      /符号链接/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-4', { paths: ['.env'] } as never, undefined, undefined, undefined as never),
      /敏感配置文件/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-5', { paths: ['private.key'] } as never, undefined, undefined, undefined as never),
      /敏感配置文件/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-6', { paths: ['.ssh/id_rsa'] } as never, undefined, undefined, undefined as never),
      /敏感目录/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-7', { paths: ['empty.png'] } as never, undefined, undefined, undefined as never),
      /文件为空/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-7b', { paths: ['.hidden/secret.png'] } as never, undefined, undefined, undefined as never),
      /非隐藏文件/,
    )
    await assert.rejects(
      () => uploadTool.execute('call-7c', { paths: ['img/hard-link.png'] } as never, undefined, undefined, undefined as never),
      /硬链接/,
    )

    // 4. browser_fill rejects <input type="file"> and points agent to browser_upload.
    mock.setFillReturnsFileInput(true)
    await assert.rejects(
      () => fillTool.execute('call-8', { target: 'input[type="file"]', value: '/workspace/img/cover.png' } as never, undefined, undefined, undefined as never),
      /browser_upload/,
    )

    // 5. Missing file input produces clear actionable guidance.
    mock.setHasFileInput(false)
    await assert.rejects(
      () => uploadTool.execute('call-9', { paths: ['img/cover.png'] } as never, undefined, undefined, undefined as never),
      /未找到.*<input type="file">/,
    )
  } finally {
    await browser.close()
    db.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
