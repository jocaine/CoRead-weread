// 代读写作专用工具：模型选择提问，程序返回原话；不允许读取本段未提供的节点。
import { splitQuotedQuestion } from './chat-input.js'

export const READING_QUESTION_TOOLS = [{ type: 'function', function: {
  name: 'read_user_question',
  description: '取出旧讨论里指定编号的完整用户提问。引用用户提问前必须调用；返回的提问由程序插入正文，不要抄写。',
  parameters: { type: 'object', properties: {
    discussionId: { type: 'string', description: '本段提供的旧讨论 ID' },
    questionId: { type: 'integer', minimum: 1, description: '该讨论中提供的提问编号' },
  }, required: ['discussionId', 'questionId'], additionalProperties: false },
} }]

export async function completeReadingWithTools({ complete, options, discussions, checkStop = () => {}, onEvent = () => {} }) {
  const messages = [...options.messages]
  const readQuestions = new Set()
  for (let round = 0; round < 5; round++) {
    checkStop()
    const response = await complete({ ...options, messages, tools: READING_QUESTION_TOOLS,
      toolChoice: round === 4 ? 'none' : 'auto', returnMessage: true })
    // 无工具调用时适配普通文字返回；真实 API 在 returnMessage 时返回完整消息。
    if (typeof response === 'string') return { value: response, readQuestions }
    if (!response?.tool_calls?.length) return { value: response?.content || '', readQuestions }
    if (round === 4) throw new Error('代读读取提问工具超过调用轮数')
    messages.push(response)
    for (const call of response.tool_calls) {
      checkStop()
      let result
      try {
        if (call.function?.name !== 'read_user_question') throw Error('未知工具')
        const args = JSON.parse(call.function.arguments)
        const original = discussions.find(d => d.id === args.discussionId)
        const questions = (original?.discussions || []).flatMap(d => (d.exchanges || [])
          .map(e => splitQuotedQuestion(e.user).question)).filter(Boolean)
        if (!Number.isInteger(args.questionId) || args.questionId < 1 || !questions[args.questionId - 1]) {
          throw Error('提问编号不存在，请选择本段提供的讨论和提问编号')
        }
        result = { id: original.id, questionId: args.questionId, userQuestion: questions[args.questionId - 1] }
        readQuestions.add(JSON.stringify([original.id, args.questionId]))
      } catch (error) { result = { error: error.message } }
      onEvent({ type: 'reading-step', kind: '读取用户提问工具', raw: JSON.stringify({ call, result }) })
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
    }
  }
  throw new Error('代读读取提问工具未完成')
}
