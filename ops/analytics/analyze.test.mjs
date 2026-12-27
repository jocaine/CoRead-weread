import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyze, parseOptions } from './analyze.mjs'
import { createReport } from './reports/aggregate.mjs'
import { plan, QueryError } from './reports/options.mjs'
import { day, summarize } from './summary.mjs'

const now = Date.parse('2026-12-23T10:00:00+08:00')
const range = { from: '2026-12-08', to: '2026-12-22' }
const row = (name, { user = 'private-installation', flow = 'private-operation', mode = 'question',
  at = now - 10 * day, version = '2.0.8', ...rest } = {}) => ({
  user_unique_id: user, event: 'coread_' + name, local_time_ms: at, received_at: now - 50,
  params: { mode, flow_id: flow, app_version: version, ...rest },
})
const path = (names, options) => names.map(n => row(n, options))
const onboarding = ['newcomer_start', 'newcomer_action', 'newcomer_accepted', 'newcomer_generated', 'newcomer_value']
const journey = ['submitted', 'generated', 'result_visible']
function read(rows, query = range) {
  const report = createReport(query, now)
  for (const r of rows) report.observeRow(r)
  return report.finish()
}
const feature = (report, mode = 'question') => report.current.features.find(f => f.mode === mode)

test('完整北京时间自然日、含今天、等长上期及闰年日期', () => {
  const empty = read([], { compare: 'previous' })
  assert.deepEqual([empty.current.from, empty.current.to, empty.baseline.from, empty.baseline.to],
    ['2026-12-16','2026-12-22','2026-12-09','2026-12-15'])
  assert.equal(empty.delta, null)
  assert.ok(empty.warnings.some(s => s.includes('没有可分析')))
  assert.equal(empty.current.status, 'no_matching_events')
  assert.equal(empty.current.features.length, 5)
  assert.equal(feature(empty).elapsedFromStart.generated.medianMs, null)
  assert.equal(feature(empty).shownWithin24h.percent, null)
  const today = read([], { days: '1', 'include-today': true, by: 'day' })
  assert.equal(today.current.includesToday, true)
  assert.deepEqual(today.current.groups.map(t => t.day), ['2026-12-23'])
  assert.equal(read([], { from: '2024-02-28', to: '2024-03-01', by: 'day' }).current.groups.length, 3)
})

test('不支持的日期、功能、版本和自由输入不会发往服务器，两端检查一致', () => {
  for (const q of [
    { from: '2026-02-29', to: '2026-03-01' }, { days: '367' }, { days: '0' }, { from: '2026-12-08' },
    { ...range, days: '2' }, { ...range, to: '2026-12-24' }, { ...range, to: '2026-12-07' },
    { mode: 'video' }, { version: 'v1.2' }, { compare: '2.0.7' }, { version: '1.0', compare: '1.0' },
    { catalog: true, version: '2.0.8' }, { file: 'private-file' }, { by: 'user_unique_id' },
  ]) assert.throws(() => plan(q, now), QueryError)
  for (const args of [['--raw'], ['--mode', 'onward', '--mode', 'question'], ['--version', 'anything else'],
    ['--days', '7.0'], ['--to'], ['--file','other'], ['unexpected']]) {
    assert.throws(() => analyze(args, () => assert.fail('不应建立连接')), QueryError)
  }
  assert.match(analyze(['--help'], () => assert.fail('帮助须离线可用')), /完整自然日/)
  assert.equal(parseOptions(['--include-today'])['include-today'], true)
})

test('跨午夜和升级后的结果仍按发起归属，孤立结果不能补成成功，人数不能跨天相加', () => {
  const t = Date.parse('2026-12-12T23:59:59+08:00')
  const first = { at: t, version: '2.0.7', feature_use: 'first', newcomer_week: true }
  const rows = [
    row('submitted', first), row('first_text', { at: t + 300 }),
    row('generated', { at: t + 1500 }), row('result_visible', { at: t + 4000 }),
    row('followup', { at: t + 9000 }),
    ...path(journey, { at: t + 1000, flow: 'new', feature_use: 'repeat' }),
    row('result_visible', { at: t + 1500, flow: 'different' }),
    row('submitted', { at: t, mode: 'onward' }),
    row('generated', { at: t + 5000, user: 'other' }),
  ].reverse()
  const report = read(rows, { from: '2026-12-12', to: '2026-12-12', version: '2.0.7', mode: 'question' })
  assert.equal(report.current.features.length, 1)
  assert.equal(report.current.observations.events, 1)
  assert.deepEqual(feature(report).steps.map(s => s.users), [1, 1, 1])
  assert.equal(feature(report).firstUse.shown, 1)
  assert.equal(feature(report).repeatUse.shown, 0)
  assert.equal(feature(report).newcomerWeek.shown, 1)
  assert.equal(feature(report).followupUsers, 1)
  assert.equal(feature(report).elapsedFromStart.firstText.medianMs, 300)
  assert.equal(feature(report).elapsedFromStart.generated.medianMs, 1500)
  const both = read(rows, { from: '2026-12-12', to: '2026-12-13', mode: 'question', by: 'day' })
  assert.equal(both.current.totals.activeUsers, 1)
  assert.equal(both.current.totals.manualActions, 2)
  assert.deepEqual(both.current.groups.map(g => [g.activeUsers,g.shown]), [[1,1],[1,1]])
  assert.equal(feature(both).elapsedFromStart.generated.medianMs, 750)
  assert.equal(feature(both).elapsedFromStart.generated.p90Ms, 1500)
  assert.equal(feature(both).steps[0].users, 1)
})

test('同时期对比两版时，排除不满 24 小时的任务，百分比变化按百分点展示', () => {
  const rows = [
    ...path(journey, { flow: 'current' }),
    ...path(journey, { flow: 'partial', at: now - day + 1 }),
    ...path(journey, { version: '2.0.7', flow: 'old1' }),
    ...path(['submitted','failed'], { version: '2.0.7', flow: 'old2' }),
  ]
  const r = read(rows, { days: '14', 'include-today': true, mode: 'question', version: '2.0.8', compare: '2.0.7' })
  assert.deepEqual(feature(r).shownWithin24h, { count: 1, eligible: 1, percent: 100 })
  assert.equal(r.baseline.features[0].shownWithin24h.percent, 50)
  assert.equal(r.delta.features[0].shownWithin24hPoints, 50)
  assert.equal(r.delta.features[0].failed, -1)
  assert.equal(r.current.totals.requests, 2)
  const byVersion = read(rows, { ...range, mode: 'question', by: 'version' })
  assert.deepEqual(byVersion.current.groups.map(g => [g.version,g.requests]), [['2.0.7',2],['2.0.8',2]])
  const absent = read(rows, { ...range, version: '2.0.8', compare: '1.0.1' })
  assert.equal(absent.delta, null)
})

test('前后两周由同一批记录计算，短期、长期显示率与耗时各有分母', () => {
  const prior = now - 12 * day
  const current = now - 3 * day
  const rows = [
    row('submitted', { at: prior, flow: 'one' }),
    row('generated', { at: prior + 5000, flow: 'one' }),
    row('result_visible', { at: prior + day + 1, flow: 'one' }),
    row('submitted', { at: current, flow: 'two' }),
    row('generated', { at: current + 3000, flow: 'two' }),
    row('result_visible', { at: current + day, flow: 'two' }),
    ...path(['submitted', 'submit_failed'], { at: current, user: 'second', flow: 'three' }),
  ]
  const r = read(rows, { days: '7', mode: 'question', compare: 'previous' })
  assert.deepEqual(feature(r).shownWithin24h, { count: 1, eligible: 2, percent: 50 })
  assert.deepEqual(r.baseline.features[0].shownWithin24h, { count: 0, eligible: 1, percent: 0 })
  assert.deepEqual(r.baseline.features[0].shownWithin7dOfGeneration, { count: 1, eligible: 1, percent: 100 })
  assert.equal(feature(r).shownWithin7dOfGeneration.percent, null)
  assert.equal(feature(r).progress.failuresByStage.submission, 1)
  assert.equal(r.delta.activeUsers, 1)
  assert.equal(r.delta.features[0].shownWithin24hPoints, 50)
  assert.equal(r.delta.features[0].medianGenerationMs, -2000)
})

test('新人按首次计入统计当天及当时版本选人，跟进其他版本的首周结果和回访，不混入未满七天的新人', () => {
  const rows = [
    row('newcomer_start', { version: '2.0.7', mode: undefined }),
    ...path(onboarding.slice(1), { at: now - 9 * day, mode: 'onward' }),
    ...path(['next_day_active','week_return'], { at: now - 8 * day }),
    ...path(onboarding, { user: 'recent', at: now - day }),
  ]
  const r = read(rows, { from: '2026-12-13', to: '2026-12-13', version: '2.0.7', mode: 'newcomer' })
  assert.equal(r.current.features, undefined)
  assert.deepEqual(r.current.newcomers.full7d.map(s => s.users), [1,1,1,1,1])
  assert.deepEqual(r.current.newcomers.retention.map(s => s.percent), [100,100,0])
  const all = read(rows, { ...range, mode: 'newcomer', by: 'version' })
  assert.equal(all.current.newcomers.waitingFor7d, 1)
  assert.deepEqual(all.current.groups.map(g => [g.version,g.started,g.newcomerShown7d.percent]),
    [['2.0.7',1,100],['2.0.8',1,null]])
  assert.equal(all.current.groups[0].retention.week_return.eligible, 1)
  assert.equal(all.current.groups[1].retention.next_day_active.percent, null)
})

test('自动代读按收藏发现计次，绑定成功、等待、准备失败各自计算', () => {
  const auto = (names, flow) => path(names, { mode: 'favorite', flow })
  const r = read([
    ...auto(['settings_visible','settings_open','bind_submit','bind_ok'], 'b1'),
    ...auto(['bind_submit','bind_failed'], 'b2'),
    ...auto(['discovered','waiting_window'], 'a1'),
    ...auto(['discovered','eligible','waiting_queue'], 'a2'),
    ...auto(['discovered','waiting_queue','prepare_failed'], 'a3'),
    ...auto(['discovered','eligible','accepted','failed','retry','generated','result_visible'], 'a4'),
    row('submitted', { mode: 'chapter' }),
  ], { ...range, mode: 'favorite' })
  const f = feature(r,'favorite')
  assert.equal(r.current.totals.activeUsers, 1)
  assert.equal(r.current.totals.manualActions, 2)
  assert.equal(r.current.totals.requests, 4)
  assert.equal(f.progress.retried, 1)
  assert.equal(f.progress.failed, 1)
  assert.equal(f.progress.failuresByStage.preparation, 1)
  assert.deepEqual(f.waiting, { window: 1, queue: 1 })
  assert.equal(f.binding.attempts, 2)
  assert.equal(f.binding.failed, 1)
  assert.equal(f.binding.succeeded, 1)
  assert.equal(f.binding.users.bound, 1)
  assert.equal(f.steps[2].users, 1)
})

test('不返回安装或请求编号、上传原文、未知动作和自定义版本字符串，识别未知版本与异常记录', () => {
  const secret = { surface: 'private-surface', version: 'private-version', text: 'private-answer',
    feature_use: 'private-first', url: 'private-link', title: 'private-book' }
  const rows = [null, row('private-event'), ...path(journey, secret), row('submitted', { at: now + 1 })]
  for (const query of [{ catalog: true }, { ...range, by: 'version' }]) {
    const report = read(rows, query)
    assert.doesNotMatch(JSON.stringify(report), /private-|user_unique_id|flow_id|event_id/)
    assert.equal(report.coverage.ignored, 2)
    assert.equal(report.coverage.future, 1)
    assert.equal(report.coverage.events, 3)
    assert.equal((report.versions ?? report.current.groups)[0].version, 'unknown')
  }
})

test('同一窗口内的各功能、重试和缺失编号与现有看板一致，差异只在额外分组', () => {
  const rows = [
    ...path(journey, { flow: '' }), ...path(journey, { mode: 'selection', flow: 's' }),
    ...path(['submitted','accepted','failed','retry','generated','result_visible'], { mode: 'chapter' }),
    ...path(['submitted','stopped'], { mode: 'onward' }),
    ...path(['settings_visible','settings_open','bind_submit','bind_ok'], { mode: 'favorite' }),
    ...path(['discovered','accepted','generated'], { mode: 'favorite', flow: 'auto' }),
    ...path(onboarding, {}),
  ]
  const d = summarize(rows, now)
  const r = read(rows)
  assert.equal(feature(r).progress.missingFlow, 1)
  assert.equal(feature(r).progress.shown, 0)
  for (const f of d.productFunnels) {
    const a = feature(r, f.mode)
    assert.deepEqual(a.steps, f.steps)
    assert.deepEqual(a.manualUse, f.usage)
    for (const [field, value] of Object.entries(f.progress)) assert.equal(a.progress[field], value)
  }
  assert.deepEqual(r.current.newcomers.full7d, d.matureNewcomerFunnel)
  assert.equal(r.current.totals.activeUsers, d.featureUse.users)
})

test('本机只执行固定查询，筛选只写标准输入，断连、非预期输出或读取失败均不能当成空报表', () => {
  let command
  const run = (_binary, args, options) => {
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.ok(args.includes('BatchMode=yes'))
    assert.equal(args.at(-1).includes('--allow-fs-write'), false)
    if (command) assert.equal(args.at(-1), command)
    command = args.at(-1)
    return { status: 0, stdout: JSON.stringify(read([], JSON.parse(options.input))) }
  }
  assert.equal(analyze(['--mode','selection'], run).mode, 'selection')
  assert.equal(analyze(['--mode','favorite'], run).mode, 'favorite')
  for (const result of [{ status: 255 }, { status: 0, stdout: 'not-a-report' },
    { status: 1, stdout: '{"ok":false}' }, { error: Error('private') }]) {
    assert.throws(() => analyze([], () => result), QueryError)
  }
})

test('服务器查询只读临时样本，文件损坏行单列，缺少文件必须失败', { skip: Number(process.versions.node.split('.')[0]) < 24 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'coread-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'events.ndjson')
  const run = (permitted = true) => spawnSync(process.execPath, [
    ...(permitted ? ['--permission', '--allow-fs-read=./reports', '--allow-fs-read=./summary.mjs',
      '--allow-fs-read=./event-source.mjs', '--allow-fs-read=' + file] : []), 'reports/read.mjs',
  ], {
    cwd: import.meta.dirname, env: { ...process.env, COREAD_ANALYTICS_DATA: dir },
    encoding: 'utf8', input: '{"catalog":true}', windowsHide: true,
  })
  const missing = run()
  assert.equal(missing.status, 1)
  assert.equal(JSON.parse(missing.stdout).ok, false)
  const content = JSON.stringify(row('submitted', { at: 1700000000000 })) + '\ninvalid-line\n'
  writeFileSync(file, content)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).coverage.ignored, 1)
  assert.equal(JSON.parse(result.stdout).coverage.events, 1)
  assert.doesNotMatch(result.stdout, /private-|invalid-line/)
  assert.equal(readFileSync(file, 'utf8'), content)
  assert.equal(run(false).status, 1)
})
