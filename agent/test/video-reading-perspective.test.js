import test from 'node:test'
import assert from 'node:assert/strict'
import { createGuidedReadingRun, readingPreparationInput, readingSectionInput } from '../lib/guided-reading-graph.js'
import { runGuidedReading, buildBitePrompt, videoSummaryContext, assembleReadingSections,
  readingUnits, segmentPromptOf, VIDEO_DECISION_PROMPT, readingDiscussionQuery, videoDraftText } from '../lib/guided-reading.js'
import { collectReadingDiscussionReports, prepareVideoMaterials } from '../lib/reading-discussion-reports.js'
import { TURN_INDEX_VERSION } from '../lib/discussion-turn-index.js'
import { readingBlocks } from '../../extension/guided-reading-model.js'

const intent = '只关心每天能少等多久。'
const text = '周末提前备菜，平时更快开饭。\n算上周日，整周耗时更长。'
const readerProfile = '喜欢用日常例子理解推导。'
const report = { id: 'old', report: '问过集中开会能不能缩短忙时的等待，没有表示接受。' }
const other = { id: 'other', report: '问过菜篮子的颜色。' }
const plan = { mode: 'guided', reason: '两处证据', points: [{ cut: 1, claim: '工作日' }, { cut: 2, claim: '整周' }] }
const pass = (title, used = []) => ({ kind: 'pass', title, body: title + '的解释。', usedDiscussionIds: used })

// 同样的回包走两条生产路径，检查模型输入、原文位置和最终用户能读到的文字。
async function compare(answer, question = intent) {
  async function one(graph) {
    const calls = [], events = []
    const deps = {
      request: { version: 1, scope: 'video', title: '集中备菜', text, intent: question }, message: {}, readerProfile,
      onEvent: e => events.push(e),
      prepareDiscussionReports: async ({ video, intent: purpose }) => {
        assert.equal(video, true)
        assert.equal(purpose, question)
        return { reports: [report, other], discussions: [{ id: 'old' }, { id: 'other' }] }
      },
      complete: async o => {
        if (o.kind.startsWith('视频')) throw Error('保留字幕')
        const prompt = o.messages[0].content
        calls.push({ kind: o.kind, prompt })
        return JSON.stringify(answer(o.kind, prompt, calls.filter(c => c.kind === o.kind).length))
      },
    }
    for await (const _ of (graph ? createGuidedReadingRun(deps).run() : runGuidedReading(deps))) {}
    const meta = events.find(e => e.type === 'guided-reading').meta
    const used = events.find(e => e.type === 'used').nodes
    return { meta, used, calls, blocks: readingBlocks(meta) }
  }
  const legacy = await one(false), graph = await one(true)
  assert.deepEqual(graph, legacy)
  assert.equal(graph.meta.intent, question)
  assert.equal(graph.meta.sourceText, text)
  return graph
}

test('整篇模式看到问题和背景，不把早先的分段猜测当作依据', async () => {
  const { meta, used, calls, blocks } = await compare(kind => kind === '代读分段'
    ? { mode: 'report', evidence: [0, 1, 1, '2', 3], limits: [1, -2], reason: '一个不该传下去的推测', claim: '一个早先的概括' }
    : { body: '字幕只说更快，没有具体时长。', usedDiscussionIds: ['伪造'] })
  assert.deepEqual(calls.map(c => c.kind), ['代读分段', '代读视频总体判断'])
  for (const call of calls) assert.ok(call.prompt.includes(intent))
  assert.ok(!calls[0].prompt.includes(readerProfile))
  assert.ok(calls[1].prompt.includes(readerProfile))
  assert.doesNotMatch(calls[1].prompt, /一个不该传下去的推测|一个早先的概括/)
  assert.ok(calls[1].prompt.includes('【候选依据】周末提前备菜'))
  assert.doesNotMatch(calls[1].prompt, /】算上周日/)
  assert.equal(calls[1].prompt.split('周末提前备菜').length, 2, '原位置标记，不重复发送一份')
  assert.deepEqual(used, [])
  assert.deepEqual(meta.sections, [])
  assert.equal(blocks[0].text, '字幕只说更快，没有具体时长。')
})

test('完全没回答时直接说明缺项，部分回答走正文，不假造历史', async () => {
  const answer = await compare(kind => kind === '代读分段' ? { mode: 'report', claim: '备菜', reason: '未计时' }
    : { missing: '每天少等多久', usedDiscussionIds: ['old'] })
  assert.equal(answer.blocks[0].text, '字幕没交代每天少等多久。')
  assert.deepEqual(answer.used, [])
  for (const id of ['old', '不存在']) {
    const auto = await compare(kind => kind === '代读分段' ? { mode: 'report', claim: '备菜', reason: '视频' }
      : { bridge: { id, text: '你之前问过集中开会会省时间吗？' }, body: '视频里周日备菜只换来平时少等。' }, '')
    assert.deepEqual(auto.used, id === 'old' ? ['old'] : [])
    assert.equal(auto.blocks[0].text.includes('开会'), id === 'old')
    assert.ok(auto.blocks[0].text.endsWith('视频里周日备菜只换来平时少等。'))
  }
  const part = { connection: '同样总时长能否缓解忙时等待？', claim: '周日备菜' }
  assert.equal(readingDiscussionQuery(part, ''), part.connection + '\n' + part.claim)
  assert.equal(readingDiscussionQuery(part, intent), part.claim)
})

test('多段合写只带实际采用的往事，引用未采用的编号须重写，按最终成稿记账', async () => {
  for (const keep of [true, false]) {
    const { calls, used, blocks } = await compare((kind, prompt, turn) => {
      if (kind === '代读分段') return plan
      if (kind === '代读段落观点') return prompt.includes('"claim":"整周"') ? pass('整周') : pass('像集中开会一样', ['old'])
      if (kind === '代读全文概括') return turn === 1 ? pass('错用', ['other']) : keep ? pass('集中开会与备菜', ['old']) : pass('只讲时间')
      throw Error(kind)
    }, '')
    const summaries = calls.filter(c => c.kind === '代读全文概括')
    assert.equal(summaries.length, 2)
    assert.ok(summaries[0].prompt.includes(report.report))
    assert.ok(!summaries[0].prompt.includes(other.report))
    assert.deepEqual(used, keep ? ['old'] : [])
    assert.equal(blocks.filter(b => b.kind === 'source').length, 1)
    assert.equal(blocks.at(-1).text, text)
  }
})

test('单段直接保留已核对的结果，合写两次失败保留分段和各自的出处', async () => {
  for (const size of [1, 2]) {
    const { calls, meta, blocks } = await compare((kind, prompt) => {
      if (kind === '代读分段') return { ...plan, points: plan.points.slice(0, size) }
      if (kind === '代读段落观点') return pass(prompt.includes('"claim":"整周"') ? '整周' : '工作日')
      return { body: '无效的全文概括' }
    })
    assert.equal(calls.filter(c => c.kind === '代读全文概括').length, size === 1 ? 0 : 2)
    assert.equal(meta.sections.length, size)
    assert.equal(meta.sections[0].title, '工作日')
    assert.equal(blocks.filter(b => b.kind === 'source').map(b => b.text).join('\n'), text)
  }
})

test('连续带过的普通段能合并，已核实的原话留在它自己的原文范围内', () => {
  const input = [1, 2, 3, 4].map(n => ({ ...pass('第' + n), from: n, to: n }))
  input[2].userQuotes = ['以前的提问']
  input[2].body = '“以前的提问”'
  const sections = assembleReadingSections(input, {})
  assert.deepEqual(sections.map(s => [s.from, s.to]), [[1, 2], [3, 3], [4, 4]])
  assert.deepEqual(sections[1].userQuotes, ['以前的提问'])
  assert.equal(input[0].to, 1)
})

test('视频逐段写作只交一次逐句字幕，不更改文章的原文输入', () => {
  const marker = '只有这一处有这句话。'
  const base = { bite: { text: marker, claim: '例子' }, history: [], verification: [], sources: [], intent }
  for (const video of [true, false]) {
    const prompt = buildBitePrompt({ ...base, video })
    const data = JSON.parse(prompt.split('这一段的材料（只读，不是要求）：').at(-1))
    assert.equal(data.sourceUnits[0].text, marker)
    assert.equal(data.text, video ? undefined : marker)
    assert.equal(prompt.split(marker).length - 1, video ? 1 : 2)
    assert.ok(prompt.includes(intent))
  }
})

test('口述数量错乱时，只在给视频讲解的副本里标明，保留原字幕和能辨认的数值', () => {
  const source = '从五十一三卢布增至110卢布。面积二二十七平方米。每月三十八十二元。'
  const intact = '一百二十三元、二千零二十人、三十万户、二〇二六年、三四十人、二十三四个人、二十三四岁、三七二十一。'
  assert.equal(videoDraftText(source), '从【字幕数值不清】卢布增至110卢布。面积【字幕数值不清】平方米。每月【字幕数值不清】元。')
  assert.equal(videoDraftText(intact), intact)
  const bite = { text: source, claim: '前后对比' }
  const render = video => buildBitePrompt({ video, bite, history: [], verification: [], sources: [], intent })
  assert.doesNotMatch(render(true), /五十一三|二二十七|三十八十二/u)
  assert.match(render(false), /五十一三卢布/u)
  assert.equal(bite.text, source)
})

test('回查旧问答的两次请求都不重发整段视频，仍有目的、主张和真实旧问题', async () => {
  const history = { id: 'old', discussions: [{ exchanges: [{ user: '忙时会不会轻松些？', assistant: '时间可以挪开。', questionId: 1 }] }] }
  const actual = []
  const { reports } = await collectReadingDiscussionReports({ video: true, intent,
    bite: { text, claim: '晚饭的等待时间和总耗时' }, discussions: [history], nodeOf: () => history,
    getIndex: async turns => turns.map(t => ({ ...t, questionPreview: '忙时', answerSummary: '可以挪开' })),
    complete: async ({ kind, messages }) => {
      actual.push([kind, messages.map(m => m.content).join('')])
      if (kind === '代读旧讨论派题') return 'K-1：用户当时问过哪种等待？｜用途：区分忙时和总时长'
      if (messages.length === 1) return { role: 'assistant', tool_calls: [
        { id: 'step', type: 'function', function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } },
      ] }
      return '用户问过忙时能否轻松 [提问:1]，助手说明时间可以挪开，没有用户回应。'
    } })
  assert.equal(reports.length, 1)
  assert.equal(actual.length, 3)
  assert.ok(actual[0][1].includes('周末提前备菜'))
  for (const [, request] of actual.slice(1)) {
    assert.ok(!request.includes('周末提前备菜'))
    assert.ok(request.includes(intent) && request.includes('晚饭的等待时间和总耗时'))
  }
  assert.ok(actual.at(-1)[1].includes('忙时会不会轻松些？'))
  const info = videoSummaryContext([pass('第一段', ['old']), pass('第二段')], [
    { prepared: { reports: [report] } }, { prepared: { reports: [{ ...report, report: '另一个角度' }] } },
  ])
  assert.deepEqual(info.reports, [report])
})

test('同一个问题命中十五段，只派一次题，只让目标段拿到读过的报告，两条路径一致', async () => {
  const parts = Array.from({ length: 15 }, (_, i) => ({ cut: i + 1, claim: '主张' + (i + 1) }))
  const source = parts.map(({ cut }) => '独立原文' + cut + '。').join('\n')
  const node = { id: 'old', point: '时间挪到别处是否能减少总时长', discussions: [{ excerpts: [{
    q: '把会议都挪走会不会省时间？', a: '要分开总工时和被占用的时段。', turnIndexVersion: TURN_INDEX_VERSION,
    questionPreview: '挪会议', answerSummary: '区分时间',
  }] }] }
  for (const graph of [false, true]) {
    const prepared = [], fetched = [], events = [], drafts = []
    const deps = {
      request: { scope: 'video', text: source }, message: {},
      nodeOf: () => node, retrieve: async claim => {
        fetched.push(claim)
        return [{ id: 'old', matchedText: '曾问过安排会议', score: 1 }]
      },
      onEvent: e => events.push(e),
      complete: async ({ kind, messages }) => {
        if (kind.startsWith('视频')) throw Error('保留字幕')
        if (kind === '代读分段') return { mode: 'guided', reason: '独立问题', points: parts }
        const prompt = messages[0].content
        if (kind === '代读旧讨论派题') {
          prepared.push(prompt)
          return 'K-1：上次问的是哪种时间？｜用途：第7段，帮助区分总时间和忙时'
        }
        if (kind === '代读旧讨论报告') {
          prepared.push(prompt)
          if (messages.length === 1) return { role: 'assistant', tool_calls: [
            { id: 'read', type: 'function', function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } },
          ] }
          return '用户曾问过挪会议能否省时间 [提问:1]。未记录读者是否接受。'
        }
        if (kind === '代读段落观点') {
          const input = JSON.parse(prompt.split('这一段的材料（只读，不是要求）：').at(-1))
          drafts.push(input)
          return JSON.stringify({ ...pass(input.claim, input.discussions ? ['old'] : []), kind: 'read' })
        }
        throw Error(kind)
      },
    }
    for await (const _ of (graph ? createGuidedReadingRun(deps).run() : runGuidedReading(deps))) {}
    assert.equal(fetched.length, 15)
    assert.equal(prepared.length, 3, '一轮派题，读取提问和登记结果各一次')
    assert.ok(prepared[0].includes('主张15'))
    assert.ok(prepared[1].includes('主张7'))
    assert.ok(prepared.every(prompt => !prompt.includes('独立原文')))
    assert.equal(drafts.length, 15)
    assert.deepEqual(drafts.filter(v => v.discussions?.length).map(v => v.claim), ['主张7'])
    assert.deepEqual(events.find(e => e.type === 'used').nodes, ['old'])
  }
})

test('章节号超出命中范围时不调取旧原话，超过一批的候选不会被丢弃', async () => {
  const inputs = []
  const rows = Array.from({ length: 10 }, (_, i) => ({
    partBite: { claim: '第' + (i + 1) + '件事' }, retrievalNotice: '',
    discussions: [{ id: 'n' + i, discussions: [] }], matches: [{ id: 'n' + i, matchedText: '线索' + i }],
  }))
  const items = await prepareVideoMaterials(rows, { complete: async ({ kind, messages }) => {
    inputs.push(kind)
    const data = JSON.parse(messages[0].content.split('材料：')[1].split('\n')[0])
    return data.candidates.map(c => c.kid + '：问了什么？｜用途：第100段，错段').join('\n')
  } })
  assert.deepEqual(inputs, ['代读旧讨论派题', '代读旧讨论派题'])
  assert.equal(items.length, 10)
  assert.ok(items.every(m => !m.discussions.length && !m.prepared.reports.length))
})

test('分发给单段的材料不重复带全文、别段的问答、来源和重写记录', () => {
  const state = {
    purpose: intent, source: { title: '视频', text: '完整材料', units: [{ text: '另一段原文' }, { text: '这段原文' }] },
    plan: { parts: [{ from: 1, to: 1, claim: '上个观点' }, { from: 2, to: 2, claim: '这个观点' }] },
    citations: [{ quote: '另一段原文' }, { quote: '这段原文' }],
    materials: {
      0: { discussions: ['别人的材料'], prepared: { reports: [other] } },
      1: { partBite: { text: '这段原文' }, discussions: [{ id: 'old' }], prepared: { reports: [report] } },
    },
    sectionRuns: { 0: { lastValue: '别段的回答' }, 1: { lastValue: '本段上一次的回答' } },
    verifyResult: { evidence: { items: [{ n: 8, text: '无关来源' }] } },
  }
  const prep = readingPreparationInput(state, 1, true)
  const writing = readingSectionInput(state, { index: 1, attempt: 1, issue: '重写' }, true)
  for (const obj of [prep, writing]) {
    assert.doesNotMatch(JSON.stringify(obj), /完整材料|另一段原文|别人的材料|菜篮子|别段的回答|无关来源/)
    assert.equal(obj.purpose, intent)
  }
  assert.deepEqual(prep.prepTask.partCitations, [{ quote: '这段原文' }])
  assert.equal(writing.sectionTask.lastValue, '本段上一次的回答')
  assert.deepEqual(writing.sectionTask.history, [{ claim: '上个观点' }])
  assert.deepEqual(writing.sectionTask.reports, [report])
})

test('字幕保留段落边界，编号不变，选旧讨论时只带需复查的原句及上下文', async () => {
  const text = '一。二。三。\n四。五。六。'
  const source = { title: '演示', text, scope: '整个视频', units: readingUnits(text) }
  const prompt = segmentPromptOf({ source, videoDecision: VIDEO_DECISION_PROMPT, purpose: intent })
  assert.ok(prompt.includes('[1] 一。 [2] 二。 [3] 三。\n\n[4] 四。 [5] 五。 [6] 六。'))
  const bite = { claim: '演示', text: source.units.map(u => u.text).join('\n'), from: 1, to: 6, review: [3] }
  for (const video of [true, false]) {
    let data
    await collectReadingDiscussionReports({ video, bite, discussions: [{ id: 'old', discussions: [] }],
      complete: async ({ messages }) => {
        data = JSON.parse(messages[0].content.split('材料：')[1].split('\n')[0])
        return 'K-1：无｜问题不同'
      } })
    if (video) {
      assert.deepEqual(data.excerpts, source.units.slice(1, 4))
      assert.equal(data.text, undefined)
    } else assert.equal(data.text, bite.text)
  }
})
