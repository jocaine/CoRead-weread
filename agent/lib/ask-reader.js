import fs from 'node:fs'
import { resolveApiConfig, isConfigured } from './api-config.js'
import * as paths from './paths.js'
import { localGraphEmbedding } from './local-embedding.js'
import { createReaderIndexSearch, readReaderIndex, collectNodeExcerpts } from './reader-index.js'
import { investigateReader } from './reader-investigation.js'
import { readerOverview } from './reader-overview.js'
import { readUsage } from './usage-log.js'

// 只供独立调查用，不能 import 常驻进程 index.js，否则会启动普通问答队列。
export function readerCompletion({ apiBase, apiKey, model }, { fetchImpl = fetch, usage = [], onUsage, useProviderLimit = false } = {}) {
  return async ({ system, messages, tools, toolChoice, signal }) => {
    const started = Date.now()
    const timeout = AbortSignal.timeout(90_000)
    const thinking = /deepseek/i.test(model) ? { type: 'enabled' } : null
    const request = {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify({
        model, messages: [{ role: 'system', content: system }, ...messages],
        tools, tool_choice: toolChoice,
        ...(useProviderLimit ? {} : { max_tokens: 8192 }),
        ...(thinking ? { thinking } : { temperature: 0 }),
      }),
    }
    let response
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        response = await fetchImpl(apiBase + '/chat/completions', request)
        break
      } catch (error) {
        request.signal.throwIfAborted()
        const code = error.cause?.code
        // 仅重试尚未连上服务的失败，不能确定是否已计费时不重发。
        if (attempt === 0 && ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN'].includes(code)) continue
        throw Error('无法连接对话模型服务' + (code ? '（' + code + '）' : ''), { cause: error })
      }
    }
    if (!response.ok) throw Error('对话模型请求失败，HTTP ' + response.status)
    const data = await response.json()
    const counts = readUsage(data)
    usage.push(counts)
    if (counts) onUsage?.({ usage: counts, model, ms: Date.now() - started })
    const choice = data.choices?.[0]
    if (choice?.finish_reason === 'length') throw Error('模型输出被截断，未采用不完整结果')
    if (!choice?.message || choice.message.role !== 'assistant') throw Error('对话模型没有返回有效消息')
    return choice.message
  }
}

export const ASK_TASK = [
  '用户输入是本次问题或任务。直接回答用户实际问的内容，不限定主题。',
  '回答涉及这位读者的内容时，要站在用户的角度理解他为什么会提出这个问题，先判断还缺什么个人背景，再按需调查并核对证据。不要把一般人的情况套到这位用户身上。',
  '只要回答涉及这位读者的历史、偏好、思考或动机，就必须先调查并按上述规则核对证据。',
  '证据核对是为了让判断站得住，不是为了回避判断。在已有材料支持的范围内，给出明确、果断、集中的整体判断，不要把回答写成连续的可能性、免责声明或自我退缩。',
  '如果无需个人资料就能作答，直接回答，不调用读者工具，不陈述读者的个人情况，也不添加原话编号。',
].join('\n')

function allHistory(input, index, graph) {
  const byId = new Map(graph.nodes.map(n => [n.id, n]))
  const nodes = index.nodes.filter(n => byId.has(n.nodeId))
  return { index: { ...index, nodes }, byId, history: { available: nodes.length, excluded: index.nodes.length - nodes.length } }
}

// 由任务选择历史范围。概览和专项共用同一份材料，带问句检索时才加载本地向量。
export async function runReaderTask(input, { task, selectHistory, historyInput = input, allowDirect = false }, {
  onReasoning, onChoices, onCall, onUsage, signal, files = paths, embedding = localGraphEmbedding, fetchImpl, indexTrial = false, useProviderLimit = false,
} = {}) {
  if (typeof input !== 'string' || !input.trim()) throw Error('需要提供问题或任务内容')
  const started = Date.now()
  let selected, snapshot, engine
  function history() {
    if (selected) return selected
    const index = readReaderIndex(files.READER_INDEX_FILE)
    if (!index.nodes.length) throw Error('读者库为空或不可读，请先核对读者材料')
    const graph = JSON.parse(fs.readFileSync(files.GRAPH_FILE, 'utf8'))
    selected = selectHistory(historyInput, index, graph)
    if (!selected.index.nodes.length) throw Error('本次任务没有可核对的历史讨论')
    return selected
  }
  const config = resolveApiConfig(process.env, files.API_CONFIG_FILE, files.ENV_FILE)
  if (!isConfigured(config)) throw Error('尚未配置 CoRead 对话模型')
  const usage = []
  const complete = readerCompletion(config, { usage, fetchImpl, onUsage, useProviderLimit })
  const reasoning = []
  const recordReasoning = event => {
    if (!event || typeof event.text !== 'string' || !event.text.trim()) return
    const item = { ...event, text: event.text.trim() }
    reasoning.push(item)
    onReasoning?.(item)
  }
  signal?.throwIfAborted()
  if (!allowDirect) history()
  try {
    const result = await investigateReader({
      task, input, onReasoning: event => recordReasoning({ stage: 'reader-investigation', ...event }),
      onChoices, onCall, signal, allowDirect, complete, indexTrial,
      overview: (group, options) => readerOverview(history().index, group, options),
      search(query, opts) {
        const { index } = history()
        if (!engine) {
          snapshot = embedding.snapshot()
          engine = createReaderIndexSearch({ cacheFile: files.READER_VECTOR_CACHE_FILE, localEmbedding: snapshot, readOnly: true })
        }
        return engine.search(index, query, opts)
      },
      questionAt: (nodeId, ref) => collectNodeExcerpts(history().byId.get(nodeId))[ref - 1]?.q,
    })
    return { model: config.model, history: selected?.history ?? null,
      ...(indexTrial && { indexTrial: true }), ...result, reasoning, usage, elapsedMs: Date.now() - started }
  } finally {
    snapshot?.dispose()
  }
}

export async function askReader(question, source) {
  const allowDirect = source?.allowDirect !== false
  const result = await runReaderTask(question, { task: ASK_TASK, selectHistory: allHistory, allowDirect }, source)
  return { question, ...result }
}
