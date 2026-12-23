import test from 'node:test'
import assert from 'node:assert/strict'
import { summarize } from './summary.mjs'

const now = Date.parse('2026-12-23T02:00:00Z')
const day = 86400000
const row = (name, { user = 'user-alpha', flow = 'flow-alpha', mode = 'question',
  at = now, ...props } = {}) => ({
  event: 'coread_' + name, user_unique_id: user, local_time_ms: at,
  params: { mode, flow_id: flow, surface: 'reader', app_version: '2.0.20', ...props },
})
const journey = (names, options) => names.map(name => row(name, options))
const book = result => result.productFunnels.find(f => f.mode === 'question')
const counts = steps => steps.map(step => step.users)
const onboard = ['newcomer_start', 'newcomer_action', 'newcomer_accepted', 'newcomer_generated', 'newcomer_value']

test('无记录时比例无定义，仍能浏览新人和五个功能', () => {
  const d = summarize([], now)
  assert.equal(d.productFunnels.length, 5)
  assert.equal(d.newcomerFunnel.length, 5)
  assert.equal(d.trend.length, 14)
  assert.equal(d.trend.at(-1).date, '2026-12-23')
  for (const step of [...d.newcomerFunnel, ...d.productFunnels.flatMap(f => f.steps)]) {
    assert.equal(step.overallConversion, null)
    assert.equal(step.conversionFromPrevious, null)
  }
  assert.equal(d.quality.generationRate, null)
})

test('按同一人、同一功能、同一次发起配对，乱序上传和重复提交不放大人数或次数', () => {
  const d = summarize([
    ...journey(['submitted', 'submitted', 'accepted', 'failed'], { feature_use: 'first' }),
    ...journey(['submitted', 'accepted', 'generated', 'result_visible', 'followup'], { flow: 'second', feature_use: 'repeat' }),
    row('submitted', { user: 'user-beta' }),
    row('generated', { user: 'user-beta', flow: 'unrelated' }),
    row('result_visible', { user: 'other', flow: 'second' }),
    row('generated', { mode: 'chapter' }),
    row('result_visible', { flow: 'second', mode: 'selection' }),
    row('newcomer_action', { feature_use: 'first' }),
  ].reverse(), now)
  const f = book(d)
  assert.deepEqual(counts(f.steps), [2, 1, 1])
  assert.equal(f.steps[2].overallConversion, 50)
  assert.equal(f.steps[1].dropOff, 1)
  assert.equal(f.followupUsers, 1)
  assert.deepEqual(f.usage, { users: 2, count: 3, first: 1, repeat: 1, repeatUsers: 1 })
  assert.equal(d.featureUse.count, 3)
  assert.equal(d.featureUse.first, 1)
  assert.equal(d.featureUse.repeat, 1)
  assert.equal(d.featureUse.repeatUsers, 1)
  assert.equal(d.surfaces[0].count, 3)
  assert.equal(d.versions[0].count, 3)
  assert.equal(f.progress.failed, 1)
  assert.doesNotMatch(JSON.stringify(d), /user-alpha|flow-alpha|user-beta|unrelated/)
})

test('生成早于提交、显示早于生成、缺少请求编号都不拼接，追问是独立信息', () => {
  const d = summarize([
    row('submitted'), row('generated', { at: now - 1 }),
    row('submitted', { user: 'b' }), row('generated', { user: 'b' }),
    row('result_visible', { user: 'b', at: now - 2 }),
    row('followup', { user: 'b' }),
    ...journey(['submitted','generated','result_visible'], { user: 'c', flow: '' }),
  ], now)
  assert.deepEqual(counts(book(d).steps), [3, 1, 0])
  assert.equal(book(d).steps.length, 3)
  assert.equal(book(d).followupUsers, 0)
})

test('自动代读按每条收藏跟踪，和绑定分开，重试成功只计一次，未满七天单列', () => {
  const d = summarize([
    ...journey(['settings_open', 'bind_submit', 'bind_ok'], { mode: 'favorite', feature_use: 'first' }),
    ...journey(['discovered','eligible','accepted','failed','retry','generated','result_visible'], { mode: 'favorite', flow: 'auto-1' }),
    ...journey(['discovered','generated'], { mode: 'favorite', flow: 'auto-2', at: now - 7 * day }),
    ...journey(['discovered','generated'], { mode: 'favorite', flow: 'auto-3' }),
    row('discovered', { mode: 'favorite', flow: 'auto-4', user: 'b' }),
    ...journey(['submitted', 'accepted', 'failed', 'retry', 'generated'], { mode: 'chapter' }),
  ], now)
  const f = d.productFunnels.find(f => f.mode === 'favorite')
  assert.deepEqual(f.binding, { opens: 1, submitted: 1, bound: 1 })
  assert.deepEqual(counts(f.steps), [2, 1, 1])
  assert.deepEqual(f.progress, { saved: 1, started: 4, generated: 3, shown: 1, failed: 0,
    stopped: 0, pending: 1, notShown: 2, notShownAfterWeek: 1 })
  assert.equal(d.featureUse.count, 2)
  assert.equal(d.quality.generated, 1)
  assert.equal(d.quality.failed, 0)
  assert.equal(d.quality.generationRate, 100)
})

test('趋势以北京时间换日，七天内同一人只算一次，后台自动生成不算主动发起', () => {
  const d = summarize([
    row('submitted', { at: now - 6 * day }),
    row('submitted', { flow: 'next', at: Date.parse('2026-12-22T15:59:59Z') }),
    row('submitted', { flow: 'today', at: Date.parse('2026-12-22T16:00:00Z') }),
    row('submitted', { user: 'outside', at: now - 7 * day }),
    row('accepted', { mode: 'favorite', user: 'auto' }),
    row('connected', { user: 'background' }),
  ], now)
  assert.equal(d.trend.at(-2).activeUsers, 1)
  assert.equal(d.trend.at(-1).activeUsers, 1)
  assert.equal(d.weekUsers, 1)
  assert.equal(d.featureUse.users, 2)
})

test('新人按完整步骤和七个整天统计，回访只用已看过结果且观察日已结束的人', () => {
  const first = now - 8 * day
  const d = summarize([
    ...journey(onboard, { at: first }),
    ...journey(['next_day_active','week_return'], { at: first + day }),
    ...journey(onboard, { user: 'new', at: now - day }),
    ...journey(['next_day_active','week_return'], { user: 'new' }),
    ...journey(['newcomer_start','newcomer_generated','newcomer_value'], { user: 'missing', at: first }),
    ...journey(onboard.slice(0, -1), { user: 'late', at: first }),
    row('newcomer_value', { user: 'late' }),
    row('week_return', { user: 'existing' }),
  ], now)
  assert.deepEqual(counts(d.newcomerFunnel), [4, 3, 3, 3, 2])
  assert.deepEqual(counts(d.matureNewcomerFunnel), [3, 2, 2, 2, 1])
  assert.deepEqual(d.retention.map(r => [r.eligible, r.users]), [[1, 1], [1, 1], [1, 0]])
})
