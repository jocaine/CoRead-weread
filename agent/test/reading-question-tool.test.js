import test from 'node:test'
import assert from 'node:assert/strict'
import { completeReadingWithTools } from '../lib/reading-question-tool.js'
import { rawReadingDiscussion, validateReadingBite } from '../lib/guided-reading.js'

const discussions = [rawReadingDiscussion({ id: 'old', discussions: [{ excerpts: [
  { q: '[引用]《书》\n> "书摘"\n\n真实提问', a: 'AI解释' },
] }] })]
const options = { messages: [{ role: 'user', content: '写作' }] }
const toolCall = (args, name = 'read_user_question') => ({ role: 'assistant', content: null,
  reasoning_content: '服务端返回的续接内容',
  tool_calls: [{ id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })

test('声明真实工具，保留 assistant 调用和 tool 返回后续写；不把书摘和 AI 回答当用户提问', async () => {
  let calls = 0
  const events = []
  const result = await completeReadingWithTools({ options, discussions, onEvent: e => events.push(e),
    complete: async o => {
      calls++
      assert.equal(o.tools[0].function.name, 'read_user_question')
      assert.equal(o.returnMessage, true)
      if (calls === 1) return toolCall({ discussionId: 'old', questionId: 1 })
      assert.equal(o.messages[1].tool_calls[0].id, 'call-1')
      assert.equal(o.messages[1].reasoning_content, '服务端返回的续接内容')
      assert.equal(o.messages[2].role, 'tool')
      assert.equal(o.messages[2].tool_call_id, 'call-1')
      assert.deepEqual(JSON.parse(o.messages[2].content), { id: 'old', questionId: 1, userQuestion: '真实提问' })
      return { role: 'assistant', content: '最终正文' }
    } })
  assert.equal(calls, 2)
  assert.equal(result.value, '最终正文')
  assert.equal(result.readQuestions.has(JSON.stringify(['old', 1])), true)
  assert.equal(events[0].kind, '读取用户提问工具')
})

test('不存在的节点、提问和未知工具返回错误供模型修正，不产生引用权限', async () => {
  for (const [args, name] of [[{ discussionId: 'elsewhere', questionId: 1 }],
    [{ discussionId: 'old', questionId: 2 }], [{ discussionId: 'old', questionId: 1 }, 'unknown']]) {
    let calls = 0
    const result = await completeReadingWithTools({ options, discussions, complete: async o => {
      if (++calls === 1) return toolCall(args, name)
      assert.ok(JSON.parse(o.messages.at(-1).content).error)
      return { role: 'assistant', content: '不引用' }
    } })
    assert.equal(result.readQuestions.size, 0)
  }
})

test('未调用工具时，即使编号正确也不能插入原话；调用成功后插入', () => {
  const value = { kind: 'read', title: '要点', reason: '核对', body: '你问：[用户原话]',
    usedDiscussionIds: ['old'], memories: [{ id: 'old', questionId: 1 }] }
  const ctx = { bite: { from: 1, to: 1 }, number: 1, discussions, readQuestions: new Set() }
  assert.throws(() => validateReadingBite(JSON.stringify(value), ctx), /questionId/)
  ctx.readQuestions.add(JSON.stringify(['old', 1]))
  assert.deepEqual(validateReadingBite(JSON.stringify(value), ctx).userQuotes, ['真实提问'])
})

test('重复调用有终止条件；用户停止后不继续请求模型', async () => {
  let calls = 0
  await assert.rejects(completeReadingWithTools({ options, discussions, complete: async () => {
    calls++
    return toolCall({ discussionId: 'old', questionId: 1 })
  } }), /超过调用轮数/)
  assert.equal(calls, 5)
  await assert.rejects(completeReadingWithTools({ options, discussions,
    checkStop: () => { throw Error('用户停止') }, complete: () => assert.fail('不应调用') }), /用户停止/)
})
