import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { investigateReader } from '../lib/reader-investigation.js'
import { READER_ASPECTS } from '../lib/reader-index.js'
import { READER_GROUPS, readerOverview } from '../lib/reader-overview.js'

const call = (id, name, args) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify({ purpose: '查证本次提问中仍缺的依据', ...args }) },
})
const search = (id, topic, extra = {}, aspect = 'interests') =>
  call(id, 'search_' + aspect, { question: '读者为什么关心' + topic + '？', ...extra })
const read = (id, ...refs) => call(id, 'read_reader_evidence', { refs })
const use = (...calls) => ({ role: 'assistant', content: null, tool_calls: calls })
const reply = content => ({ role: 'assistant', content })
const match = (nodeId, closedAt, ref = 1) => ({
  nodeId, closedAt, aspectLabel: '关心什么', source: 'user', certainty: 'direct',
  matchedText: '线索' + nodeId, evidence: [{ kind: 'question', ref: String(ref) }],
})
const options = (responses, overrides = {}) => ({
  task: '独立调查', input: '一本书',
  search: async () => [match('A', 20)],
  questionAt: () => '原始提问',
  complete: async () => {
    assert.ok(responses.length, '模型调用次数超出预期')
    return responses.shift()
  },
  ...overrides,
})

test('模型只收任务与输入，能根据查到的材料选新方面并回看提问，答案不经过二次润色', async () => {
  const calls = []
  let forwardedReasoning = false
  const answer = '  可能想接着追问“原始提问”[R1]。\n'
  const result = await investigateReader(options([], {
    async complete({ system, messages, tools, toolChoice }) {
      assert.match(system, /独立调查/)
      assert.equal(toolChoice, 'auto')
      assert.deepEqual(tools.map(t => t.function.name), [
        'overview_reality', 'overview_concerns', 'overview_understanding', 'overview_reading',
        ...READER_ASPECTS.map(a => 'search_' + a.id),
        ...(messages.length > 1 ? ['read_reader_evidence'] : []),
      ])
      for (const { function: fn } of tools.slice(0, 13)) {
        assert.equal(fn.parameters.additionalProperties, false)
        if (fn.name.startsWith('overview_')) {
          assert.deepEqual(fn.parameters.required, ['purpose'])
          assert.deepEqual(Object.keys(fn.parameters.properties), ['question', 'purpose', 'after', 'before'])
        } else {
          assert.deepEqual(fn.parameters.required, ['question', 'purpose'])
          assert.deepEqual(Object.keys(fn.parameters.properties), ['question', 'purpose', 'limit', 'after', 'before', 'keywords'])
        }
      }
      if (messages.some(message => message.reasoning_content === '先判断缺口，再选择入口。')) forwardedReasoning = true
      const last = messages.at(-1)
      if (messages.length === 1) {
        assert.deepEqual(messages, [{ role: 'user', content: '一本书' }])
        const response = use(search('one', '问题'))
        response.reasoning_content = '先判断缺口，再选择入口。'
        return response
      }
      const result = JSON.parse(last.content)
      if (last.tool_call_id === 'one') {
        assert.equal(result.hits[0].summary, '线索A')
        return use(search('two', result.hits[0].summary, {}, 'current_goals'))
      }
      if (last.tool_call_id === 'two') return use(read('three', ...result.hits[0].refs))
      assert.equal(last.tool_call_id, 'three')
      assert.equal(result.questions[0].text, '原始提问')
      return reply(answer)
    },
    search: async (query, { aspects }) => {
      calls.push([query, aspects])
      return [match('A', 20)]
    },
  }))
  assert.equal(result.answer, answer)
  assert.equal(result.rounds, 4)
  assert.deepEqual(result.trace.map(t => t.callId), ['one', 'two', 'three'])
  assert.deepEqual(calls, [['读者为什么关心问题？', ['interests']], ['读者为什么关心线索A？', ['current_goals']]])
  assert.equal(forwardedReasoning, true)
  assert.equal(result.reasoning[0].text, '先判断缺口，再选择入口。')
})

test('估算收口日期通过 hits 和核对原话一路带到模型，模型能看见 closedAtEstimated', async () => {
  const result = await investigateReader(options([
    use(search('a', '估算日期')),
    use(read('b', 'R1')),
    reply('按估算的这个日期，只能说明材料归在此处，不能断定当天发生了什么 [R1]。'),
  ], {
    search: async () => [{ ...match('A', 20), closedAtEstimated: true }],
  }))
  assert.equal(result.trace[0].result.hits[0].closedAtEstimated, true)
  assert.equal(result.trace[1].result.questions[0].closedAtEstimated, true)
  assert.equal(result.answer, '按估算的这个日期，只能说明材料归在此处，不能断定当天发生了什么 [R1]。')
})

test('同轮多个查询独立返回。先取最相关的，再按收口时间排序，未知置后，重复提问共用编号', async () => {
  const result = await investigateReader(options([
    use(search('a', '甲', { limit: 3 }), search('b', '乙', { limit: 1 })),
    use(read('c', 'R1', 'R3', 'R900')), reply('可能如此 “问题A-1”[R1]'),
  ], {
    search: async () => [{ ...match('ai', 2), source: 'assistant' }, match('A', undefined), match('B', 20), match('C', 10), match('D', 1)],
    questionAt: (n, ref) => '问题' + n + '-' + ref,
  }))
  const [a, b, c] = result.trace
  assert.deepEqual(a.result.hits.map(h => h.nodeId), ['C', 'B', 'A'])
  assert.deepEqual(b.result.hits.map(h => h.refs), [['R1']])
  assert.equal(c.result.questions[0].text, '问题A-1')
  assert.equal(c.result.questions[1].text, '问题C-1')
  assert.ok(c.result.questions[2].error)
})

test('不允许只靠书名、检索摘要、旧调查编号或不存在的提问交付判断', async () => {
  const claim = reply('像是这样 “原始提问”[R1]')
  await assert.rejects(investigateReader(options([claim, claim])), /未检索/)
  await assert.rejects(investigateReader(options([use(search('a', '甲')), claim, claim])), /未引用/)
  await assert.rejects(investigateReader(options([
    use(search('a', '一')), use(read('b', 'R1')), claim, claim,
  ], { questionAt: () => '' })), /未引用/)
  const invalid = reply('有依据 “原始提问”[R1] 还有 “原始提问”[R99]')
  await assert.rejects(investigateReader(options([
    use(search('a', '一')), use(read('b', 'R1')), invalid, invalid,
  ])), /未引用/)
})

test('无结果时允许依据不足，工具格式错可纠正，不执行白名单以外的工具', async () => {
  const broken = search('x', '甲')
  broken.function.arguments = '{'
  let attempts = 0
  const result = await investigateReader(options([
    use(broken, search('y', '乙', { aspects: ['unknown'] }), search('z', '丙', { limit: 99 }),
      call('w', 'nonexistent', {}), search('u', '', { question: '   ' })),
    use(search('a', '最后一次')), reply('依据不足，缺少相应讨论。'),
  ], {
    search: async () => { attempts++; return [] },
  }))
  assert.equal(attempts, 1)
  assert.ok(result.trace.slice(0, 5).every(e => e.result.error))
  assert.deepEqual(result.trace.at(-1).result.hits, [])
  assert.match(result.answer, /^依据不足/)
})

test('次数耗尽后停止工具，异常或取消不被掩盖成依据不足', async () => {
  let n = 0
  const result = await investigateReader(options([], {
    maxCalls: 2,
    complete: async ({ toolChoice }) => {
      n++
      return toolChoice === 'none' ? reply('依据不足') : use(search('c' + n, '甲'))
    },
  }))
  assert.equal(result.rounds, 3)
  assert.equal(result.trace.length, 2)
  await assert.rejects(investigateReader(options([use(search('a', '甲'))], {
    search: async () => { throw Error('检索模型异常') },
  })), /检索模型异常/)
  await assert.rejects(investigateReader(options([], { signal: AbortSignal.abort() })))
})

test('自由聊天口吻下，查过却对不上原话可以说没找到；严格调查仍要求依据不足', async () => {
  const natural = '我翻了下旧讨论，没找到能对上的原话，就不替你编了。'
  const result = await investigateReader(options([
    use(search('a', '甲')), reply(natural),
  ], { conversational: true, search: async () => [] }))
  assert.equal(result.answer, natural)
  await assert.rejects(investigateReader(options([
    use(search('b', '乙')), reply(natural), reply(natural),
  ], { search: async () => [] })), /没有引用/)
})

test('自由聊天里多查了资料也不逼着引用：通用建议不误判失败，严格调查任务仍要引用', async () => {
  const advice = '今晚就把手机放到卧室外充电，人先躺下。'
  const result = await investigateReader(options([
    use(search('a', '甲')), reply(advice),
  ], { conversational: true, search: async () => [] }))
  assert.equal(result.answer, advice)
  await assert.rejects(investigateReader(options([
    use(search('b', '乙')), reply('你喜欢找反例'), reply('你喜欢找反例'),
  ], { search: async () => [] })), /没有引用/)
})

test('两次调查的材料编号不能串用', async () => {
  const first = await investigateReader(options([use(search('1', '甲')), use(read('2', 'R1')), reply('“原始提问”[R1]')]))
  assert.ok(first.trace[1].result.questions[0].text)
  const next = await investigateReader(options([use(read('3', 'R1')), use(search('4', '乙')), reply('依据不足')]))
  assert.equal(next.trace[0].result.error, '未知工具')
})

test('已删除的全库入口、强改方面、关键词串和概览的未知参数均不能发起搜索', async () => {
  const attempts = []
  const result = await investigateReader(options([
    use(call('old', 'search_reader_index', { query: '明清 城市 社会组织 商人 自治' }),
      call('wrong', 'search_interests', { question: '苏州 工商业 行会 公所 商人团体' }),
      call('override', 'search_interests', { question: '读者在意什么？', aspects: ['values'] }),
      call('global', 'overview_concerns', { query: '苏州' }),
      call('book', 'search_interests', { question: '苏州有哪些工商业团体？' }),
      call('words', 'search_interests', { question: '读者 是否 苏州 工商业 行会 商人团体' }),
      call('early', 'read_reader_evidence', { refs: ['R1'] })),
    use(call('valid', 'search_interests', { question: '读者曾经关心哪些组织问题？' })),
    reply('依据不足'),
  ], {
    search: async (q, opts) => { attempts.push([q, opts]); return [] },
    overview: () => assert.fail('概览不允许未知参数'),
  }))
  assert.ok(result.trace.slice(0, 7).every(e => e.result.error))
  assert.deepEqual(attempts, [['读者曾经关心哪些组织问题？', { aspects: ['interests'] }]])
  const bad = use(call('invalid', 'search_values', { question: '明清 城市 社会组织 商人 自治' }))
  await assert.rejects(investigateReader(options([bad, reply('依据不足'), reply('依据不足')])), /尚未检索/)
})

test('同一问句从九个专项进入，每次只查该方面，不能扩大到全库', async () => {
  const scopes = []
  const result = await investigateReader(options([
    use(...READER_ASPECTS.map(a => call(a.id, 'search_' + a.id, { question: '用户过去怎样看社会制度？' }))),
    reply('依据不足'),
  ], {
    search: async (q, opts) => { scopes.push(opts.aspects); return [] },
  }))
  assert.deepEqual(scopes, READER_ASPECTS.map(a => [a.id]))
  assert.deepEqual(result.trace.map(t => t.result.aspect), READER_ASPECTS.map(a => a.label))
})

test('专项把收口时间与关键词传给检索；概览只按时间筛，不收关键词', async () => {
  const filters = { after: '2026-09-01', before: '2026-12-31', keywords: ['工业园区', '讨薪'] }
  const searchOpts = []
  const overviewOpts = []
  await investigateReader(options([
    use(search('s', '工业园区', { ...filters, limit: 30 }), call('o', 'overview_concerns', { question: '读者关心工业园区和讨薪吗？', after: filters.after, before: filters.before })),
    reply('依据不足'),
  ], {
    search: async (q, opts) => { searchOpts.push(opts); return [] },
    overview: async (group, opts) => { overviewOpts.push(opts); return [] },
  }))
  assert.deepEqual(searchOpts, [{ aspects: ['interests'], ...filters }])
  assert.equal(overviewOpts.length, 1)
  assert.equal(overviewOpts[0].question, '读者关心工业园区和讨薪吗？')
  assert.equal(overviewOpts[0].after, filters.after)
  assert.equal(overviewOpts[0].before, filters.before)
  assert.equal(overviewOpts[0].keywords, undefined)
})

test('概览按收口时间统计范围内材料，不再用关键词做硬筛', async () => {
  const entry = text => [{ text, source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1' }] }]
  const index = { nodes: [
    { nodeId: 'old', closedAt: new Date(2026, 7, 31, 12).getTime(), aspects: { interests: entry('旧工业园区'), values: entry('旧在意') } },
    { nodeId: 'new', closedAt: new Date(2026, 9, 1, 12).getTime(), aspects: { interests: entry('新工业园区'), values: entry('新价值观') } },
  ] }
  const calls = []
  const sections = await readerOverview(index, READER_GROUPS.find(g => g.id === 'concerns'), {
    question: '读者关心工业园区吗？', after: '2026-09-01', keywords: ['根本不存在的词'],
    search: async (q, opts) => { calls.push(opts); return [] },
  })
  assert.deepEqual(calls, [{ aspects: ['interests'], after: '2026-09-01' }, { aspects: ['values'], after: '2026-09-01' }])
  const interests = sections.find(s => s.aspect === '关心什么')
  assert.equal(interests.nodes, 1)
  assert.equal(interests.undated, 0)
  assert.equal(sections.find(s => s.aspect === '在意什么').nodes, 1)
})

test('收口时间格式不合法时由参数校验挡下，不发起检索', async () => {
  const attempts = []
  const bad = search('bad', '工业园区', { after: '2026-02-30' })
  const ok = search('ok', '工业园区')
  const result = await investigateReader(options([use(bad, ok), reply('依据不足')], {
    search: async (q, opts) => { attempts.push([q, opts]); return [] },
  }))
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0][0], '读者为什么关心工业园区？')
  assert.deepEqual(attempts[0][1], { aspects: ['interests'] })
  assert.match(result.trace[0].result.error, /after 不是有效日期/)
  assert.equal(result.trace[1].result.error, undefined)
})

const material = (text, source = 'user', certainty = 'direct') => ({
  text, source, certainty, evidence: [{ kind: 'question', ref: 1 }],
})

test('查询之前整批公布模型声明的目的，试验只检索各方面的模拟正文，原话须另行核实', async () => {
  const analysis = { summary: '统治与手段', questions: ['统治者如何争取支持？'] }
  const question = '读者如何看待争取支持的手段？'
  const indexTexts = { interests: '用户关心统治者如何争取民众支持。', values: '用户在意争取支持时是否尊重民众。' }
  const indexText = '用户带着对政治手段的疑问读历史。'
  const purpose = '对照读者追问的机制和评判手段的标准。'
  const batch = use(
    call('a', 'overview_concerns', { question, focus: 1, purpose, indexTexts }),
    call('b', 'search_reading_intent', { question, focus: 1, indexText, purpose: '查这种疑问有没有直接影响读者选书。' }),
  )
  batch.reasoning_content = '先比较作品问题和读者材料，再决定是否核对原话。'
  const sequence = []
  const publicBatches = []
  const reasoning = []
  const result = await investigateReader(options([
    batch, use(read('c', 'R1')), reply('“原始提问”[R1]'),
  ], {
    analysis, indexTrial: true,
    onChoices: event => {
      publicBatches.push(event)
      sequence.push(event.choices.map(c => c.callId))
    },
    onReasoning: event => reasoning.push(event),
    onCall: event => sequence.push(event.callId),
    overview: (group, opts) => readerOverview({ nodes: [] }, group, opts),
    search: async (text, { aspects }) => {
      sequence.push([text, aspects])
      return [{ ...match('one', 10), aspect: aspects[0] }]
    },
  }))
  assert.deepEqual(sequence, [
    ['a', 'b'], [indexTexts.interests, ['interests']], [indexTexts.values, ['values']], 'a',
    [indexText, ['reading_intent']], 'b', ['c'], 'c',
  ])
  assert.equal(publicBatches[0].round, 2)
  assert.equal(publicBatches[0].choices[0].purpose, purpose)
  assert.equal(result.trace[0].args.purpose, purpose)
  assert.deepEqual(result.trace[0].searchTexts, indexTexts)
  assert.equal(result.trace[0].searchText, undefined)
  assert.equal(result.trace[1].searchText, indexText)
  assert.equal(result.trace[0].focusQuestion, analysis.questions[0])
  assert.equal(reasoning[0].text, batch.reasoning_content)
  assert.deepEqual(reasoning[0].toolCalls, ['overview_concerns', 'search_reading_intent'])
  assert.doesNotMatch(JSON.stringify(result.trace.map(t => t.result)), /如何争取民众支持|是否尊重民众/)
})

test('试验拒绝丢失选择理由、问句冒充材料、大类缺项或串用同一条以及越过方面', async () => {
  const question = '用户关注什么样的政治制度？'
  const indexText = '用户关心政治制度如何变化。'
  const probe = fields => call('g' + ++id, 'overview_concerns', { question, ...fields })
  let id = 0
  const result = await investigateReader(options([
    use(search('no-purpose', '制度', { purpose: undefined, indexText }),
      search('blank', '制度', { purpose: '     ', indexText }),
      search('bad', '制度', { indexText: question }),
      search('none', '制度'),
      probe({}), probe({ indexTexts: { interests: indexText } }),
      probe({ indexTexts: { interests: indexText, values: indexText } }),
      probe({ indexTexts: { interests: indexText, values: '用户在意制度是否真正公平。', current_goals: indexText } })),
    use(search('ok', '制度', { indexText })), reply('依据不足'),
  ], {
    indexTrial: true, overview: () => assert.fail('无效参数不应触发概览'),
    search: async q => { assert.equal(q, indexText); return [] },
  }))
  assert.ok(result.trace.slice(0, 8).every(t => t.result.error && !t.searchText && !t.searchTexts))
  assert.equal(result.trace.at(-1).searchText, indexText)
})

test('只在原话中出现的片段才能引用，模拟的读者描述不能用作证据', async () => {
  const indexText = '用户关心政治制度如何变化。'
  const bad = reply('“' + indexText + '”[R1]')
  await assert.rejects(investigateReader(options([
    use(search('a', '制度', { indexText })), use(read('b', 'R1')), bad, bad,
  ], { indexTrial: true })), /原话中找不到/)
})

test('同一句读者问句随作品问题而变，概览分方面检索，先选相关节点再按时间交付', async () => {
  const analysis = { summary: '两个问题', questions: ['君主如何回应挑战者？', '君主如何面对使用暴力的代价？'] }
  const question = '读者在意的是效果还是代价？'
  const scope = (focus, extra) => call('g' + focus, 'overview_concerns', { question, focus, ...extra })
  const index = { nodes: Array.from({ length: 9 }, (_, i) => ({
    nodeId: String(i), closedAt: i || undefined,
    aspects: { interests: [material('记录' + i)], values: [material('判断' + i)] },
  })) }
  const searches = []
  const result = await investigateReader(options([
    use(call('empty', 'overview_concerns', {}), call('no-q', 'overview_concerns', { focus: 1 }),
      call('no-f', 'search_interests', { question }), scope(0), scope(3), scope(1, { question: '君主 权力 武力 代价' }),
      call('wrong', 'search_interests', { focus: 2, question, aspects: ['values'] })),
    use(scope(2), call('specific', 'search_interests', { question, focus: 1 })),
    use(read('read', 'R1')), reply('“原始提问”[R1]'),
  ], {
    analysis, overview: (group, opts) => readerOverview(index, group, opts),
    search: async (q, { aspects }) => {
      searches.push([q, aspects])
      const hit = i => ({ ...match(String(i), i || undefined), aspect: 'interests' })
      if (aspects[0] === 'values') return []
      if (q.startsWith(analysis.questions[0])) return [hit(1)]
      return [{ ...hit(1), source: 'assistant' }, { ...hit(2), evidence: [] }, { ...hit(3), aspect: 'values' },
        ...[8, 8, 7, 0, 5, 4, 6, 1].map(hit)]
    },
  }))
  assert.ok(result.trace.slice(0, 7).every(t => t.result.error && !t.searchText))
  const [overview, single] = result.trace.slice(7)
  assert.equal(overview.focusQuestion, analysis.questions[1])
  assert.equal(single.focusQuestion, analysis.questions[0])
  const [first, second] = analysis.questions.map(q => q + '\n' + question)
  assert.deepEqual(searches, [[second, ['interests']], [second, ['values']], [first, ['interests']]])
  assert.equal(overview.searchText, second)
  assert.equal(single.searchText, first)
  assert.deepEqual(overview.result.sections[0].hits.map(h => h.nodeId), ['4', '5', '6', '7', '8', '0'])
  assert.deepEqual(overview.result.sections[1], { aspect: '在意什么', nodes: 9, undated: 1, hits: [] })
  assert.deepEqual(single.result.hits.map(h => h.nodeId), ['1'])
})

test('通用任务也可带具体问句查大类，限定在该类下各方面，不附加作品内容', async () => {
  const searches = []
  const question = '读者关心什么样的社会制度？'
  const result = await investigateReader(options([
    use(call('a', 'overview_concerns', { question })), reply('依据不足'),
  ], {
    overview: (group, opts) => readerOverview({ nodes: [] }, group, opts),
    search: async (q, opts) => { searches.push([q, opts.aspects]); return [] },
  }))
  assert.deepEqual(searches, [[question, ['interests']], [question, ['values']]])
  assert.equal(result.trace[0].round, 1)
  assert.equal(result.trace[0].searchText, question)
  assert.equal(result.trace[0].focusQuestion, undefined)
})

test('通用任务不限定主题时四个概览各自摘录，概览和专项可回看同一条提问', async () => {
  const index = { nodes: [{
    nodeId: 'A', closedAt: 20,
    aspects: Object.fromEntries(READER_ASPECTS.map(a => [a.id, [material(a.label)]])),
  }] }
  const scopes = []
  const result = await investigateReader(options([
    use(...READER_GROUPS.map(g => call(g.id, 'overview_' + g.id, {}))),
    use(search('focus', '问题')), use(read('check', 'R1')), reply('“原始提问”[R1]'),
  ], {
    overview: group => readerOverview(index, group),
    search: async (q, opts) => { scopes.push(opts.aspects); return [match('A', 20)] },
  }))
  assert.deepEqual(scopes, [['interests']])
  const sections = result.trace.slice(0, 4).map(t => t.result.sections)
  assert.deepEqual(sections.map(ss => ss.map(s => s.aspect)), [
    ['经历与处境', '近况与目标'], ['关心什么', '在意什么'],
    ['知识与经验', '目前的看法', '思考进展', '思考方式'], ['阅读经历与意图'],
  ])
  for (const section of sections.flat()) {
    assert.equal(section.nodes, 1)
    assert.equal(section.hits[0].summary, section.aspect)
    assert.deepEqual(section.hits[0].refs, ['R1'])
  }
  assert.deepEqual(result.trace[4].result.hits[0].refs, ['R1'])
  assert.equal(result.trace[5].result.questions[0].text, '原始提问')
})

test('不限定主题的概览按节点去重并跨时期摘录，缺时间的单列，保留空方面，排除助手和没有提问依据的材料', async () => {
  const nodes = Array.from({ length: 10 }, (_, i) => ({
    nodeId: 'n' + i, closedAt: i + 1,
    aspects: { interests: [material('猜测', 'inference'), material('原话' + i), material('助手', 'assistant')] },
  })).reverse()
  nodes.push({ nodeId: '无日期', aspects: { interests: [material('没有日期')] } },
    { nodeId: '助手', aspects: { interests: [material('助手', 'assistant')], values: [{ text: '没有提问依据' }] } })
  const [interests, values] = await readerOverview({ nodes }, READER_GROUPS.find(g => g.id === 'concerns'))
  assert.equal(interests.nodes, 11)
  assert.equal(interests.undated, 1)
  assert.deepEqual(interests.sample.map(r => r.matchedText), ['原话1', '原话3', '原话5', '原话7', '原话9', '没有日期'])
  assert.deepEqual(values, { aspect: '在意什么', nodes: 0, undated: 0, sample: [] })
})

test('编号正确仍需逐字核对，书摘、摘要和用户提问不可互换', async () => {
  for (const text of ['书中原句', '摘要的说法', '这是谁说的']) {
    const invalid = reply('“' + text + '”[R1]')
    await assert.rejects(investigateReader(options([
      use(search('a', '问题')), use(read('b', 'R1')), invalid, invalid,
    ], { questionAt: () => '[引用]《某书》\n> "书中原句"\n\n这是谁写的' })), /未引用/)
  }
})

test('引用示例优先给完整的短提问，较长提问按句界选取，整段过长不截取半句话', async () => {
  const q = '我想知道一个人把这个概念用在陌生的例子里时会怎么解释？'
  const long = '很长的句子'.repeat(12)
  const original = [q, long + '。' + q, long]
  const result = await investigateReader(options([
    use(search('one', '例子')), use(read('two', 'R1', 'R2', 'R3')), reply('“' + q + '”[R1]'),
  ], {
    search: async () => original.map((_, i) => match('A', 1, i + 1)),
    questionAt: (_, ref) => original[ref - 1],
  }))
  const questions = result.trace[1].result.questions
  assert.equal(questions[0].citationExample, '“' + q + '”[R1]')
  assert.equal(questions[1].citationExample, '“' + q.slice(0, -1) + '”[R2]')
  assert.equal(questions[2].citationExample, undefined)
  assert.deepEqual(questions.map(x => x.text), original)
})

test('引用错误只给一次具体纠正机会，最终保留模型修正后的原文', async () => {
  const responses = [use(search('a', '问题')), use(read('b', 'R1')), reply('“错配的内容”[R1]')]
  const result = await investigateReader(options([], {
    complete: async ({ messages }) => {
      if (responses.length) return responses.shift()
      assert.match(messages.at(-1).content, /R1 的原话中找不到/)
      assert.ok(messages.at(-1).content.includes('“原始提问”[R1]'))
      return reply('“原始提问”[R1]')
    },
  }))
  assert.equal(result.answer, '“原始提问”[R1]')
  assert.equal(result.rounds, 4)
})

test('真实引用编号可以只标出处，不要求把原话抄在编号前；编造或未读编号仍被拦', async () => {
  const result = await investigateReader(options([
    use(search('a', '问题')), use(read('b', 'R1')),
    reply('你之前问过原始问题，我按这点回答[R1]。'),
  ]))
  assert.equal(result.answer, '你之前问过原始问题，我按这点回答[R1]。')
  const untrusted = reply('没核对过却硬引[R99]')
  await assert.rejects(investigateReader(options([
    use(search('a', '问题')), untrusted, untrusted,
  ])), /未引用/)
})

test('关键词补漏不占主结果的 limit，附加材料仍交付', async () => {
  const primary = match('A', 20)
  const dropped = match('B', 10)
  const supplement = { ...match('C', 30), supplement: true }
  const result = await investigateReader(options([
    use(search('a', '问题', { limit: 1 })), reply('依据不足'),
  ], { search: async () => [primary, dropped, supplement] }))
  assert.deepEqual(result.trace[0].result.hits.map(h => h.nodeId), ['A', 'C'])
})

test('专项 limit 可以取 30，超过 30 参数无效且不发起搜索', async () => {
  const seen = []
  const ok = await investigateReader(options([
    use(search('a', '问题', { limit: 30 })), reply('依据不足'),
  ], { search: async (q, opts) => { seen.push(opts); return [] } }))
  assert.equal(ok.trace[0].result.error, undefined)
  assert.equal(seen.length, 1)
  const bad = await investigateReader(options([
    use(search('b', '问题', { limit: 31 })), use(search('c', '问题')), reply('依据不足'),
  ], { search: async (q, opts) => { seen.push(opts); return [] } }))
  assert.ok(bad.trace[0].result.error)
  assert.equal(bad.trace[1].result.error, undefined)
  assert.equal(seen.length, 2)
})


test('启用联网搜索时注入当前本地时间和网页规则；搜索抛错只作为工具失败返回，仍可如实作答', async () => {
  const systems = []
  const result = await investigateReader(options([], {
    task: '自由聊天', input: '今天有什么新闻？', conversational: true, allowDirect: true,
    webSearch: async () => { throw Error('连接超时') },
    now: () => new Date(2026, 11, 26, 13, 55),
    userTimestamp: new Date(2026, 11, 26, 13, 55).getTime(),
    async complete({ system, messages }) {
      systems.push(system)
      if (messages.length === 1) {
        assert.equal(messages[0].content, '[2026-12-26 13:55 周六] 今天有什么新闻？')
        return use(call('w1', 'web_search', { query: '今日新闻' }))
      }
      const last = JSON.parse(messages.at(-1).content)
      assert.equal(last.query, '今日新闻')
      assert.deepEqual(last.results, [])
      assert.match(last.error, /联网搜索失败：连接超时/)
      assert.match(last.note, /不等于事情没有发生或不存在/)
      return reply('这次没查到今天的新闻。')
    },
  }))
  assert.equal(result.answer, '这次没查到今天的新闻。')
  assert.equal(systems.length, 2)
  assert.match(systems[0], /当前本地时间：2026年12月26日 星期六 13:55（[^）]+）。/)
  assert.match(systems[0], /web_search 是联网搜索公开网页的工具/)
  assert.match(systems[0], /训练记忆里的日期和新闻已经过时/)
  assert.match(systems[0], /消息开头的方括号时间（例如 \[2026-12-25 23:50 周五\]）是这条消息发出时的本机本地时间/)
  assert.match(systems[0], /隔了一天不能当成连续刚说完/)
  assert.equal(result.trace[0].name, 'web_search')
  assert.equal(result.trace[0].label, '联网搜索')

  let plainSystem = ''
  await investigateReader(options([reply('直接回答')], {
    task: '独立调查', input: '一本书', allowDirect: true,
    async complete({ system }) { plainSystem = system; return reply('直接回答') },
  }))
  assert.doesNotMatch(plainSystem, /当前本地时间|web_search/)
})

function tinyEpub() {
  const name = Buffer.from('mimetype')
  const mime = Buffer.from('application/epub+zip')
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt32LE(mime.length, 18)
  header.writeUInt32LE(mime.length, 22)
  header.writeUInt16LE(name.length, 26)
  return Buffer.concat([header, name, mime])
}

test('自由聊天启用古腾堡工具：模型先查书目再下载，工具结果显示在 trace 且不冒充查过读者材料', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coread-gutenberg-agent-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const epub = tinyEpub()
  const fetched = []
  const gutenberg = {
    downloadDir: dir, retries: 0,
    async fetchImpl(url) {
      const href = String(url)
      fetched.push(href)
      if (href.startsWith('https://gutendex.com/books/?')) return Response.json({ count: 1, results: [{
        id: 1342, title: 'Pride and Prejudice', authors: [{ name: 'Austen, Jane' }], languages: ['en'], copyright: false,
        formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images' },
      }] })
      if (href === 'https://gutendex.com/books/1342/') return Response.json({ id: 1342, title: 'Pride and Prejudice', formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images' } })
      if (href === 'https://www.gutenberg.org/ebooks/1342.epub3.images') return new Response(epub, { status: 200 })
      throw Error('unexpected URL ' + href)
    },
  }
  let firstSystem = ''
  const result = await investigateReader(options([], {
    task: '自由聊天', input: '帮我找《傲慢与偏见》的英文电子书并下载', allowDirect: true, conversational: true, gutenberg,
    async complete({ system, messages, tools }) {
      if (messages.length === 1) {
        firstSystem = system
        assert.deepEqual(tools.map(tool => tool.function.name).slice(13), ['search_gutenberg_books', 'download_gutenberg_book'])
        assert.equal(tools.length, 15)
        return use(call('s1', 'search_gutenberg_books', { query: 'Pride and Prejudice', limit: 1 }))
      }
      const last = JSON.parse(messages.at(-1).content)
      if (messages.at(-1).tool_call_id === 's1') {
        assert.equal(last.books[0].id, 1342)
        assert.match(last.books[0].downloadUrls.epub, /^https:\/\/www\.gutenberg\.org\//)
        return use(call('d1', 'download_gutenberg_book', { bookId: 1342, format: 'epub' }))
      }
      assert.equal(messages.at(-1).tool_call_id, 'd1')
      assert.equal(last.ok, true)
      assert.equal(last.path, path.join(dir, 'gutenberg-1342.epub'))
      return reply('已经下载到下载文件夹了。')
    },
  }))
  assert.equal(result.answer, '已经下载到下载文件夹了。')
  assert.deepEqual(result.trace.map(t => [t.name, t.label]), [['search_gutenberg_books', '古腾堡找书'], ['download_gutenberg_book', '下载公版书']])
  assert.deepEqual(result.trace[1].result.downloadUrls, undefined)
  assert.equal(result.trace[1].result.verified, true)
  assert.match(firstSystem, /search_gutenberg_books 和 download_gutenberg_book 只查 Project Gutenberg/)
  assert.match(firstSystem, /只有用户明确要求下载，或已经从候选里选定某一本时/)
  assert.match(firstSystem, /不写 \[R1\] 这类原话编号/)
  assert.deepEqual(await fs.readFile(path.join(dir, 'gutenberg-1342.epub')), epub)
  assert.ok(fetched.includes('https://gutendex.com/books/1342/'))
})

test('只有查书下载、没查读者材料时，不会因为用过古腾堡工具就被当成查过读者证据', async () => {
  await assert.rejects(investigateReader(options([], {
    task: '独立调查', input: '找一本公版书', gutenberg: { retries: 0, fetchImpl: async () => Response.json({ count: 0, results: [] }) },
    async complete({ messages }) {
      if (messages.length === 1) return use(call('s1', 'search_gutenberg_books', { query: 'no such public domain title' }))
      return reply('古腾堡没找到。')
    },
  })), /未检索/)
})
