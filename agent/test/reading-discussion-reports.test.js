import test from 'node:test'
import assert from 'node:assert/strict'
import { collectReadingDiscussionReports } from '../lib/reading-discussion-reports.js'
import { rawReadingDiscussion, runGuidedReading } from '../lib/guided-reading.js'

const nodes = [
  { id: 'a', point: '出身与立场的区分', aliases: ['用户追问出身是否决定立场'], discussions: [
    { book: '旧书', excerpts: [{ q: '我出身不同，能不能站到另一边？', a: '解释需要看立场与实际行动。很长的历史答复'.repeat(30) }] },
  ] },
  { id: 'b', point: '另一场讨论', aliases: ['完全不同的旧话题'], discussions: [
    { book: '另一本书', excerpts: [{ q: '另一条提问', a: '另一条解释' }] },
  ] },
]
for (const node of nodes) for (const d of node.discussions) for (const e of d.excerpts) {
  e.questionPreview = '出身与立场能否区分'; e.answerSummary = '助手解释应看立场和实际行动，未确认用户接受'; e.turnIndexVersion = 1
}
const readCall = () => ({ role: 'assistant', content: null, tool_calls: [{ id: 'turn-1', type: 'function', function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } }] })
const discussions = nodes.map(rawReadingDiscussion)
const report = '用户当时问出身是否决定立场 [提问:1]；助手解释还要看现实行动。记录到助手回答结束，用户后续是否接受没有记录，不能认定已理解。'

test('目录派题后只读选中节点，复用历史登记规则，保留提问编号和未确认边界', async () => {
  const calls = [], events = []
  const result = await collectReadingDiscussionReports({ bite: { claim: '作者认为出身不决定立场', text: '作者举例说明。' },
    discussions, nodeOf: id => nodes.find(n => n.id === id), diagnostic: (kind, data) => events.push({ kind, data }),
    complete: async o => {
      calls.push(o)
      assert.equal(o.thinking, false)
      if (o.kind === '代读旧讨论派题') {
        assert.match(o.messages[0].content, /作者认为出身不决定立场/)
        assert.doesNotMatch(o.messages[0].content, /很长的历史答复/)
        return 'K-1：请交出用户对出身与立场关系的疑问和后续回应｜用途：判断当前例子能怎样帮助他\nK-2：无｜没有对应的理解线索'
      }
      assert.equal(o.kind, '代读旧讨论报告')
      assert.match(o.messages[0].content, /没有明确接受记录时写未记录/)
      assert.doesNotMatch(o.messages[0].content, /很长的历史答复/)
      if (o.messages.length === 1) return readCall()
      assert.match(o.messages.at(-1).content, /很长的历史答复/)
      assert.doesNotMatch(o.messages[0].content, /另一条提问/)
      return report
    } })
  assert.equal(calls.length, 3)
  assert.deepEqual(result.reports[0].questionIds, [1])
  assert.match(result.reports[0].report, /后续是否接受没有记录/)
  assert.deepEqual(result.discussions.map(d => d.id), ['a'])
  assert.equal(events[0].data.tasks[1].task, '')
})

test('全部不用不读原文；节点拒绝或调用失败不伪装成用户已懂，也不把全文退给写作', async () => {
  for (const mode of ['none', 'refused', 'failed']) {
    let count = 0
    const result = await collectReadingDiscussionReports({ bite: { claim: '作者主张' }, discussions,
      complete: async ({ kind }) => {
        count++
        if (kind === '代读旧讨论派题') return mode === 'none'
          ? 'K-1：无｜没找到用途\nK-2：无｜没找到用途'
          : 'K-1：请交出用户理解到哪｜用途：解释本段\nK-2：无｜没找到用途'
        if (mode === 'failed') throw Error('网络错误')
        return '拒绝：当时没有讨论这项内容'
      } })
    assert.equal(count, mode === 'none' ? 1 : 2)
    assert.deepEqual(result.reports, [])
    assert.deepEqual(result.discussions, [])
    if (mode === 'failed') assert.match(result.notice, /未完成/)
  }
})

test('各节点报告独立并行，错误编号不成为可用原话引用，配置错误向上抛', async () => {
  let active = 0, maximum = 0
  const result = await collectReadingDiscussionReports({ bite: { claim: '作者主张' }, discussions,
    complete: async ({ kind, messages }) => {
      if (kind === '代读旧讨论报告' && messages.length === 1) return readCall()
      if (kind === '代读旧讨论派题') return 'K-1：请交出理解过程｜用途：讲解\nK-2：请交出理解过程｜用途：讲解'
      maximum = Math.max(maximum, ++active)
      await Promise.resolve()
      active--
      return report + '不存在的提问 [提问:999]'
    } })
  assert.equal(maximum, 2)
  assert.deepEqual(result.reports.map(r => r.questionIds), [[1], [1]])
  assert.ok(result.reports.every(r => !r.report.includes('[提问:999]')))
  const error = Object.assign(Error('Insufficient Balance'), { status: 402 })
  await assert.rejects(collectReadingDiscussionReports({ bite: {}, discussions,
    complete: async () => { throw error } }), e => e === error)
})

test('正式代读接线：写作只拿报告；需要原话才调用工具，最后保留亲读与引用', async () => {
  const events = [], kinds = []
  const source = '作者举例说明出身不决定立场。'
  for await (const _ of runGuidedReading({ request: { input: source }, message: {},
    retrieve: async () => [{ id: 'a', score: .9, matchedText: '按出身与立场区分的命中说法' }, { id: 'b', score: .8 }],
    nodeOf: id => nodes.find(n => n.id === id), onEvent: e => events.push(e),
    complete: async o => {
      kinds.push(o.kind)
      if (o.kind === '代读分段') return JSON.stringify({ overall: '出身与立场', structure: '举例论证', points: [{ cut: 1, claim: source }] })
      if (o.kind === '代读旧讨论派题') return 'K-1：请交出出身与立场的理解过程｜用途：判断举例有何帮助\nK-2：无｜另一个话题'
      if (o.kind === '代读旧讨论报告') {
        assert.match(o.messages[0].content, /按出身与立场区分的命中说法/)
        return o.messages.length === 1 ? readCall() : report
      }
      assert.equal(o.kind, '代读段落观点')
      assert.doesNotMatch(o.messages[0].content, /很长的历史答复/)
      assert.match(o.messages[0].content, /用户后续是否接受没有记录/)
      assert.doesNotMatch(o.messages[0].content, /另一条提问/)
      if (o.messages.length === 1) return { role: 'assistant', content: null,
        tool_calls: [{ id: 'q1', type: 'function', function: { name: 'read_user_question',
          arguments: JSON.stringify({ discussionId: 'a', questionId: 1 }) } }] }
      assert.equal(JSON.parse(o.messages.at(-1).content).userQuestion, '我出身不同，能不能站到另一边？')
      return JSON.stringify({ kind: 'read', title: '出身与立场', reason: '看作者如何跨过你当时卡住的那一步',
        body: '你问过：[用户原话]。看作者的例子是否足以支撑他给出的标准。',
        usedDiscussionIds: ['a'], memories: [{ id: 'a', questionId: 1 }] })
    } })) {}
  assert.deepEqual(kinds, ['代读分段', '代读旧讨论派题', '代读旧讨论报告', '代读旧讨论报告', '代读段落观点', '代读段落观点'])
  const section = events.find(e => e.type === 'guided-reading').meta.sections[0]
  assert.equal(section.kind, 'read')
  assert.deepEqual(section.userQuotes, ['我出身不同，能不能站到另一边？'])
  const input = events.find(e => e.kind === '代读旧讨论写作输入').data
  assert.equal(input.reports.length, 1)
  assert.ok(input.reportChars < JSON.stringify(discussions).length)
})
