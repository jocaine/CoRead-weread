// 假模型与图夹具：只用于试点对照（真模型由调用方注入同一 deps 即可替换）
export function NODE(id, point) {
  return { id, point, descriptions: [point + '的别名'],
    discussions: [{ question: point + '这场讨论追的问题',
      excerpts: [{ q: '用户原话一句', a: 'AI 原话一句', questionPreview: '问题缩影', answerSummary: '回复小结', turnIndexVersion: 1 }] }] }
}

// 假模型：按收到的完整文本决定这一枝是谁；同一份 fixture 给原版与图版共用。
export function makeModel({ plan = '待查：无', reports = {}, rootSkip = [], childSkip = [], childTask = '交出这块旧料里当时讲过的具体例子与判据', answer = '终稿正文。' } = {}) {
  const calls = []
  const flat = (o) => (o.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
  const complete = async (o) => {
    const text = flat(o)
    const entry = { kind: o.kind, system: o.system, text, maxTokens: o.maxTokens, thinking: o.thinking, contentOnly: o.contentOnly }
    calls.push(entry)
    if (o.kind === '事实核查清单') return plan
    if (o.kind === '课题派题') {
      if (text.includes('【原始提问】')) {
        const kids = [...text.matchAll(/^[·-] ?(K-[\d.]+)「/gm)].map((m) => m[1])
        return kids.map((k) => rootSkip.includes(k) ? k + '：无｜这轮用不上' : k + '：' + childTask).join('\n')
      }
      const kids = [...text.matchAll(/^(K-[\d.]+) 「/gm)].map((m) => m[1])
      return kids.map((k) => childSkip.includes(k) ? k + '：无｜这轮用不上' : k + '：' + childTask).join('\n')
    }
    if (o.kind === '课题报告') {
      if (!o.messages.some((m) => m.role === 'tool')) {
        return { role: 'assistant', content: null, tool_calls: [{ id: 'read-1', type: 'function', function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } }] }
      }
      const key = Object.keys(reports).find((p) => text.includes(p))
      if (key === undefined) throw new Error('假模型没登记这一枝：' + text.slice(0, 200))
      return reports[key]
    }
    if (o.kind === '课题汇总') {
      const ids = [...text.matchAll(/^· (K-[\d.]+)$/gm)].map((m) => m[1])
      return '（合并版：' + ids.join(' + ') + ' → 中转记录）'
    }
    throw new Error('假模型不认识的调用：' + o.kind)
  }
  const stream = async function* (o) {
    calls.push({ kind: 'R4', text: flat(o), system: o.system, messages: o.messages })
    const half = Math.ceil(answer.length / 2)
    yield { chunk: answer.slice(0, half), accumulated: answer.slice(0, half) }
    yield { chunk: answer.slice(half), accumulated: answer }
  }
  return { calls, complete, stream }
}

export function makeGraph({ table = {}, parents = {}, retrievalMatches = [], relevanceConfirmedIds = [] } = {}) {
  // table 的值是节点标题时，补成标准 NODE 形状（真实运行时由 knowledge-graph 提供）
  const built = {}
  for (const [id, v] of Object.entries(table)) built[id] = typeof v === 'string' ? NODE(id, v) : v
  return { table: built, parents, retrievalMatches, relevanceConfirmedIds }
}

export function sharedDeps(graph, model) {
  return {
    hist: [{ role: 'user', content: '上一轮提问' }, { role: 'assistant', content: '上一轮回答' }],
    persona: '画像块', anchored: '锚定行：本轮消息', question: '当前问题',
    hits: [], nodeOf: (id) => graph.table[id] || null, parentsOf: (id) => graph.parents[id] || [],
    retrievalMatches: graph.retrievalMatches, relevanceConfirmedIds: graph.relevanceConfirmedIds,
    complete: model.complete, stream: model.stream,
  }
}

/** 手动驱动 async generator，拿回 yield 序列与 return 值（for-await 拿不到 return 值）。 */
export async function drain(gen) {
  const chunks = [], events = []
  let r = await gen.next()
  while (!r.done) { chunks.push(r.value); r = await gen.next() }
  return { chunks, value: r.value }
}

export function eventsOf(calls) {
  return calls.map((c) => ({ kind: c.kind, text: c.text, system: c.system }))
}
