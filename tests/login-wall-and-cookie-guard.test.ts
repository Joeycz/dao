import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { CdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { createBrowserInteractions, normalizeTakeoverSiteKey } from '../packages/server/browser/interactions.ts'
import { createBrowserTools, detectBrowserLoginWall } from '../packages/server/browser/tools.ts'
import { openDatabase } from '../packages/server/db.ts'
import { assessShellCommand } from '../packages/server/executors/retry-policy.ts'
import { detectCookieWipeInReferencedScripts } from '../packages/server/executors/workspace-tools.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

test('detectBrowserLoginWall and normalizeTakeoverSiteKey classify redirects, gates, and normal articles cleanly', () => {
  assert.equal(normalizeTakeoverSiteKey('https://passport.weibo.com/visitor/visitor'), 'weibo.com')
  assert.equal(normalizeTakeoverSiteKey('https://s.weibo.com/top/summary'), 'weibo.com')
  assert.equal(normalizeTakeoverSiteKey('https://sub.example.com.cn/login'), 'example.com.cn')
  assert.equal(normalizeTakeoverSiteKey('http://127.0.0.1:8080/login'), '127.0.0.1')

  assert.deepEqual(
    detectBrowserLoginWall({ url: 'https://passport.weibo.com/visitor/visitor', title: 'Sina Visitor System' }),
    { kind: 'login_wall', site: 'weibo.com' },
  )
  assert.deepEqual(
    detectBrowserLoginWall({ url: 'https://weibo.com/newlogin?tabtype=weibo', title: '微博 – 随时随地发现新鲜事' }),
    { kind: 'login_wall', site: 'weibo.com' },
  )
  assert.deepEqual(
    detectBrowserLoginWall({
      url: 'https://weibo.com/1655371655/RyiYO5uWD',
      title: '微博正文 - 微博',
      snapshotText: '前方拥堵，请登录后使用',
    }),
    { kind: 'login_wall', site: 'weibo.com' },
  )
  assert.deepEqual(
    detectBrowserLoginWall({
      url: 'https://s.weibo.com/top/summary',
      title: '微博热搜',
      snapshotText: 'button "登录/注册" link "热搜榜"',
    }),
    { kind: 'logged_out_ui', site: 'weibo.com' },
  )
  assert.deepEqual(
    detectBrowserLoginWall({
      url: 'https://example.com/posts/how-login-works',
      title: 'How OAuth Works',
      snapshotText: 'article body text without login gate',
    }),
    { kind: null, site: 'example.com' },
  )
})

test('scheduled takeover timeout activates same-site cooldown, skips repeat popups, and clears on interactive takeover completion', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-login-cooldown-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const db = openDatabase(dataDir)
  t.after(() => db.close())
  const secrets = createSecretsVault(db, dataDir)

  let currentUrl = 'https://passport.weibo.com/visitor/visitor'
  let currentTitle = '微博登录'
  let currentSnap = '请使用微博客户端扫码登录'
  const fakeBrowser = {
    configured: () => true,
    leaseTab: () => {},
    getEphemeralSecrets: () => [],
    activateTab: async () => {},
    getPageMeta: async () => ({
      url: currentUrl,
      origin: new URL(currentUrl).origin,
      title: currentTitle,
    }),
    screenshot: async () => ({
      tabId: 'tab-1',
      url: currentUrl,
      title: currentTitle,
      mimeType: 'image/jpeg',
      base64: Buffer.from('jpg').toString('base64'),
    }),
    open: async () => ({
      tabId: 'tab-1',
      url: currentUrl,
      title: currentTitle,
      sensitive: false,
      reused: true,
      reloaded: false,
      tabs: [{ id: 'tab-1', url: currentUrl, title: currentTitle }],
    }),
    snapshot: async () => ({
      tabId: 'tab-1',
      url: currentUrl,
      title: currentTitle,
      treeText: currentSnap,
    }),
    setSensitiveRetention: () => {},
  } as unknown as CdpBrowserManager

  const emitted: Array<{ type: string; data?: unknown }> = []
  let takeoverNotifyCount = 0
  const interactions = createBrowserInteractions({
    db,
    browser: fakeBrowser,
    secrets,
    takeoverTimeoutMs: 40,
    takeoverCooldownMs: 60_000,
    notify: {
      onApprovalCreated() {},
      onJobFinished() {},
      onTakeoverRequested() {
        takeoverNotifyCount += 1
      },
    },
    emit: ev => emitted.push(ev),
  })

  const makeToolSet = (jobId: string, source: 'user' | 'schedule') => {
    const factory = createBrowserTools({
      browser: fakeBrowser,
      interactions,
      secrets,
      getExecutionMode: () => 'autonomous',
      allowPrivateUrls: true,
    })
    return factory({
      jobId,
      source,
      workspaceRoot: dataDir,
      dataDir,
      hooks: {
        signal: AbortSignal.timeout(5000),
        onText() {},
        onActivity() {},
        onCheckpoint() {},
        approve: async () => true,
      },
      onSideEffect() {},
      getSecrets: () => [],
    })
  }

  // 1) First scheduled job opens Weibo login wall -> sees immediate takeover hint (no cooldown yet)
  const schedTools1 = makeToolSet('sched-1', 'schedule')
  const open1 = schedTools1.find(x => x.name === 'browser_open')!
  const takeover1 = schedTools1.find(x => x.name === 'browser_request_takeover')!
  const openRes1 = await open1.execute('c1', { url: 'http://127.0.0.1/test' }, AbortSignal.timeout(2000), undefined, {} as never)
  const openText1 = (openRes1.content[0] as { text: string }).text
  assert.match(openText1, /\[登录态失效提示：/)
  assert.doesNotMatch(openText1, /冷却中/)

  // Request takeover and let it time out -> activates cooldown for weibo.com
  const tRes1 = await takeover1.execute('c2', { reason: '请扫码登录微博' }, AbortSignal.timeout(2000), undefined, {} as never)
  const tText1 = (tRes1.content[0] as { text: string }).text
  assert.match(tText1, /等待用户接管登录超时/)
  assert.equal(takeoverNotifyCount, 1)
  assert.equal(interactions.isTakeoverCooldownActive('https://s.weibo.com/top/summary'), true)

  // 2) Second scheduled job hits s.weibo.com -> sees cooldown hint and skips repeat popup immediately
  currentUrl = 'https://s.weibo.com/top/summary'
  currentTitle = '微博热搜'
  currentSnap = 'button "登录/注册"'
  const schedTools2 = makeToolSet('sched-2', 'schedule')
  const snap2 = schedTools2.find(x => x.name === 'browser_snapshot')!
  const takeover2 = schedTools2.find(x => x.name === 'browser_request_takeover')!
  const snapRes2 = await snap2.execute('c3', {}, AbortSignal.timeout(2000), undefined, {} as never)
  assert.match((snapRes2.content[0] as { text: string }).text, /冷却中/)

  const tRes2 = await takeover2.execute('c4', { reason: '请扫码登录微博' }, AbortSignal.timeout(2000), undefined, {} as never)
  assert.match((tRes2.content[0] as { text: string }).text, /暂不重复弹出接管窗口/)
  assert.equal(takeoverNotifyCount, 1, 'cooldown must suppress repeat scheduled takeover notifications')

  // 3) Interactive user job is NOT blocked by scheduled cooldown and clears cooldown once completed
  const userTools = makeToolSet('user-1', 'user')
  const userTakeover = userTools.find(x => x.name === 'browser_request_takeover')!
  const pendingPromise = userTakeover.execute('c5', { reason: '请扫码登录微博' }, AbortSignal.timeout(2000), undefined, {} as never)
  await new Promise(r => setTimeout(r, 10))
  const pendingReq = interactions.getPendingTakeover()
  assert.ok(pendingReq, 'interactive user job must open takeover immediately even during scheduled cooldown')
  assert.equal(takeoverNotifyCount, 2)
  currentUrl = 'https://weibo.com/'
  currentTitle = '微博首页'
  const resolved = await interactions.resolveTakeover(pendingReq.id, { completed: true })
  assert.equal(resolved, true)
  const userRes = await pendingPromise
  assert.match((userRes.content[0] as { text: string }).text, /已完成远程浏览器人工接管/)
  assert.equal(interactions.isTakeoverCooldownActive('https://weibo.com/'), false)
})

test('shell and script cookie-wipe guards flag Network.clearBrowserCookies for approval while allowing benign scripts', t => {
  const root = mkdtempSync(join(tmpdir(), 'dao-cookie-guard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'weibo-ops'), { recursive: true })
  writeFileSync(
    join(root, 'weibo-ops', 'patrol_recover.py'),
    "from ws_cdp import W\nw = W('tab')\nw.send('Network.clearBrowserCookies', {})\n",
  )
  writeFileSync(
    join(root, 'weibo-ops', 'make_chart.py'),
    "from PIL import Image\nprint('ok')\n",
  )

  const inlineRisk = assessShellCommand("python3 -c \"w.send('Network.clearBrowserCookies', {})\"", '/data')
  assert.equal(inlineRisk.risky, true)
  assert.match(inlineRisk.reason || '', /Cookie/)

  const scriptRisk = detectCookieWipeInReferencedScripts(
    'cd /workspace/weibo-ops && python3 patrol_recover.py',
    '/workspace',
    root,
  )
  assert.equal(scriptRisk.risky, true)
  assert.match(scriptRisk.reason || '', /Cookie/)

  const absScriptRisk = detectCookieWipeInReferencedScripts(
    'python3 /workspace/weibo-ops/patrol_recover.py',
    '/workspace',
    root,
  )
  assert.equal(absScriptRisk.risky, true)

  const benignRisk = detectCookieWipeInReferencedScripts(
    'cd /workspace/weibo-ops && python3 make_chart.py',
    '/workspace',
    root,
  )
  assert.equal(benignRisk.risky, false)
})
