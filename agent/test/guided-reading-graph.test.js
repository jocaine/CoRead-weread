import test from 'node:test'
import assert from 'node:assert/strict'
import { runGuidedReading } from '../lib/guided-reading.js'
import { createGuidedReadingRun, GUIDED_READING_GRAPH_NODE_IDS } from '../lib/guided-reading-graph.js'

const preparedReports = async ({ discussions }) => ({
  discussions, notice: '', reports: discussions.map(d => ({
    id: d.id,
    report: d.discussions.flatMap(x => x.exchanges.map(e => e.user + '；' + e.assistant)).join('；'),
    questionIds: d.discussions.flatMap(x => x.exchanges.map(e => e.questionId)).filter(Number.isInteger),
  })),
})

const segmentJson = (source, parts, meta = {}) => JSON.stringify({
  overall: meta.overall || '全文',
  structure: meta.structure || '按完整观点切。',
  points: parts.map(p => ({ cut: p.from, claim: p.claim, note: p.note || '', ...(p.check ? { check: p.check } : {}) })),
})

async function drain(gen) {
  const chunks = []
  let r = await gen.next()
  while (!r.done) { chunks.push(r.value); r = await gen.next() }
  return { chunks, value: r.value }
}

function normalizedCalls(calls) {
  return calls.map(c => [c.kind, c.prompt, c.system || '']).sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]))
}
function normalizeProgress(list) {
  return list.map(p => [p.done, p.total, p.title || '']).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

test('图结构：固定范围代读的真实节点和重试回环都在图里', () => {
  const g = createGuidedReadingRun({ request: { input: '短句。' }, message: {}, complete: async () => '{}' })
  const raw = g.app.getGraph()
  const ids = Object.keys(raw.nodes)
  for (const id of GUIDED_READING_GRAPH_NODE_IDS) assert.ok(ids.includes(id), '缺节点 ' + id)
  const edges = new Set(raw.edges.map(e => e.source + '->' + e.target))
  for (const pair of ['resolve_source->attribute_citations', 'segment->segment_ready', 'segment_ready->verify_claims', 'prepare_part->after_materials', 'generate_section->collect_section_attempts', 'summary->merge_sections', 'merge_sections->assemble_final']) {
    assert.ok(edges.has(pair), '缺边 ' + pair)
  }
})

test('对照：普通选段（引述、前提核查、逐段检索、亲读与带过）终稿与模型入参一致', async () => {
  const para = n => `第${n}段：` + '甲乙丙丁'.repeat(14) + '。'
  const source = [1, 2, 3].map(para).join('\n\n')
  const node = { id: 'n1', point: '模型目录标题', descriptions: ['模型检索摘要'], discussions: [{ book: '旧书', chapter: '旧章', excerpts: [{ q: '我当时问的真实问题', a: 'AI当时的解释' }] }] }
  function makeComplete() {
    const calls = []
    const complete = async ({ kind, messages, system, thinking }) => {
      const prompt = messages[0].content
      calls.push({ kind, prompt, system: system || '', thinking: !!thinking })
      if (kind === '代读分段') return segmentJson(source, [
        { from: 1, to: 1, note: '开场引出问题', claim: '甲主张' },
        { from: 2, to: 2, note: '核心论证', claim: '乙主张', check: { query: '乙 数据 2019' } },
        { from: 3, to: 3, note: '收束', claim: '丙主张' },
      ], { overall: '全文讲了三件事。', structure: '开头提出甲乙，中间展开乙，结尾收丙。' })
      if (kind === '代读前提核查') return JSON.stringify({ checks: [{ id: 'C1', status: '需限定', sourceIds: [1], finding: '2019 年口径，不能推成长期。' }] })
      if (kind === '代读补查计划') return JSON.stringify({ queries: [] })
      if (kind === '代读段落观点') {
        if (prompt.includes('甲主张')) return JSON.stringify({ kind: 'read', title: '甲：原文语气', reason: '这段语气值得亲自看', body: '甲是全文的起点，但要留意作者跳过的前提。', usedDiscussionIds: [] })
        if (prompt.includes('乙主张')) return JSON.stringify({ kind: 'pass', title: '乙：旧讨论可对照', reason: '旧讨论已经把这个机制讲过', body: '乙成立，但只到那一年的口径。[原文]你当时问：[用户原话]。', highlights: ['甲乙丙丁'], usedDiscussionIds: ['n1'], discussionDecisions: [{ id: 'n1', used: true, quotedQuestion: true, reason: '旧提问帮助限定乙主张的适用范围' }], readerDecision: { discussionIds: ['n1'], connection: '乙回应旧疑问的适用范围', readingValue: '概括与限定足够' } })
        return JSON.stringify({ kind: 'pass', title: '丙：收尾', reason: '只交代结论', body: '丙把前两段收在一起。', usedDiscussionIds: [] })
      }
      throw new Error('未登记的假调用：' + kind)
    }
    return { complete, calls }
  }
  const buildDeps = (model, events, progressEvents) => ({
    prepareDiscussionReports: preparedReports,
    request: { scope: 'selection', input: source, intent: '我只想要结论', anchors: [{ page: 2, start: 3, end: 9 }, { page: 0, start: 1, end: 2 }] },
    message: {},
    readerProfile: '熟悉基础金融概念',
    onEvent: e => events.push(e),
    progress: p => progressEvents.push(p),
    nodeOf: id => id === 'n1' ? node : null,
    retrieve: async (query) => query === '乙主张' ? [{ id: 'n1', score: .9 }] : [],
    search: async () => ({ items: [{ n: 1, title: '原始公报', text: '2019 年数据', url: 'https://example.com/r' }], stats: {} }),
    complete: model.complete,
  })
  const m1 = makeComplete(), e1 = [], p1 = []
  const r1 = await drain(runGuidedReading(buildDeps(m1, e1, p1)))
  const m2 = makeComplete(), e2 = [], p2 = []
  const r2 = await drain(createGuidedReadingRun(buildDeps(m2, e2, p2)).run())
  assert.equal(r2.value, r1.value)
  assert.deepEqual(r2.chunks, r1.chunks)
  const meta1 = e1.find(e => e.type === 'guided-reading').meta
  const meta2 = e2.find(e => e.type === 'guided-reading').meta
  assert.deepEqual(meta2, meta1)
  assert.deepEqual(e2.find(e => e.type === 'used'), e1.find(e => e.type === 'used'))
  assert.deepEqual(e2.find(e => e.type === 'sources'), e1.find(e => e.type === 'sources'))
  assert.deepEqual(normalizedCalls(m2.calls), normalizedCalls(m1.calls), '每次模型调用的 kind/prompt/system 都一致')
  assert.deepEqual(normalizeProgress(p2), normalizeProgress(p1))
})

test('对照：全部带过时走全文概括；模型调用与结果一致', async () => {
  const para = n => `第${n}段：` + '子丑寅卯'.repeat(16) + '。'
  const source = [1, 2].map(para).join('\n\n')
  function makeComplete() {
    const calls = []
    const complete = async ({ kind, messages, system }) => {
      const prompt = messages[0].content
      calls.push({ kind, prompt, system: system || '' })
      if (kind === '代读分段') return segmentJson(source, [
        { from: 1, to: 1, claim: '甲主张' }, { from: 2, to: 2, claim: '乙主张' },
      ])
      if (kind === '代读段落观点') return JSON.stringify({ kind: 'pass', title: '要点', reason: '不必读', body: '这段讲了甲，不用回看原文。', usedDiscussionIds: [] })
      if (kind === '代读全文概括') return JSON.stringify({ kind: 'pass', title: '全文概括', body: '全文就讲了甲乙两件事，都可带过。', highlights: [], usedDiscussionIds: [] })
      throw new Error('未登记的假调用：' + kind)
    }
    return { complete, calls }
  }
  const buildDeps = (model, events, progressEvents) => ({
    prepareDiscussionReports: preparedReports,
    request: { input: source }, message: {},
    onEvent: e => events.push(e), progress: p => progressEvents.push(p),
    complete: model.complete,
  })
  const m1 = makeComplete(), e1 = [], p1 = []
  const r1 = await drain(runGuidedReading(buildDeps(m1, e1, p1)))
  const m2 = makeComplete(), e2 = [], p2 = []
  const r2 = await drain(createGuidedReadingRun(buildDeps(m2, e2, p2)).run())
  assert.equal(r2.value, r1.value)
  assert.deepEqual(r2.chunks, r1.chunks)
  assert.deepEqual(e2.find(e => e.type === 'guided-reading').meta, e1.find(e => e.type === 'guided-reading').meta)
  assert.deepEqual(normalizedCalls(m2.calls), normalizedCalls(m1.calls))
  assert.equal(m2.calls.filter(c => c.kind === '代读全文概括').length, 1)
  assert.deepEqual(normalizeProgress(p2), normalizeProgress(p1))
})


test('对照：视频只给结论不给论证（report）+ 分段首版解析失败重试，图版与旧版一致', async () => {
  const source = '为什么越节省越浪费？作者只说节省有益。'
  const claim = '节省为何反而浪费'
  const body = '你以前问过同样的钱究竟省在了哪里，这条只说节省有益，没有交代钱怎样反而浪费了，可以带过。'
  function makeComplete() {
    const calls = []
    let segments = 0
    const complete = async ({ kind, messages, system }) => {
      const prompt = messages[0].content
      calls.push({ kind, prompt, system: system || '' })
      if (kind.startsWith('视频')) throw Error('保留输入字幕')
      if (kind === '代读分段') {
        segments++
        if (segments === 1) return '不是 JSON'
        return { mode: 'report', claim, reason: '没有解释反转' }
      }
      if (kind === '代读视频总体判断') return { body, usedDiscussionIds: ['old', 'unknown'] }
      throw new Error('未登记的假调用：' + kind)
    }
    return { complete, calls }
  }
  const buildDeps = (model, events, progressEvents) => ({
    prepareDiscussionReports: async () => ({ reports: [{ id: 'old', report: '用户问过钱究竟省在哪。' }], discussions: [] }),
    request: { scope: 'video', input: source, text: source }, message: {},
    onEvent: e => events.push(e), progress: p => progressEvents.push(p),
    retrieve: async () => [],
    complete: model.complete,
  })
  const m1 = makeComplete(), e1 = [], p1 = []
  const r1 = await drain(runGuidedReading(buildDeps(m1, e1, p1)))
  const m2 = makeComplete(), e2 = [], p2 = []
  const r2 = await drain(createGuidedReadingRun(buildDeps(m2, e2, p2)).run())
  assert.equal(r2.value, r1.value)
  assert.deepEqual(r2.chunks, r1.chunks)
  const meta1 = e1.find(e => e.type === 'guided-reading').meta
  const meta2 = e2.find(e => e.type === 'guided-reading').meta
  assert.deepEqual(meta2, meta1)
  assert.equal(meta2.mode, 'report')
  assert.deepEqual(meta2.sections, [])
  assert.deepEqual(normalizedCalls(m2.calls), normalizedCalls(m1.calls))
  assert.equal(m2.calls.filter(c => c.kind === '代读分段').length, 2)
  assert.deepEqual(normalizeProgress(p2), normalizeProgress(p1))
})

test('对照：段落观点第二版调用本身抛错时，保留第一版并走最后一版照收（图版与旧版一致）', async () => {
  const source = '甲乙丙丁'.repeat(20) + '。'
  const segment = JSON.stringify({ overall: '全文', structure: '一段', points: [{ cut: 1, claim: '甲主张', note: '整段' }] })
  const makeComplete = () => {
    const calls = []
    let sectionCalls = 0
    const complete = async ({ kind }) => {
      calls.push(kind)
      if (kind === '代读分段') return segment
      if (kind === '代读段落观点') {
        sectionCalls++
        if (sectionCalls === 1) return JSON.stringify({ kind: 'pass', title: '第一版标题', reason: '第一版理由', body: '第一版正文 [99]。', usedDiscussionIds: [] })
        throw Error('API 400: 坏请求')
      }
      throw Error('API 400: 坏请求')
    }
    return { complete, calls }
  }
  const buildDeps = (model) => ({ request: { input: source }, message: {}, complete: model.complete, log: () => {} })
  const m1 = makeComplete()
  const r1 = await drain(runGuidedReading(buildDeps(m1)))
  const m2 = makeComplete()
  const r2 = await drain(createGuidedReadingRun(buildDeps(m2)).run())
  assert.equal(r2.value, r1.value)
  assert.deepEqual(m2.calls, m1.calls, '两条路径在段落重试失败后都保留第一版')
  assert.deepEqual(m2.calls, ['代读分段', '代读段落观点', '代读段落观点'], '只有一段，不能再套一层全文概括')
  assert.match(r2.value, /第一版正文/)
  assert.doesNotMatch(r2.value, /交给你亲读/, '不能因为第二版调用抛错就把第一版拿到的正文丢掉')
})


test('接线：两类代读默认进图版，legacy 开关可回退旧实现', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const src = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  assert.match(src, /import \{ createGuidedReadingRun \} from '\.\/lib\/guided-reading-graph\.js'/)
  assert.match(src, /import \{ createOnwardReadingRun \} from '\.\/lib\/onward-reading-graph\.js'/)
  assert.match(src, /const useGraph = readingEngineWanted\(\)/)
  assert.match(src, /useGraph \? createOnwardReadingRun\(readingDeps\)\.run\(\) : runOnwardReading\(readingDeps\)/)
  assert.match(src, /useGraph \? createGuidedReadingRun\(readingDeps\)\.run\(\) : runGuidedReading\(readingDeps\)/)
  const paths = fs.readFileSync(path.join(root, 'agent', 'lib', 'paths.js'), 'utf8')
  assert.match(paths, /READING_ENGINE_FILE = path\.join\(CONFIG_DIR, 'reading-engine'\)/)
})
