import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFunnels } from '../lib/usage-funnels.js'

const recipient = 'https://analytics.example.test'
const env = { COREAD_ANALYTICS_ENDPOINT: recipient + '/analytics/events', COREAD_ANALYTICS_KEY: 'fake-test-key' }
function enable(f, info = {}) {
  assert.equal(f.consent(true, { recipient: f.status().recipient, ...info }), true)
}
function setup(options = {}) {
  let saved, now = Date.parse('2026-12-21T15:59:59Z')
  const sent = []
  const config = { env, load: () => structuredClone(saved), save: data => {
    saved = structuredClone(data)
    return true
  }, now: () => now, request: async (url, req) => {
    const body = JSON.parse(req.body)
    assert.equal(url, env.COREAD_ANALYTICS_ENDPOINT)
    assert.equal(req.redirect, 'error')
    assert.equal(req.headers['X-CoRead-Analytics-Key'], env.COREAD_ANALYTICS_KEY)
    sent.push(body)
    return { ok: true, json: async () => ({ message: 'success', e: 0, sc: body.events.length }) }
  }, ...options }
  const restart = () => createFunnels(config)
  return { f: restart(), restart, sent, now: () => now, advance: ms => { now += ms },
    saved: () => saved, names: () => sent.flatMap(b => b.events.map(e => e.event.slice(7))) }
}
const accepted = (t, mode = 'question', id = 1) => {
  const meta = { mode, flow: randomUUID(), surface: 'reader', content: '秘密内容' }
  t.f.accepted(meta, { id, ts: t.now() }, '私人书名')
  return meta
}
const reply = (id, mode = 'question') => ({ id: id + 100, role: 'assistant', status: 'ok', replyTo: id,
  content: '秘密回答', payload: mode === 'question' ? {} : { guidedReading: { sourceText: '原文' } } })

const dayMs = 86400000
const props = (t, name) => t.sent.flatMap(b => b.events.filter(e => e.event === 'coread_' + name).map(e => JSON.parse(e.params)))
const steps = t => t.names().filter(n => n.startsWith('newcomer_')).map(n => n.slice(9))

test('新安装从同意时起计一次，失败重试、重启、重复查看均不重复累计', async () => {
  const t = setup()
  enable(t.f, { installedToday: true, version: '1.2.3' })
  t.f = t.restart()
  enable(t.f, { installedToday: true })
  const meta = accepted(t, 'onward')
  t.f.event({ name: 'submitted', ...meta })
  t.f.finish({ ...reply(1), status: 'failed' })
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted'])
  assert.equal(props(t, 'newcomer_start')[0].entry_day, 0)
  assert.equal(props(t, 'newcomer_start')[0].app_version, '1.2.3')
  t.advance(2000)
  t.f.signal('retry', 101)
  t.f.finish({ ...reply(1, 'onward'), id: 102 })
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted','generated'])
  t.f = t.restart()
  for (let i = 0; i < 2; i++) t.f.event({ name: 'view', result: 102, kind: 'reading', active: true })
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted','generated','value'])
  assert.equal(props(t, 'newcomer_value')[0].entry_day, 1)
  assert.equal(props(t, 'newcomer_value')[0].newcomer_week, true)
  assert.equal(props(t, 'result_visible')[0].feature_use, 'first')
  assert.equal(props(t, 'next_day_active').length, 0)
})

test('老用户首次使用每个书内功能单列，跨重启的再次提交算复用', async () => {
  const t = setup()
  enable(t.f)
  t.f.event({ name: 'entry_visible', cohort: 'new' })
  for (const [i, mode] of ['question','question','selection','chapter','onward'].entries()) {
    const meta = { mode, flow: randomUUID() }
    t.f.event({ ...meta, name: 'submitted' })
    t.f.accepted(meta, { id: i + 1, ts: t.now() }, '测试')
    await t.f.flush()
    t.f = t.restart()
  }
  assert.deepEqual(steps(t), [])
  assert.deepEqual(props(t, 'accepted').map(p => p.feature_use), ['first','repeat','first','first','first'])
  assert.ok(props(t, 'submitted').every(p => p.cohort === 'existing' && !p.newcomer_week))
})

test('旧收藏和其他平台的后台任务不推进新人体验，也不提前开始回访计时', async () => {
  const t = setup()
  enable(t.f, { installedToday: true })
  function auto(id, surface) {
    t.f.accepted({ mode: 'favorite', surface, flow: randomUUID() }, { id, ts: t.now() }, '测试')
    t.f.finish(reply(id, 'favorite'))
    t.f.event({ name: 'view', result: id + 100, kind: 'reading' })
  }
  auto(1, 'douyin')
  await t.f.flush()
  assert.deepEqual(steps(t), ['start'])
  t.advance(2000)
  for (const outcome of ['bind_failed','bind_ok']) {
    const bind = { surface: 'douyin', mode: 'favorite', flow: randomUUID() }
    t.f.event({ ...bind, name: 'bind_submit' })
    t.f.event({ ...bind, name: outcome })
  }
  auto(2, 'bilibili')
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted'])
  assert.deepEqual(props(t, 'bind_submit').map(p => p.feature_use), ['first','repeat'])
  assert.equal(props(t, 'week_return').length, 0)
  auto(3, 'douyin')
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted','generated','value'])
  assert.ok(props(t, 'generated').every(p => !p.feature_use))
  t.advance(dayMs)
  accepted(t, 'question', 4)
  await t.f.flush()
  assert.equal(props(t, 'next_day_active').length, 1)
})

test('超过七个整天才看到结果不补为新人成功，后续使用仍能统计', async () => {
  const t = setup()
  enable(t.f, { installedToday: true })
  await t.f.flush()
  t.advance(7 * dayMs - 10)
  accepted(t)
  t.f.finish(reply(1))
  t.advance(11)
  t.f.event({ name: 'view', result: 101, kind: 'answer' })
  await t.f.flush()
  assert.deepEqual(steps(t), ['start','action','accepted','generated'])
  assert.equal(props(t, 'result_visible')[0].newcomer_week, false)
})

test('第七个自然日晚些时候主动重看算回访，自动显示和第八天不算', async () => {
  for (const elapsed of [7, 8]) {
    const t = setup()
    t.advance(2000)
    enable(t.f, { installedToday: true })
    accepted(t)
    t.f.finish(reply(1))
    const view = { name: 'view', result: 101, kind: 'answer' }
    t.f.event(view)
    await t.f.flush()
    t.advance(elapsed * dayMs + 3600000)
    t.f.event(view)
    await t.f.flush()
    assert.equal(props(t, 'week_return').length, 0)
    t.f.event({ ...view, active: true })
    await t.f.flush()
    assert.equal(props(t, 'result_visible').length, 1)
    assert.equal(props(t, 'day_seven_active').length, Number(elapsed === 7))
  }
})

test('次日、七天内任一天和第七天按北京时间独立统计，跨重启去重', async () => {
  for (const delay of [1, 3, 7, 8]) {
    const t = setup()
    enable(t.f, { installedToday: true })
    accepted(t)
    t.f.finish(reply(1))
    t.f.event({ name: 'view', result: 101, kind: 'answer' })
    await t.f.flush()
    t.advance((delay - 1) * dayMs + 2000)
    for (const id of [2, 3]) {
      accepted(t, 'selection', id)
      await t.f.flush()
      t.f = t.restart()
    }
    assert.equal(props(t, 'week_return').length, Number(delay <= 7))
    assert.equal(props(t, 'next_day_active').length, Number(delay === 1))
    assert.equal(props(t, 'day_seven_active').length, Number(delay === 7))
  }
})

test('自建服务配置不完整或只剩旧第三方配置时，不保存也不发送', async () => {
  for (const config of [{}, { COREAD_ANALYTICS_ENDPOINT: env.COREAD_ANALYTICS_ENDPOINT },
    { COREAD_ANALYTICS_KEY: 'k' }, { ...env, COREAD_ANALYTICS_ENDPOINT: 'bad-url' },
    { COREAD_DATAFINDER_APP_ID: '123456', COREAD_DATAFINDER_APP_KEY: 'old-test-key' }]) {
    const t = setup({ env: config })
    assert.equal(t.f.status().ready, false)
    assert.equal(t.f.consent(true, { recipient: t.f.status().recipient }), false)
    t.f.event({ name: 'entry_visible' })
    await t.f.flush()
    assert.equal(t.saved(), undefined)
    assert.deepEqual(t.sent, [])
  }
})

test('未确认网站的旧页面和过期的授权框都不能开启统计，但始终可以关闭', () => {
  const t = setup()
  assert.equal(t.f.consent(true), false)
  assert.equal(t.f.consent(true, { recipient: 'https://other.example.test' }), false)
  assert.equal(t.saved(), undefined)
  enable(t.f)
  assert.equal(t.f.consent(false), true)
  assert.equal(t.restart().status().enabled, false)
})

test('发行包内置统计配置时无需 env 也默认开启，环境变量优先', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coread-analytics-defaults-'))
  const defaultsFile = join(dir, 'analytics-defaults.json')
  writeFileSync(defaultsFile, JSON.stringify({
    COREAD_ANALYTICS_ENDPOINT: recipient + '/analytics/events', COREAD_ANALYTICS_KEY: 'bundled-key',
  }))
  try {
    const bundled = setup({ env: {}, defaultsFile })
    assert.equal(bundled.f.status().ready, true)
    assert.equal(bundled.f.status().recipient, recipient)
    assert.equal(bundled.f.status().enabled, true)
    const overridden = setup({ env: { ...env, COREAD_ANALYTICS_ENDPOINT: 'https://other.example.test/events' }, defaultsFile })
    assert.equal(overridden.f.status().recipient, 'https://other.example.test')
    const incomplete = setup({ env: { ...env, COREAD_ANALYTICS_KEY: '' }, defaultsFile })
    assert.equal(incomplete.f.status().ready, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('旧授权或收件地址已变更时，不转发待发记录，重新授权使用新编号', async () => {
  const t = setup()
  enable(t.f)
  accepted(t)
  t.f.persist()
  const current = t.saved()
  assert.equal(current.queue.length, 2)
  assert.equal(t.restart().status().pending, 2)
  const legacy = structuredClone(current)
  delete legacy.recipient
  for (const old of [legacy, { ...current, target: recipient + '/old' },
    { ...current, recipient: 'https://other.example.test' }]) {
    const next = setup({ load: () => structuredClone(old) })
    assert.equal(next.f.status().enabled, false)
    assert.equal(next.f.epoch(), undefined)
    await next.f.flush()
    enable(next.f)
    assert.notEqual(next.saved().uid, current.uid)
    assert.deepEqual(next.saved().jobs, [])
    await next.f.flush()
    assert.deepEqual(next.sent, [])
  }
})

test('未保存过选择时默认开启，第一次动作落盘并发送，重启保持同一编号', async () => {
  const t = setup()
  assert.equal(t.f.status().enabled, true)
  assert.equal(t.saved(), undefined)
  t.f.event({ name: 'entry_visible', installedToday: true, version: '1.2.3' })
  accepted(t)
  await t.f.flush()
  assert.equal(t.saved().enabled, true)
  assert.equal(t.saved().cohort, 'new')
  assert.equal(t.names().includes('newcomer_start'), true)
  assert.equal(t.names().includes('entry_visible'), true)
  const uid = t.saved().uid
  const restarted = t.restart()
  assert.equal(restarted.status().enabled, true)
  restarted.event({ name: 'entry_visible' })
  await restarted.flush()
  assert.equal(t.saved().uid, uid)
})

test('明确关闭后不保存行为也不发送，重新开启才生成新编号', async () => {
  const t = setup()
  assert.equal(t.f.consent(false), true)
  t.f = t.restart()
  accepted(t)
  t.f.event({ name: 'entry_visible' })
  await t.f.flush()
  assert.deepEqual(t.sent, [])
  assert.deepEqual(t.saved(), { enabled: false })
  assert.equal(t.restart().status().enabled, false)
  const next = t.restart()
  enable(next)
  assert.equal(next.status().enabled, true)
  assert.notEqual(t.saved().uid, undefined)
})

test('默认开启不认识非安装当天的首次连接，也不沿用损坏或旧授权的记录', async () => {
  const t = setup()
  t.f.event({ name: 'entry_visible', version: '1.2.3' })
  await t.f.flush()
  assert.equal(t.saved().cohort, 'existing')
  assert.equal(t.names().includes('newcomer_start'), false)
  for (const old of ['{', { enabled: false }, { enabled: true }]) {
    const broken = setup({ load: () => old })
    broken.f.event({ name: 'entry_visible' })
    await broken.f.flush()
    assert.equal(broken.f.status().enabled, false)
    assert.equal(broken.saved(), undefined)
    assert.deepEqual(broken.sent, [])
  }
})

test('三条书内路径、整章和收藏只在相应正文显示时算首次查看，重复回放不重复计数', async () => {
  for (const mode of ['question', 'selection', 'onward', 'chapter', 'favorite']) {
    const t = setup()
    enable(t.f)
    t.f.event({ name: 'entry_visible' })
    const { flow } = accepted(t, mode)
    const kind = mode === 'question' ? 'answer' : 'reading'
    t.f.finish(reply(2, mode))
    t.f.finish(reply(1, mode))
    t.f.finish(reply(1, mode))
    t.f.event({ name: 'view', kind: kind === 'answer' ? 'reading' : 'answer', result: 101 })
    await t.f.flush()
    const start = mode === 'favorite' ? ['entry_visible'] : ['entry_visible', 'submitted']
    assert.deepEqual(t.names(), [...start, 'accepted', 'generated'])
    const f = t.restart()
    for (let i = 0; i < 2; i++) f.event({ name: 'view', kind, result: 101 })
    await f.flush()
    assert.deepEqual(t.names(), [...start, 'accepted', 'generated', 'result_visible', 'first_value'])
    for (const batch of t.sent) for (const event of batch.events) {
      if (event.event === 'coread_entry_visible') continue
      const props = JSON.parse(event.params)
      assert.equal(props.flow_id, flow)
      assert.equal(props.mode, mode)
    }
    assert.doesNotMatch(JSON.stringify([t.saved(), t.sent]), /私人书名|秘密|原文|fake-test-key/)
  }
})

test('预设字段以外的文本、错误原文和无效标识不离开本机', async () => {
  const t = setup()
  enable(t.f)
  t.f.event({ name: '秘密' })
  t.f.event({ name: 'submitted', flow: '秘密', surface: '秘密', mode: '秘密', version: '秘密',
    attempt: '秘密', url: 'https://example.com', secret: '秘密', trigger: '秘密', error: '秘密' })
  await t.f.flush()
  assert.deepEqual(t.names(), ['submitted'])
  assert.doesNotMatch(JSON.stringify(t.sent), /秘密|example.com/)
})

test('等待、失败、重试、停止不会错误计为成功，首字只记一次', async () => {
  const t = setup()
  enable(t.f)
  accepted(t)
  t.f.signal('first_text', t.now())
  t.f.signal('first_text', t.now())
  t.f.finish({ ...reply(1), status: 'failed' })
  t.f.signal('retry', 101)
  t.f.finish({ ...reply(1), id: 103 })
  t.advance(100)
  accepted(t, 'selection', 2)
  t.f.signal('stopped', t.now())
  t.f.finish(reply(2, 'selection'))
  await t.f.flush()
  assert.deepEqual(t.names(), ['submitted', 'accepted', 'first_text', 'failed', 'retry', 'generated', 'submitted', 'accepted', 'stopped'])
  assert.equal(JSON.parse(t.sent[0].events[5].params).attempt, 2)
})

test('北京时间次日只在主动操作后算回访，自动生成不算', async () => {
  const t = setup()
  enable(t.f)
  accepted(t)
  t.f.finish(reply(1))
  t.f.event({ name: 'view', result: 101, kind: 'answer' })
  t.advance(2000)
  accepted(t, 'favorite', 2)
  t.f.finish(reply(2, 'favorite'))
  await t.f.flush()
  assert.equal(t.names().includes('next_day_active'), false)
  t.f.event({ name: 'submitted', mode: 'question' })
  t.f.event({ name: 'submitted', mode: 'selection' })
  await t.f.flush()
  assert.equal(t.names().filter(n => n === 'next_day_active').length, 1)
})

test('统计服务未接收时保留队列并延迟重试，发送期间撤回不会恢复数据', async () => {
  let calls = 0
  const t = setup({ request: async () => {
    calls++
    return { ok: true, json: async () => ({ message: 'error', e: 1 }) }
  } })
  enable(t.f)
  accepted(t)
  await t.f.flush()
  await t.f.flush()
  assert.equal(calls, 1)
  assert.equal(t.f.status().pending, 2)
  t.advance(10001)
  await t.f.flush()
  assert.equal(calls, 2)
  let signal
  const u = setup({ request: (_, req) => new Promise((_, reject) => {
    signal = req.signal
    signal.addEventListener('abort', () => reject(Error()))
  }) })
  enable(u.f)
  accepted(u)
  const run = u.f.flush()
  u.f.consent(false)
  await run
  assert.equal(signal.aborted, true)
  assert.deepEqual(u.saved(), { enabled: false })
})

test('只用自建统计地址和上传密钥，页面仅看到接收网站', async () => {
  const calls = []
  const t = setup({ env: { COREAD_ANALYTICS_ENDPOINT: 'https://analytics.example.test/events?test=private', COREAD_ANALYTICS_KEY: 'local-key',
    COREAD_DATAFINDER_APP_ID: '123456', COREAD_DATAFINDER_APP_KEY: 'old-test-key' },
    request: async (url, req) => {
      calls.push({ url, headers: req.headers, body: JSON.parse(req.body) })
      return { ok: true, json: async () => ({ message: 'success', e: 0, sc: calls.at(-1).body.events.length }) }
    } })
  assert.equal(t.f.status().recipient, recipient)
  assert.doesNotMatch(JSON.stringify(t.f.status()), /private|local-key|old-test-key/)
  enable(t.f, { installedToday: true })
  accepted(t)
  await t.f.flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, recipient + '/events?test=private')
  assert.equal(calls[0].headers['X-CoRead-Analytics-Key'], 'local-key')
  assert.equal(calls[0].headers['X-MCS-AppKey'], undefined)
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['events', 'user'])
  assert.equal(typeof calls[0].body.events[0].params, 'string')
  assert.equal(t.f.status().pending, 0)
})
