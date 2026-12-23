import test from 'node:test'
import assert from 'node:assert/strict'
import { runTasksPipeline } from '../lib/l3-tasks.js'
import { createTasksGraphRun } from '../lib/l3-tasks-graph.js'
import { makeModel, makeGraph, sharedDeps, drain } from './l3-tasks-graph-fixtures.mjs'

const stripTiming = (events) => events.map((e) => {
  const { ms, ...rest } = e
  if (rest.type === 'stats') rest.text = '<stats>'
  // used.nodes 是“这轮真读到”的展示顺序：原版按交付完成先后（深枝先），图版按取材完成先后。
  // 集合相同、顺序不保证一致，对照时排序后比较。
  if (rest.type === 'used' || rest.type === 'live') { rest.nodes = [...(rest.nodes || [])].sort(); rest.failed = [...(rest.failed || [])].sort() }
  return rest
})
const kindsOf = (calls) => calls.map((c) => c.kind)
const count = (calls, kind) => calls.filter((c) => c.kind === kind).length
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function runBoth({ graphSpec, modelSpec, hits = [] }) {
  const graph = makeGraph(graphSpec)
  const m1 = makeModel(modelSpec); const e1 = []
  const r1 = await drain(runTasksPipeline({ ...sharedDeps(graph, m1), hits, onEvent: (e) => e1.push(e), log: () => {} }))
  const m2 = makeModel(modelSpec); const e2 = []
  const g = createTasksGraphRun({ ...sharedDeps(graph, m2), hits, onEvent: (e) => e2.push(e) })
  const r2 = await drain(g.run())
  return { m1, m2, r1, r2, e1, e2, app: g.app }
}

const TABLE = { A: '甲节点', B: '丙节点', P: '乙父节点', G: '丁祖父节点' }
const REPORTS = {
  甲节点: '甲交付：那次讨论把承载拆成三条，并指出缺一会让另外两个退化。',
  丙节点: '丙交付：另一场讨论说清了为什么名单留不下来、以及人凑不齐时先断在哪。',
  乙父节点: '乙交付：更早那次讲的是如何把几件互相矛盾的事摆在一起看，并留下当时的分歧。',
  丁祖父节点: '丁交付：最早那次只提出疑问，说还没定下怎么区分两种情形，也没说谁接受。',
}

test('图结构：六个节点 + 循环边 + Send 扇出目标都在图里', () => {
  const g = createTasksGraphRun({ ...sharedDeps(makeGraph({ table: {} }), makeModel({ reports: {} })) })
  const raw = g.app.getGraph()
  const ids = Object.keys(raw.nodes)
  for (const id of ['r1_fact_check', 'dispatch_roots', 'read_report', 'dispatch_children', 'merge_up', 'r4_final']) assert.ok(ids.includes(id), '缺少节点 ' + id)
  const edgeSet = new Set(raw.edges.map((e) => e.source + '->' + e.target))
  for (const pair of ['r1_fact_check->dispatch_roots', 'dispatch_roots->read_report', 'read_report->dispatch_children', 'dispatch_children->read_report', 'dispatch_children->merge_up', 'merge_up->r4_final', 'r4_final->__end__']) assert.ok(edgeSet.has(pair), '缺少边 ' + pair)
})

test('对照 S1：单个命中 → 取自己 → 派父题 → 取父 → 汇总 → 终稿，调用序列与事件完全一致', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, P: TABLE.P }, parents: { A: ['P'] } },
    modelSpec: { reports: REPORTS, answer: '终稿正文：按材料作答。' }, hits: ['A'],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.deepEqual(r.r2.chunks, r.r1.chunks, '流式 chunk 序列一致')
  assert.deepEqual(kindsOf(r.m2.calls), kindsOf(r.m1.calls), '每次模型调用的用途顺序一致')
  assert.deepEqual(r.m2.calls.map((c) => c.text), r.m1.calls.map((c) => c.text), '每次模型收到的文本一致')
  assert.deepEqual(r.m2.calls.map((c) => c.system), r.m1.calls.map((c) => c.system), '每次 system 一致')
  assert.deepEqual(stripTiming(r.e2), stripTiming(r.e1), '全过程事件一致')
})

test('对照 S2：顶层派题判「用不上」→ 不调 R2，仅 R1 + 派题 + R4', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, P: TABLE.P }, parents: { A: ['P'] } },
    modelSpec: { reports: {}, rootSkip: ['K-1'] }, hits: ['A'],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.deepEqual(kindsOf(r.m2.calls), kindsOf(r.m1.calls))
  assert.deepEqual(stripTiming(r.e2), stripTiming(r.e1))
})

test('对照 S3：R2 拒绝交付 → 不再派父题、不进终稿，事件含 mismatch / live.failed', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, P: TABLE.P }, parents: { A: ['P'] } },
    modelSpec: { reports: { 甲节点: '拒绝：当时谈的是别的事，这一条一句都没谈过。' } }, hits: ['A'],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.deepEqual(kindsOf(r.m2.calls), kindsOf(r.m1.calls))
  assert.deepEqual(stripTiming(r.e2), stripTiming(r.e1))
  const live = r.e2.find((e) => e.type === 'live')
  assert.deepEqual(live.failed, ['A'])
})

test('对照 S4：没有命中 → 仍列核查清单、仍走终稿，不派题', async () => {
  const r = await runBoth({
    graphSpec: { table: {}, parents: {} },
    modelSpec: { reports: {}, answer: '没有旧料的回答。' }, hits: [],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.deepEqual(kindsOf(r.m2.calls), kindsOf(r.m1.calls))
  assert.deepEqual(stripTiming(r.e2), stripTiming(r.e1))
})

test('对照 S6：命中 → 父 → 祖父（maxDepth 2）→ 逐层汇总，完全一致', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, P: TABLE.P, G: TABLE.G }, parents: { A: ['P'], P: ['G'] } },
    modelSpec: { reports: REPORTS }, hits: ['A'],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.equal(count(r.m2.calls, '课题报告'), count(r.m1.calls, '课题报告'))
  assert.equal(count(r.m2.calls, '课题汇总'), 2)
  assert.deepEqual(kindsOf(r.m2.calls), kindsOf(r.m1.calls))
  assert.deepEqual(r.m2.calls.map((c) => c.text), r.m1.calls.map((c) => c.text))
  assert.deepEqual(stripTiming(r.e2), stripTiming(r.e1))
})

test('对照 S5：两个命中共享同一父节点 → 父只取一次、只汇总一次；输出一致', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, B: TABLE.B, P: TABLE.P }, parents: { A: ['P'], B: ['P'] } },
    modelSpec: { reports: REPORTS }, hits: ['A', 'B'],
  })
  assert.equal(r.r2.value, r.r1.value)
  assert.deepEqual(r.r2.chunks, r.r1.chunks)
  // 每个节点一次工具申请 + 一次交付，共 2 次 complete('课题报告')；3 个节点 = 6
  assert.equal(count(r.m2.calls, '课题报告'), 6, '父节点只读一次：3 个节点 = 2 命中 + 1 父')
  assert.equal(count(r.m1.calls, '课题报告'), 6)
  assert.equal(count(r.m2.calls, '课题汇总'), 1)
  assert.equal(count(r.m1.calls, '课题汇总'), 1)
  const used2 = r.e2.find((e) => e.type === 'used')
  assert.deepEqual([...used2.nodes].sort(), ['A', 'B', 'P'])
})


test('对照 S7：联网搜索与引用重排，图版与手写版输出和事件一致', async () => {
  const graph = makeGraph({ table: { A: TABLE.A }, parents: { A: [] } })
  const modelSpec = { plan: '验：某件要去网上查的事', reports: { 甲节点: REPORTS['甲节点'] }, answer: '终稿正文引用一份外部资料 [1]。' }
  const searchResult = {
    text: '· 某件要去网上查的事\n  - 某文件里写明的原话（某站）',
    items: [{ n: 1, query: '某件要去网上查的事', title: '某文件', site: '某站', text: '某文件里写明的原话', url: 'https://e.com/a' }],
    stats: { queries: 1, requests: 1, results: 1, kept: 1, chars: 40, ms: 10, error: '' },
  }
  const m1 = makeModel(modelSpec); const e1 = []
  const r1 = await drain(runTasksPipeline({ ...sharedDeps(graph, m1), hits: ['A'], search: async () => searchResult, onEvent: (e) => e1.push(e), log: () => {} }))
  const m2 = makeModel(modelSpec); const e2 = []
  const g = createTasksGraphRun({ ...sharedDeps(graph, m2), hits: ['A'], search: async () => searchResult, onEvent: (e) => e2.push(e) })
  const r2 = await drain(g.run())
  assert.equal(r2.value, r1.value)
  assert.deepEqual(kindsOf(m2.calls), kindsOf(m1.calls))
  assert.deepEqual(m2.calls.map((c) => c.text), m1.calls.map((c) => c.text))
  assert.deepEqual(stripTiming(e2), stripTiming(e1))
  const stats2 = e2.find((e) => e.type === 'stats').text
  assert.match(stats2, /探索调用 3 次/, '顶层派题 1 次 + R2 申请材料/交付 2 次；R1 与汇总不进探索计数')
  assert.match(stats2, /登记 1 份/)
  const sources = e2.find((e) => e.type === 'sources')
  assert.equal(sources.items.length, 1)
  assert.equal(sources.items[0].title, '某文件')
})

test('两次运行互不串账：各跑各的命中、各自的状态由闭包隔离', async () => {
  const graph = makeGraph({ table: { A: TABLE.A, B: TABLE.B, P: TABLE.P }, parents: { A: ['P'], B: ['P'] } })
  const slow = makeModel({ reports: REPORTS, answer: '只关于甲节点的终稿。' })
  const fast = makeModel({ reports: REPORTS, answer: '只关于丙节点的终稿。' })
  const delayed = (model, ms) => ({
    ...model,
    complete: async (o) => { await new Promise((resolve) => setTimeout(resolve, ms)); return model.complete(o) },
  })
  const m1 = delayed(slow, 12), m2 = delayed(fast, 2)
  const g1 = createTasksGraphRun({ ...sharedDeps(graph, m1), hits: ['A'] })
  const g2 = createTasksGraphRun({ ...sharedDeps(graph, m2), hits: ['B'] })
  const [r1, r2] = await Promise.all([drain(g1.run()), drain(g2.run())])
  assert.equal(r1.value, '只关于甲节点的终稿。')
  assert.equal(r2.value, '只关于丙节点的终稿。')
  assert.ok(m1.calls.every((c) => !c.text.includes('丙节点')), '甲节点的运行不该读到丙节点')
  assert.ok(m2.calls.every((c) => !c.text.includes('甲节点')), '丙节点的运行不该读到甲节点')
  assert.equal(count(m1.calls, '课题汇总'), 1)
  assert.equal(count(m2.calls, '课题汇总'), 1)
})

test('用户点停止：图运行也抛错退出，不把停止当普通失败降级', async () => {
  const graph = makeGraph({ table: { A: TABLE.A }, parents: { A: [] } })
  const model = makeModel({ reports: REPORTS })
  const err = Object.assign(new Error('用户停止了本轮回答'), { code: 'COREAD_USER_STOPPED' })
  let n = 0
  const g = createTasksGraphRun({ ...sharedDeps(graph, model), hits: ['A'], checkStop: () => { if (++n >= 2) throw err } })
  await assert.rejects(drain(g.run()), /用户停止了本轮回答/)
})

test('消费者取走一片后不再取：图版与旧版都停止拉取模型流，也不继续发收尾事件', async () => {
  for (const [label, make] of [
    ['旧版', (deps) => runTasksPipeline(deps)],
    ['图版', (deps) => createTasksGraphRun(deps).run()],
  ]) {
    const graph = makeGraph({ table: { A: TABLE.A }, parents: { A: [] } })
    const base = makeModel({ reports: REPORTS })
    let produced = 0
    const events = []
    const stream = async function* () {
      for (let i = 0; i < 8; i++) {
        await sleep(10)
        produced++
        yield { chunk: 'x', accumulated: 'x'.repeat(produced) }
      }
    }
    const it = make({ ...sharedDeps(graph, base), hits: ['A'], stream, onEvent: (e) => events.push(e), log: () => {} })
    const first = await it.next()
    assert.equal(first.done, false, label + ' 先交出第一片')
    assert.equal(produced, 1, label + ' 第一片到手时只拉了 1 片')
    await it.return?.()
    await sleep(60)
    assert.equal(produced, 1, label + ' 消费者 return 后不能再拉下一片')
    assert.ok(!events.some((e) => ['final', 'live', 'stats'].includes(e.type)), label + ' 不能继续发收尾事件')
  }
})

test('差异留档：共享父节点旧版会并发派题两次（一次作废），图版按分支顺序只派一次', async () => {
  const r = await runBoth({
    graphSpec: { table: { A: TABLE.A, B: TABLE.B, P: TABLE.P }, parents: { A: ['P'], B: ['P'] } },
    modelSpec: { reports: REPORTS }, hits: ['A', 'B'],
  })
  assert.equal(r.r2.value, r.r1.value, '终稿仍一致')
  assert.equal(count(r.m1.calls, '课题派题'), 3, '旧版：顶层一次 + 两个分支各派一次父题')
  assert.equal(count(r.m2.calls, '课题派题'), 2, '图版：顶层一次 + 父题只派一次')
  assert.equal(count(r.m2.calls, '课题报告'), 6, '两种实现都只读父节点一次')
  assert.match(r.e1.find((e) => e.type === 'stats').text, /探索调用 9 次/)
  assert.match(r.e2.find((e) => e.type === 'stats').text, /探索调用 8 次/)
})

test('接线：index 默认走图版，data\\config\\l3-engine 写 legacy 才回退手写版', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const src = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  assert.match(src, /import \{ createTasksGraphRun \} from '\.\/lib\/l3-tasks-graph\.js'/)
  assert.match(src, /createTasksGraphRun\(tasksDeps\)\.run\(\)/)
  assert.match(src, /l3EngineWanted\(\) \? createTasksGraphRun/)
  assert.match(src, /runTasksPipeline\(tasksDeps\)/, '旧手写路径必须保留作回退')
  assert.match(src, /return raw !== 'legacy'/, '默认走图版；显式 legacy 才切回')
  const paths = fs.readFileSync(path.join(root, 'agent', 'lib', 'paths.js'), 'utf8')
  assert.match(paths, /L3_ENGINE_FILE = path\.join\(CONFIG_DIR, 'l3-engine'\)/)
})
