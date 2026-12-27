import test from 'node:test'
import assert from 'node:assert/strict'
import { createGuidedReadingRun, readingPreparationInput, readingSectionInput } from '../lib/guided-reading-graph.js'
import { runGuidedReading, buildBitePrompt, buildVideoReportPrompt, buildWholeSummaryPrompt, videoSummaryContext, assembleReadingSections,
  readingUnits, segmentPromptOf, VIDEO_DECISION_PROMPT, readingDiscussionQuery, readingDirectionOf, videoReadingPlan, validateReadingBite, videoDraftText } from '../lib/guided-reading.js'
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
async function compare(answer, question = intent, recommendation) {
  async function one(graph) {
    const calls = [], events = []
    const deps = {
      request: { version: 1, scope: 'video', title: '集中备菜', text, intent: question, ...(recommendation ? { recommendation } : {}) }, message: {}, readerProfile,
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
  assert.deepEqual(graph.meta.direction, legacy.meta.direction)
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

test('深读方向只在内容质量不达标的不推荐时改为找漏洞', () => {
  const qualityFail = { recommended: false, qualityScore: 20, personalScore: 90, qualityComment: '只有结论，没有证据。', personalComment: '不适合你。' }
  assert.deepEqual(readingDirectionOf(qualityFail), { stance: 'critical', basis: 'quality', qualityComment: '只有结论，没有证据。' })
  for (const qualityScore of [45, 70]) {
    assert.deepEqual(readingDirectionOf({ ...qualityFail, qualityScore }), { stance: 'assist', basis: 'fit' }, '只是不适合你时不带任何推荐评语')
  }
  assert.deepEqual(readingDirectionOf({ recommended: true, qualityScore: 80, qualityComment: '有据。', personalComment: '接上你的问题。' }), {
    stance: 'assist', basis: 'recommended', qualityComment: '有据。', personalComment: '接上你的问题。',
  })
  assert.deepEqual(readingDirectionOf({ recommended: false }), { stance: 'assist', basis: 'fit' }, '旧推荐没有内容质量分时按正常帮读处理')
  assert.equal(readingDirectionOf(undefined), null)
})

test('阅读方向进入分段、逐段、总体判断和全文合并四处提示词', () => {
  const source = { title: '演示', text, scope: '整个视频', units: readingUnits(text) }
  const critical = readingDirectionOf({ recommended: false, qualityScore: 20, qualityComment: '只有结论没有证据', personalComment: '不适合你' })
  const recommended = readingDirectionOf({ recommended: true, qualityScore: 80, qualityComment: '例子清楚', personalComment: '能接上你每天少等多久的问题' })
  const fit = readingDirectionOf({ recommended: false, qualityScore: 70, qualityComment: '内容还行但离你的问题远', personalComment: '不适合你，可以跳过' })

  const seg = direction => segmentPromptOf({ source, videoDecision: VIDEO_DECISION_PROMPT, purpose: '', direction })
  assert.match(seg(critical), /这次深读的主线是替读者找出真正的问题/)
  assert.match(seg(critical), /原文看不出来的如实说没看到/)
  assert.match(seg(critical), /只有结论没有证据/)
  assert.doesNotMatch(seg(critical), /不适合你/)
  assert.match(seg(recommended), /这次全心全意帮读者读懂、用起来/)
  assert.match(seg(recommended), /能接上你每天少等多久的问题/)
  assert.match(seg(fit), /不沿用“对你而言”的适配判断/)
  assert.doesNotMatch(seg(fit), /内容还行但离|可以跳过/)
  assert.doesNotMatch(seg(null), /本次阅读方向/)
  const deepSeg = segmentPromptOf({ source, videoDecision: VIDEO_DECISION_PROMPT, purpose: '', direction: critical, deepReading: true })
  assert.match(deepSeg, /这是一次深度带读/)
  assert.match(deepSeg, /不能输出 report/)
  assert.equal(deepSeg.includes('一段交代'), false, '深度带读不再提供 report 的输出格式')

  const bite = { text, claim: '备菜反而增加总耗时', from: 1, to: 2 }
  const bitePrompt = (direction, deepReading = false) => buildBitePrompt({ bite, budget: { title: 20, sourceChars: text.length }, overall: '', structure: '', sourceTitle: '演示',
    readerProfile: '', intent: '', direction, deepReading, history: [], verification: [], sources: [], citations: [], video: true })
  assert.match(bitePrompt(critical), /本次阅读方向[\s\S]*只有结论没有证据/)
  assert.match(bitePrompt(recommended), /这次全心全意帮读者读懂、用起来/)
  assert.match(bitePrompt(fit), /不沿用“对你而言”的适配判断/)
  assert.doesNotMatch(bitePrompt(null), /本次阅读方向/)
  const deepBite = bitePrompt(critical, true)
  for (const direction of [critical, recommended, fit]) {
    const prompt = bitePrompt(direction, true)
    assert.match(prompt, /先走通，再评判/, '三种方向都先完整走通作者逻辑')
    assert.match(prompt, /你要自己判断他面向的是哪类观众/)
    assert.match(prompt, /不因为本段没从头证明就算漏洞/)
    assert.match(prompt, /“默认前提”只是不要求他重讲，不等于这个前提就是对的/)
    assert.match(prompt, /不论他之前有没有讲过、是不是“大家都懂”，都要明确指出来/)
    assert.match(prompt, /之前讲过的错误前提不能当挡箭牌/)
    assert.match(prompt, /不要求口播评论像论文一样逐句给证据/)
    assert.match(prompt, /好的和坏的都要落到这一段的具体内容上/)
    assert.match(prompt, /不能只挑毛病，也不能只复述、不评价/)
    assert.match(prompt, /正文或往期里确实说过的、这类观众本来就知道的常识、还是你为了让论证走通替他补的假设/)
    assert.match(prompt, /得补一个比他的结论还强、还离谱的前提，就别硬补/)
    assert.match(prompt, /推理顺畅也救不了错前提/)
    assert.match(prompt, /拿不准就直说拿不准，不硬下结论，也不贴“属观点型／部分站得住”这种评审标签/)
    assert.match(prompt, /事实、作者的主张和你自己的推断要分清/)
    assert.match(prompt, /【读起来要像跟人讲话】/)
    assert.match(prompt, /正文要分段/)
    assert.match(prompt, /不要用逗号、分号把好几层意思串成一大句/)
    assert.match(prompt, /同一段里加粗最多两处/)
    assert.match(prompt, /不要每段都套同一个开场/)
    assert.match(prompt, /写得顺不等于少说/)
  }
  assert.match(deepBite, /写一份深度带读中的一个部分/)
  assert.match(deepBite, /kind 固定写 deep/)
  assert.match(deepBite, /不判断要不要亲读/)
  assert.match(deepBite, /绝不要超过 \d+ 字/)
  assert.match(deepBite, /只有结论没有证据/)
  assert.doesNotMatch(deepBite, /pass 目标一句约四十字|带过（pass）|通常一两句/)
  assert.doesNotMatch(bitePrompt(fit, true), /内容还行但离|可以跳过/)
  assert.doesNotMatch(bitePrompt(critical), /写一份深度带读中的一个部分/)

  const reportPrompt = direction => buildVideoReportPrompt({ source, partText: text, plan: { evidence: [], limits: [] }, purpose: '',
    prepared: { reports: [] }, direction })
  assert.match(reportPrompt(critical), /用第一句直接点出这支视频真正站得住的问题/)
  assert.match(reportPrompt(recommended), /从字幕里选出最值得他带走的一处判断/)
  assert.match(reportPrompt(fit), /不沿用“对你而言”的适配判断/)
  assert.doesNotMatch(reportPrompt(null), /用第一句直接点出这支视频真正站得住的问题/)

  const summary = [{ kind: 'pass', body: '主题是先备菜后省时。' }, { kind: 'pass', body: '但算上备菜与整理，总耗时增加。' }]
  const summaryPrompt = direction => buildWholeSummaryPrompt({ source, purpose: '', ordered: summary, reports: [], direction })
  assert.match(summaryPrompt(critical), /不要把问题合并成泛泛的中性摘要/)
  assert.match(summaryPrompt(recommended), /按上面的方向保留对读者最有用的那一处判断/)
  assert.doesNotMatch(summaryPrompt(null), /这是全文合并/)
})

test('深度带读只收 deep 段，并按本段原文的 85% 拦住超长正文', () => {
  const source = '甲'.repeat(100) + '。'
  const bite = { from: 1, to: 1, text: source, claim: '甲' }
  const budget = { sourceChars: 100, title: 30, reason: 36 }
  const base = { bite, number: 1, sources: [], discussions: [], budget, deepReading: true }
  const reply = body => JSON.stringify({ kind: 'deep', title: '标题', body, highlights: [], usedDiscussionIds: [] })
  assert.equal(validateReadingBite(reply('讲清楚这一块。'), base).kind, 'deep')
  assert.equal(validateReadingBite(reply('字'.repeat(85)), base).body.length, 85)
  assert.throws(() => validateReadingBite(reply('字'.repeat(86)), base), /超过本段上限 85 字/)
  assert.throws(() => validateReadingBite(JSON.stringify({ kind: 'pass', title: '标题', body: '短' }), base), /没有给出 deep/)
  assert.throws(() => validateReadingBite(reply('字'.repeat(26)), { ...base, deepReading: false }), /没有给出 pass\/read/)
  assert.equal(validateReadingBite(JSON.stringify({ kind: 'pass', title: '标题', body: '短' }), { ...base, deepReading: false }).kind, 'pass')
})

test('推荐结论随深读进入两条执行路径，固定逐段讲并写进结果元信息', async () => {
  const sectionReply = (kind, prompt) => {
    if (kind === '代读分段') return plan
    if (kind === '代读段落观点') {
      const title = prompt.includes('"claim":"整周"') ? '整周' : '工作日'
      return { kind: 'deep', title, body: title + '讲清了。', usedDiscussionIds: [] }
    }
    throw Error('深度带读不该调用：' + kind)
  }
  const criticalRecommendation = { recommended: false, qualityScore: 20, personalScore: 80,
    qualityComment: '只有结论没有证据', personalComment: '不适合你' }
  const critical = await compare(sectionReply, '', criticalRecommendation)
  assert.deepEqual(critical.meta.direction, { stance: 'critical', basis: 'quality', qualityComment: '只有结论没有证据' })
  assert.equal(critical.meta.mode, 'guided')
  assert.equal(critical.meta.deepReading, true)
  assert.equal(critical.meta.sections.length, 2, '全段带过也不合成一句全文概括')
  assert.equal(critical.calls.length, 3, '一次分段 + 两次逐段写，没有总体判断和全文概括')
  assert.ok(critical.calls.every(c => c.prompt.includes('本次阅读方向') && c.prompt.includes('只有结论没有证据')))
  assert.ok(critical.calls.every(c => c.prompt.includes('深度带读') && !c.prompt.includes('不适合你')))
  assert.ok(critical.calls.every(c => !c.prompt.includes('一段交代')))

  const recommended = await compare(sectionReply, '', { recommended: true, qualityScore: 80, personalScore: 70,
    qualityComment: '例子清楚', personalComment: '能接上你每天少等多久的问题' })
  assert.deepEqual(recommended.meta.direction, { stance: 'assist', basis: 'recommended', qualityComment: '例子清楚', personalComment: '能接上你每天少等多久的问题' })
  assert.equal(recommended.meta.mode, 'guided')
  assert.equal(recommended.meta.deepReading, true)
  assert.equal(recommended.meta.sections.length, 2)
  assert.equal(recommended.calls.length, 3)
  assert.ok(recommended.calls.every(c => c.prompt.includes('这次全心全意帮读者读懂、用起来') && c.prompt.includes('能接上你每天少等多久的问题')))
  assert.ok(recommended.calls.every(c => c.prompt.includes('深度带读')))
})

test('深度带读不接受 report 回包：第一次要求重分，第二次退成单块逐段', () => {
  const source = { text, units: readingUnits(text), scope: '整个视频', title: '演示' }
  const report = { mode: 'report', claim: '备菜反而更慢', reason: '只有结论', evidence: [1], limits: [] }
  assert.throws(() => videoReadingPlan(report, source, { deepReading: true, attempt: 0 }), /不能选 report/)
  const fallback = videoReadingPlan(report, source, { deepReading: true, attempt: 1 })
  assert.equal(fallback.mode, 'guided')
  assert.equal(fallback.parts.length, 1)
  assert.equal(fallback.parts[0].claim, '备菜反而更慢')
  assert.equal(videoReadingPlan(report, source).mode, 'report', '普通视频代读原有的 report 选项不变')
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
