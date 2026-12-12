import { buildTaskPrompt, parseReport } from './l3-tasks.js'
import { ensureTurnIndex } from './discussion-turn-index.js'

const TOOLS = [{ type: 'function', function: {
  name: 'read_discussion_turns', description: '按逐轮索引编号读取本节点的完整提问与AI回复。需要检查前后回应或纠正时可以继续读取相邻轮次。',
  parameters: { type: 'object', properties: { turnIds: { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 1 } },
    required: ['turnIds'], additionalProperties: false },
} }]

export async function readNodeReport({ original, candidate, task, purpose, bite, intent, complete,
  checkStop, diagnostic, getIndex = ensureTurnIndex, question, askedBy = '', maxTokens = 4096, judgeSystem = '' }) {
  const ordinary = question !== undefined
  const turns = original.discussions.flatMap(d => (d.exchanges || d.excerpts || []).map(e => ({ q: e.user ?? e.q, a: e.assistant ?? e.a,
    questionId: e.questionId, questionPreview: e.questionPreview, answerSummary: e.answerSummary,
    turnIndexVersion: e.turnIndexVersion, selected: e.quotedMaterial || e.selected, book: d.book, chapter: d.chapter })))
  const indexed = await getIndex(turns, { callLLM: (prompt, maxTokens) => {
    checkStop()
    return complete({ kind: ordinary ? '课题逐轮索引补建' : '代读逐轮索引补建', system: '你为旧讨论建立阅读目录，忠实区分用户与AI，不推断用户已接受。',
      thinking: false, contentOnly: true, temperature: 0, maxTokens,
      messages: [{ role: 'user', content: prompt }] })
  } })
  checkStop()
  const index = indexed.map((t, i) => ({ turnId: i + 1, questionId: t.questionId,
    questionPreview: t.questionPreview, answerSummary: t.answerSummary, book: t.book, chapter: t.chapter }))
  diagnostic('代读节点逐轮索引', { id: original.id, matchedMaterial: candidate.matchedMaterial, index })
  const messages = [{ role: 'user', content:
    '你进入了一个旧讨论节点。先看当前任务、把你带到这里的命中材料、以及本节点的逐轮索引，选择相关轮次后调用 read_discussion_turns 读取完整问答。可以继续读前后轮次核对用户回应、纠正和讨论推进。索引只是选读线索，不是原始证据。\n'
    + buildTaskPrompt({ task, askedBy, material: JSON.stringify({
      ...(ordinary ? { question } : { currentClaim: bite.claim, currentArgument: bite.text }),
      intent, title: original.point, matchedMaterial: candidate.matchedMaterial, clues: candidate.clues,
      ...(!ordinary ? { purpose } : {}), index }) })
    + '\n以上是索引，不是旧讨论全文。必须依据工具实际读到的完整问答登记；若索引显示没有适用内容可以拒绝。报告保留用户起点、助手解释、后续回应与未知，不能只交知识摘要。若交付一个旧例子或解释，保留能让人认出那次讨论的具体情境：当时在处理什么事，碰到了什么取舍，这个解释解决了其中哪一步。只写读到的细节，情境不明就如实说明。提到具体用户发言时加 [提问:questionId]，编号来自实际读取结果，不抄原话。最终报告用上面规定的一段话格式；读取阶段正常调用工具，不受最终报告格式限制。' }]
  const readQuestions = new Set()
  let readCount = 0
  let invalidReports = 0
  for (let round = 0; round < 6; round++) {
    checkStop()
    const response = await complete({ kind: ordinary ? '课题报告' : '代读旧讨论报告', system: (judgeSystem ? judgeSystem + '\n' : '') + '你是旧讨论的登记员：严格区分双方说法，没有用户后续回应就登记未记录，不推断接受或理解。先根据命中线索和逐轮目录按需读取原文，再登记用户认知进展。' + (ordinary ? 'question是本轮提问，只登记旧讨论，不替它作答。' : '当前claim是作者主张，不是用户立场。') + '工具调用由程序执行；不要用报告中的编号代替调用。',
      thinking: false, contentOnly: true, temperature: 0, maxTokens,
      tools: TOOLS, toolChoice: round === 5 ? 'none' : 'auto', returnMessage: true, messages })
    checkStop()
    if (!response?.tool_calls?.length) {
      const raw = typeof response === 'string' ? response : response?.content || ''
      const parsed = parseReport(raw, candidate.kid)
      if (!parsed) {
        if (++invalidReports >= 2) throw Error('节点没有返回可用的讨论进展报告')
        messages.push({ role: 'assistant', content: raw }, { role: 'user', content: '上次输出不合格式，请按一段正文或「拒绝：…」登记。' })
        continue
      }
      if (!parsed.refused && !readCount) {
        messages.push({ role: 'assistant', content: raw }, { role: 'user', content: '你还未调用工具读取完整问答，不能把索引直接当证据交付。请先读取，或说明没有适用内容并拒绝。' })
        continue
      }
      if (ordinary) return parsed
      const questionIds = [...new Set([...parsed.body.matchAll(/\[提问:(\d+)\]/g)]
        .map(m => Number(m[1])).filter(id => readQuestions.has(id)))]
      const report = { id: original.id, sources: candidate.sources, task, purpose, questionIds,
        report: parsed.body.replace(/\[提问:(\d+)\]/g, (m, n) => readQuestions.has(Number(n)) ? m : '') }
      diagnostic('代读旧讨论报告', { id: original.id, raw, refused: parsed.refused, reason: parsed.refuseWhy, report })
      return parsed.refused ? null : report
    }
    if (round === 5) throw Error('节点选读超过调用轮数')
    messages.push(response)
    for (const call of response.tool_calls) {
      checkStop()
      let result
      try {
        if (call.function?.name !== 'read_discussion_turns') throw Error('未知工具')
        const args = JSON.parse(call.function.arguments)
        if (!Array.isArray(args.turnIds) || !args.turnIds.length || args.turnIds.some(n => !Number.isInteger(n) || !turns[n - 1])) throw Error('轮次编号不存在，请从本节点索引选择')
        result = { turns: [...new Set(args.turnIds)].map(n => {
          const t = turns[n - 1]
          readCount++
          if (Number.isInteger(t.questionId)) readQuestions.add(t.questionId)
          return { turnId: n, questionId: t.questionId, user: t.q, assistant: t.a, quotedMaterial: t.selected }
        }) }
      } catch (error) { result = { error: error.message } }
      diagnostic('代读节点读取问答', { id: original.id, call, result })
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
    }
  }
  throw Error('节点未读取原文就交付报告')
}
