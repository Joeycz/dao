import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { test } from 'node:test'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

test('human click auto-switches to newly spawned popup tab (window.open) and auto-returns to opener when popup closes', async t => {
  interface MockTarget {
    id: string
    url: string
    title: string
    sockets: Set<Duplex>
  }
  const targets = new Map<string, MockTarget>()
  const addTarget = (id: string, url: string, title: string) => {
    const entry: MockTarget = { id, url, title, sockets: new Set() }
    targets.set(id, entry)
    return entry
  }
  addTarget('tab-main', 'https://weibo.com/hot/mine', '我的 - 微博')

  let port = 0
  const allSockets = new Set<Duplex>()
  const httpServer = createServer((req, res) => {
    const url = req.url || ''
    if (url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ Browser: 'Chrome/mock', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/root` }))
      return
    }
    if (url === '/json/list') {
      // Chromium lists newest target first
      const list = Array.from(targets.values()).reverse().map(tgt => ({
        id: tgt.id,
        type: 'page',
        title: tgt.title,
        url: tgt.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${tgt.id}`,
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(list))
      return
    }
    if (url.startsWith('/json/activate/')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('Target activated')
      return
    }
    res.writeHead(404)
    res.end('Not Found')
  })

  let popupCreated = false
  httpServer.on('upgrade', (req, socket) => {
    const match = /\/devtools\/page\/([^/?]+)/.exec(req.url || '')
    const targetId = match?.[1] || ''
    const tgt = targets.get(targetId)
    if (!tgt) {
      socket.destroy()
      return
    }
    allSockets.add(socket)
    tgt.sockets.add(socket)
    socket.on('close', () => {
      allSockets.delete(socket)
      tgt.sockets.delete(socket)
    })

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
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!
        }
        if (opcode === 0x8) { socket.end(); return }
        if (opcode !== 0x1) continue

        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mouseReleased' && targetId === 'tab-main' && !popupCreated) {
          popupCreated = true
          addTarget(
            'tab-popup',
            'https://passport.weibo.com/sso/signin?entry=miniblog&disp=popup',
            '登录 - 微博',
          )
          socket.write(encodeWsText(JSON.stringify({
            method: 'Page.windowOpen',
            params: { url: 'https://passport.weibo.com/sso/signin?entry=miniblog&disp=popup', windowName: '_blank' },
          })))
        }
        let result: Record<string, unknown> = {}
        if (msg.method === 'Runtime.evaluate') {
          result = { result: { value: { url: tgt.url, title: tgt.title } } }
        } else if (msg.method === 'Page.captureScreenshot') {
          result = { data: Buffer.from(`frame-${tgt.id}`).toString('base64') }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })

  await new Promise<void>(done => httpServer.listen(0, '127.0.0.1', done))
  const addr = httpServer.address()
  assert(addr && typeof addr !== 'string')
  port = addr.port
  t.after(() => {
    for (const s of allSockets) s.destroy()
    httpServer.close()
    httpServer.closeAllConnections()
  })

  const mgr = createCdpBrowserManager({ endpoint: `http://127.0.0.1:${port}` })
  t.after(async () => { await mgr.close() })

  const activeHistory: Array<string | null> = []
  const unsub = await mgr.subscribeScreencast({
    onFrame() {},
    onTabs(_tabs, activeId) {
      activeHistory.push(activeId)
    },
  })
  t.after(unsub)

  assert.equal(mgr.status().activeTabId, 'tab-main')

  // 1) Human clicks Weibo "登录" button -> spawns popup -> manager auto-switches to tab-popup
  const clickRes = await mgr.dispatchHumanInput({ kind: 'mouse', action: 'click', x: 640, y: 200, button: 'left' })
  assert.equal(clickRes.tabId, 'tab-popup', 'human click must auto-activate newly opened login popup tab')
  assert.match(clickRes.url, /passport\.weibo\.com\/sso\/signin/)
  assert.equal(mgr.status().activeTabId, 'tab-popup')
  assert.ok(activeHistory.includes('tab-popup'), 'screencast tab listeners must be notified of popup focus switch')

  // 2) Popup self-closes after QR login succeeds -> manager auto-returns to tab-main
  const popup = targets.get('tab-popup')!
  targets.delete('tab-popup')
  for (const s of popup.sockets) s.destroy()
  await new Promise(r => setTimeout(r, 250))

  assert.equal(mgr.status().activeTabId, 'tab-main', 'closing popup must automatically switch active tab back to opener')
  assert.equal(activeHistory[activeHistory.length - 1], 'tab-main')
})
