import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import {
  buildDailyTimelineIndex,
  computeTimelineAnnotations,
  normalizeScheduleFamily,
  type TimelineIndexSourceItem,
} from '../packages/shared/timeline-episodes.ts'

test('computeTimelineAnnotations converges consecutive timestamps and emits day dividers in user timezone', () => {
  // 2026-12-27 22:05 CST, 22:08 CST (3m gap -> hide), 22:18 CST (10m gap -> show),
  // 2026-12-28 11:49 CST (new day -> divider + show), 11:51 CST (2m gap -> hide),
  // 2026-12-28 11:54 CST schedule (cross-source 3m gap -> show)
  const now = Date.parse('2026-12-28T13:00:00+08:00')
  const jobs = [
    { id: 'j1', source: 'user' as const, createdAt: Date.parse('2026-12-27T22:05:00+08:00') },
    { id: 'j2', source: 'user' as const, createdAt: Date.parse('2026-12-27T22:08:00+08:00') },
    { id: 'j3', source: 'user' as const, createdAt: Date.parse('2026-12-27T22:18:00+08:00') },
    { id: 'j4', source: 'user' as const, createdAt: Date.parse('2026-12-28T11:49:00+08:00') },
    { id: 'j5', source: 'user' as const, createdAt: Date.parse('2026-12-28T11:51:00+08:00') },
    { id: 'j6', source: 'schedule' as const, createdAt: Date.parse('2026-12-28T11:54:00+08:00') },
  ]

  const map = computeTimelineAnnotations(jobs, 'Asia/Shanghai', now)
  assert.equal(map.get('j1')?.showDayDivider, true)
  assert.equal(map.get('j1')?.dayLabel, '昨天')
  assert.equal(map.get('j1')?.showTime, true)
  assert.equal(map.get('j1')?.timeLabel, '22:05')

  assert.equal(map.get('j2')?.showDayDivider, false)
  assert.equal(map.get('j2')?.showTime, false)

  assert.equal(map.get('j3')?.showTime, true)
  assert.equal(map.get('j3')?.timeLabel, '22:18')

  assert.equal(map.get('j4')?.showDayDivider, true)
  assert.equal(map.get('j4')?.dayLabel, '今天')
  assert.equal(map.get('j4')?.showTime, true)
  assert.equal(map.get('j4')?.timeLabel, '11:49')

  assert.equal(map.get('j5')?.showTime, false)
  assert.equal(map.get('j6')?.showTime, true)
  assert.equal(map.get('j6')?.timeLabel, '11:54')
})

test('normalizeScheduleFamily collapses timestamped and parenthetical schedule variants cleanly', () => {
  assert.equal(normalizeScheduleFamily('内容运营·随机档 11:57'), '内容运营·随机档')
  assert.equal(normalizeScheduleFamily('内容运营·随机档 00:57'), '内容运营·随机档')
  assert.equal(normalizeScheduleFamily('内容运营·每日随机排期（00:01 生成当天随机发布时间）'), '内容运营·每日随机排期')
  assert.equal(normalizeScheduleFamily('社媒互动·巡场找帖'), '社媒互动·巡场找帖')
  assert.equal(normalizeScheduleFamily(''), '定时任务')
})

test('buildDailyTimelineIndex separates user episodes from schedules, merges continuations, extracts clean titles, and folds schedule families', () => {
  const now = Date.parse('2026-12-28T14:00:00+08:00')
  const items: TimelineIndexSourceItem[] = [
    // Day 1 (12/27): User episode A (2 turns within 12 min)
    {
      seq: 1, id: 'u1', source: 'user', scheduleId: null, scheduleName: null, status: 'completed',
      prompt: '我们只是一味的发动态，是不是也可以增加和行业大V的互动？',
      outputPreview: '方案已写好，核心是少量精准真诚。',
      createdAt: Date.parse('2026-12-27T22:05:00+08:00'), updatedAt: Date.parse('2026-12-27T22:06:00+08:00'),
      attachmentCount: 0,
    },
    {
      seq: 2, id: 'u2', source: 'user', scheduleId: null, scheduleName: null, status: 'completed',
      prompt: '评论或者转发大V是为了增加曝光',
      outputPreview: '已调整巡场互动策略。',
      createdAt: Date.parse('2026-12-27T22:18:00+08:00'), updatedAt: Date.parse('2026-12-27T22:19:00+08:00'),
      attachmentCount: 0,
    },
    // Day 2 (12/28): 3 scheduled runs of same family + 1 user episode with bare URL + 1 continuation 38m later + 1 unrelated topic 40m later
    {
      seq: 3, id: 's1', source: 'schedule', scheduleId: 'sc1', scheduleName: '内容运营·随机档 08:57', status: 'completed',
      prompt: '', outputPreview: '早间档已发布。',
      createdAt: Date.parse('2026-12-28T08:57:00+08:00'), updatedAt: Date.parse('2026-12-28T08:59:00+08:00'),
      attachmentCount: 0,
    },
    {
      seq: 4, id: 's2', source: 'schedule', scheduleId: 'sc2', scheduleName: '内容运营·随机档 10:15', status: 'failed',
      prompt: '', outputPreview: '',
      createdAt: Date.parse('2026-12-28T10:15:00+08:00'), updatedAt: Date.parse('2026-12-28T10:16:00+08:00'),
      attachmentCount: 0,
    },
    {
      seq: 5, id: 'u3', source: 'user', scheduleId: null, scheduleName: null, status: 'completed',
      prompt: 'https://x.com/example/status/123456',
      outputPreview: '看完了，这个 GitHub 开源参考图库有 14022 张姿势白模，但出图需要外部图像模型。',
      createdAt: Date.parse('2026-12-28T11:49:00+08:00'), updatedAt: Date.parse('2026-12-28T11:50:00+08:00'),
      attachmentCount: 0,
    },
    // Interleaved schedule 38s later must NOT merge into user episode or split it!
    {
      seq: 6, id: 's3', source: 'schedule', scheduleId: 'sc3', scheduleName: '内容运营·随机档 11:50', status: 'completed',
      prompt: '', outputPreview: '午间档已发布。',
      createdAt: Date.parse('2026-12-28T11:50:10+08:00'), updatedAt: Date.parse('2026-12-28T11:52:00+08:00'),
      attachmentCount: 0,
    },
    // Follow-up 38 min later starting with anaphoric cue "这个库..." -> stays in SAME episode!
    {
      seq: 7, id: 'u4', source: 'user', scheduleId: null, scheduleName: null, status: 'completed',
      prompt: '这个库需要配合出图模型才能用对吧',
      outputPreview: '是的，出图依赖外部图像模型。',
      createdAt: Date.parse('2026-12-28T12:27:00+08:00'), updatedAt: Date.parse('2026-12-28T12:28:00+08:00'),
      attachmentCount: 0,
    },
    // Unrelated topic 42 min later -> splits into a NEW episode!
    {
      seq: 8, id: 'u5', source: 'user', scheduleId: null, scheduleName: null, status: 'completed',
      prompt: '帮我查一下北京明天去上海的高铁票余票',
      outputPreview: '明天上午 G105 等车次有余票。',
      createdAt: Date.parse('2026-12-28T13:09:00+08:00'), updatedAt: Date.parse('2026-12-28T13:10:00+08:00'),
      attachmentCount: 0,
    },
  ]

  const index = buildDailyTimelineIndex(items, { timeZone: 'Asia/Shanghai', now })
  assert.equal(index.days.length, 2)
  assert.equal(index.days[0]!.dayLabel, '今天')
  assert.equal(index.days[1]!.dayLabel, '昨天')

  const today = index.days[0]!
  assert.equal(today.episodeCount, 2)
  assert.equal(today.scheduleRunCount, 3)

  const todayEpisodes = today.entries.filter(e => e.kind === 'episode')
  assert.equal(todayEpisodes.length, 2)
  // Newest episode first: 高铁票
  assert.match(todayEpisodes[0]!.title, /高铁票/)
  assert.equal(todayEpisodes[0]!.turnCount, 1)

  // Bare URL episode (u3 + u4 merged across interleaved s3 and 38m anaphoric cue)
  const urlEp = todayEpisodes[1]!
  assert.equal(urlEp.turnCount, 2)
  assert.equal(urlEp.firstJobId, 'u3')
  assert.equal(urlEp.lastJobId, 'u4')
  assert.doesNotMatch(urlEp.title, /^https?:\/\//, 'bare URL should extract human-readable title')
  assert.match(urlEp.title, /这个库需要配合出图模型/)

  // Folded schedule family on today
  const schedGroups = today.entries.filter(e => e.kind === 'schedule_group')
  assert.equal(schedGroups.length, 1)
  assert.equal(schedGroups[0]!.familyName, '内容运营·随机档')
  assert.equal(schedGroups[0]!.runCount, 3)
  assert.equal(schedGroups[0]!.failedCount, 1)
  assert.equal(schedGroups[0]!.lastJobId, 's3')
  assert.equal(schedGroups[0]!.runs.length, 3)

  // Search filtering matches across prompts & outputs
  const filtered = buildDailyTimelineIndex(items, { timeZone: 'Asia/Shanghai', now, query: '高铁' })
  assert.equal(filtered.days.length, 1)
  assert.equal(filtered.days[0]!.entries.length, 1)
  assert.equal(filtered.days[0]!.entries[0]!.kind, 'episode')
})

test('HTTP API: GET /api/timeline/index and GET /api/jobs?untilSeq / around support cross-page jump cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-dir-api-'))
  const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'sk-test-key' }), {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(input, hooks) {
        hooks.onText(`回复：${input.prompt.slice(0, 20)}`)
      },
    },
  })
  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }

    // Seed 12 historical jobs directly in DB across 2 days (with one internal schedule prompt)
    const baseTs = Date.now() - 2 * 86_400_000
    const insert = app.dao.db.prepare(`
      INSERT INTO jobs (id, prompt, source, schedule_id, schedule_name, status, output, thinking, executor, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'completed', ?, 'huge-internal-thinking', 'mock', ?, ?)
    `)
    for (let i = 1; i <= 12; i++) {
      const isSched = i % 4 === 0
      const ts = baseTs + (i <= 6 ? i * 60_000 : 86_400_000 + i * 60_000)
      insert.run(
        `job-${i}`,
        isSched ? 'SECRET_INTERNAL_SCHEDULE_PROMPT' : `第 ${i} 条用户提问内容`,
        isSched ? 'schedule' : 'user',
        isSched ? 'sched-1' : null,
        isSched ? `日报巡检 0${i}:00` : null,
        `第 ${i} 条最终输出`,
        ts,
        ts + 1000,
      )
    }

    const idxRes = await app.inject({ method: 'GET', url: '/api/timeline/index?days=30', headers: authHdr })
    assert.equal(idxRes.statusCode, 200)
    const idx = idxRes.json()
    assert.equal(idx.days.length, 2)
    assert.doesNotMatch(JSON.stringify(idx), /SECRET_INTERNAL_SCHEDULE_PROMPT/)

    // Latest page limit=4 gives seq 9..12; untilSeq=3 bridges seamlessly from before=9 down to seq=3
    const latest = (await app.inject({ method: 'GET', url: '/api/jobs?limit=4&includeThinking=0', headers: authHdr })).json()
    assert.deepEqual(latest.jobs.map((j: { seq: number }) => j.seq), [9, 10, 11, 12])

    const bridge = (await app.inject({ method: 'GET', url: '/api/jobs?before=9&untilSeq=3&includeThinking=0', headers: authHdr })).json()
    assert.deepEqual(bridge.jobs.map((j: { seq: number }) => j.seq), [3, 4, 5, 6, 7, 8])
    assert.equal(bridge.hasMore, true)
    assert.equal(bridge.nextBefore, 3)

    // Deep jump around=4 returns a centered historical window containing seq 4
    const around = (await app.inject({ method: 'GET', url: '/api/jobs?around=4&limit=10&includeThinking=0', headers: authHdr })).json()
    assert.ok(around.jobs.some((j: { seq: number }) => j.seq === 4))
    assert.equal(around.jobs[0].thinking, '')
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})
