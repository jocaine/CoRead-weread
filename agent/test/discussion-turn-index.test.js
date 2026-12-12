import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { deriveTurnIndex, createTurnIndexCache } from '../lib/discussion-turn-index.js'
import { consolidateDiscussion } from '../lib/graph-consolidate.js'
import { groupExcerpts } from '../lib/discussion-text.js'
import { makeStackEntry } from '../lib/topic-stack.js'
import { readNodeReport } from '../lib/reading-node-agent.js'

const indexed = turns => JSON.stringify({ turns: turns.map((t, i) => ({ turnId: i + 1,
  questionPreview: '补全对象后的问题', answerSummary: '本轮助手解释了适用条件，尚无用户确认' })) })

test('检索改写结果随用户条目、问答配对及收口节点保存；AI小结不改原文', async () => {
  const entry = makeStackEntry({ userNote: '这是真的吗？', questionPreview: '前文的解释是否有依据' })
  const excerpts = groupExcerpts([entry, { role: 'assistant', content: '还需核实，不能确定。' }])
  assert.equal(excerpts[0].questionPreview, '前文的解释是否有依据')
  const graph = { nodes: [], edges: [] }
  await consolidateDiscussion(graph, { question: '解释的依据', excerpts }, { callLLM: async p =>
    p.includes('为收口讨论建立逐轮阅读索引') ? indexed(excerpts) : '{"descriptions":["核对解释依据"]}' })
  const e = graph.nodes[0].discussions[0].excerpts[0]
  assert.equal(e.q, entry.content)
  assert.equal(e.a, '还需核实，不能确定。')
  assert.equal(e.questionPreview, '前文的解释是否有依据', '复用既有缩影，模型返回的另一改写不能覆盖它')
  assert.match(e.answerSummary, /尚无用户确认/)
  assert.equal(e.turnIndexVersion, 1)
})

test('索引漏轮不落成完整索引；旧节点补建持久复用，相同请求合并，原文变化后失效', async () => {
  await assert.rejects(deriveTurnIndex([{ q: 'q', a: 'a' }], { callLLM: async () => '{"turns":[]}' }), /缺少轮次/)
  const dir = fs.mkdtempSync(path.resolve('test/scratch/turn-index-'))
  const file = path.join(dir, 'index.json')
  try {
    const ensure = createTurnIndexCache(file)
    const olderReader = createTurnIndexCache(file)
    const turns = [{ q: '原始问题', a: '原始回复', questionId: 1 }]
    let calls = 0
    const deps = { callLLM: async () => { calls++; await Promise.resolve(); return indexed(turns) } }
    const [a, b] = await Promise.all([ensure(turns, deps), ensure([{ ...turns[0], questionId: 9 }], deps)])
    assert.equal(calls, 1)
    await olderReader(turns, { callLLM: () => assert.fail('运行中的读取器应发现外部补建结果') })
    assert.equal(a[0].questionId, 1)
    assert.equal(b[0].questionId, 9, '复用小结不能串掉另一个节点的引用编号')
    const reloaded = await createTurnIndexCache(file)(turns, { callLLM: () => assert.fail('不应重复生成') })
    assert.equal(reloaded[0].q, turns[0].q)
    await ensure([{ ...turns[0], a: '纠正后的回复' }], deps)
    assert.equal(calls, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('节点看到命中材料与全部索引，先选相关轮，再读相邻回应；未读轮次不混入报告证据', async () => {
  const original = { id: 'node', discussions: [{ book: '书', exchanges: [
    { user: '问题一全文', assistant: '回复一全文', questionId: 1 },
    { user: '用户纠正全文', assistant: '回复二全文', questionId: 2 },
    { user: '无关问题全文', assistant: '无关回复全文', questionId: 3 },
  ] }] }
  const events = []
  let calls = 0
  const report = await readNodeReport({ original, candidate: { kid: 'K-1', sources: [], matchedMaterial: '命中的具体相关说法' },
    task: '查用户怎样理解', purpose: '理解本段', bite: { claim: '作者当前主张', text: '本段论证' },
    checkStop: () => {}, diagnostic: (kind, data) => events.push({ kind, data }),
    getIndex: async turns => turns.map((t, i) => ({ ...t, questionPreview: `问题缩影${i + 1}`, answerSummary: `回复小结${i + 1}` })),
    complete: async o => {
      calls++
      assert.match(o.messages[0].content, /命中的具体相关说法/)
      assert.match(o.messages[0].content, /问题缩影3/)
      assert.doesNotMatch(o.messages[0].content, /问题一全文|无关回复全文/)
      if (calls < 3) return { role: 'assistant', content: null, tool_calls: [{ id: `r${calls}`, type: 'function',
        function: { name: 'read_discussion_turns', arguments: JSON.stringify({ turnIds: [calls] }) } }] }
      const toolText = o.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
      assert.match(toolText, /问题一全文|用户纠正全文/)
      assert.doesNotMatch(toolText, /无关回复全文/)
      return '用户先有疑问 [提问:1]，后来明确纠正 [提问:2]；助手随后修改解释。未读第三轮不能认定用户后续接受 [提问:3]。'
    } })
  assert.deepEqual(report.questionIds, [1, 2])
  assert.doesNotMatch(report.report, /\[提问:3\]/)
  assert.equal(events.filter(e => e.kind === '代读节点读取问答').length, 2)
})

test('普通取料不能用目录直接交付；不存在的轮次不泄露原文，可明确拒绝', async () => {
  let calls = 0
  const report = await readNodeReport({ original: { id: 'A', discussions: [{ excerpts: [{ q: '秘密问题', a: '秘密回复' }] }] },
    candidate: { kid: 'K-1', matchedMaterial: '相关说法' }, task: '查旧例子', question: '当前问题',
    checkStop: () => {}, diagnostic: () => {},
    getIndex: async turns => turns.map(t => ({ ...t, questionPreview: '问题缩影', answerSummary: '回复小结' })),
    complete: async o => {
      assert.doesNotMatch(JSON.stringify(o.messages), /秘密问题|秘密回复/)
      if (++calls === 1) return '当时用户提问，助手给出了一个具体例子，但没有记录用户后续是否确认。'
      if (calls === 2) {
        assert.match(o.messages.at(-1).content, /还未调用工具/)
        return { role: 'assistant', content: null, tool_calls: [{ id: 'bad', type: 'function',
          function: { name: 'read_discussion_turns', arguments: '{"turnIds":[99]}' } }] }
      }
      assert.match(o.messages.at(-1).content, /轮次编号不存在/)
      return '拒绝：这段当时没有可用于本题的内容。'
    } })
  assert.equal(report.refused, true)
  assert.equal(calls, 3)
})
