#!/usr/bin/env node
/**
 * 主对话一轮的 LangGraph 编排（普通问答路径）。
 *
 * 这里只决定“先查引用、再判讨论栈、再生成回答、最后按结果落库”的顺序和分支；
 * 检索、栈判定、回答生成（内部再进 L3/代读子图）、流式写库、失败提示全部通过 deps 注入，
 * 本模块不碰存储、不读配置、不发请求。命令类消息不经过本图，仍由 index.js 的旧处理器直接处理。
 *
 * 状态里只放这一轮要传给下一步的结果和判定；流式输出、SQLite 写入等副作用留在节点外。
 */
import { StateGraph, Annotation, START, END } from '@langchain/langgraph'

export const MAIN_TURN_NODE_IDS = [
  'resolve_citations', 'prepare_turn', 'judge_stack', 'answer',
  'persist_success', 'handle_fatal', 'mark_failed', 'discard_stopped', 'handle_resolve_failure',
]

const GraphState = Annotation.Root({
  stopped: Annotation(),
  citesR: Annotation(),
  error: Annotation(),
  prepared: Annotation(),
  stack: Annotation(),
  replied: Annotation(),
  outcome: Annotation(),
})

const need = (deps, name) => {
  if (typeof deps[name] !== 'function') throw new TypeError('createMainTurnRun: 缺少 deps.' + name)
  return deps[name]
}

/**
 * @param {object} deps 注入的回调（全部由 index.js 提供，语义与原 processMessage 的对应段一致）
 *   resolveCitations()                          → citesR；fixedReading 时由调用方直接返回空结果
 *   isStopped()                                 → 本轮是否收到停止信号
 *   discardStopped()                            → 丢弃已停止的这一轮
 *   reportResolveFailure(error)                 → 引用检索失败时写失败气泡/标记失败
 *   prepareTurn(citesR)                         → { citesFinal, userMsg, storeText, stackUnit, ... }
 *   judgeStack(prepared, citesR)                → { stackDecision, inherited, hitsThisRound }
 *   answer(prepared, stack, citesR)             → { reply, fatalError, aborted, sayOpts }
 *   handleFatal(prepared, stack, replied)       → 额度/鉴权错误的收尾
 *   markFailed(prepared, stack, replied)        → 普通失败（⚠️ 开头）的收尾
 *   persistSuccess(prepared, stack, replied, citesR) → 成功落库、入栈、更新 lastReply
 * @returns {{ app: object, run: () => Promise<string> }}
 */
export function createMainTurnRun(deps = {}) {
  for (const name of [
    'resolveCitations', 'isStopped', 'discardStopped', 'reportResolveFailure',
    'prepareTurn', 'judgeStack', 'answer', 'handleFatal', 'markFailed', 'persistSuccess',
  ]) need(deps, name)

  const resolveCitationsNode = async () => {
    if (deps.isStopped()) return { error: null, stopped: true }
    try {
      const citesR = await deps.resolveCitations()
      return { citesR, error: null }
    } catch (error) {
      return { error: String(error?.message || error) }
    }
  }

  const handleResolveFailureNode = async (state) => {
    if (deps.isStopped()) return { outcome: 'stopped' }
    deps.reportResolveFailure(new Error(state.error || '旧讨论查找准备失败'))
    return { outcome: 'failed' }
  }

  const prepareTurnNode = async (state) => {
    if (deps.isStopped()) return { outcome: 'stopped' }
    const prepared = await deps.prepareTurn(state.citesR)
    return { prepared }
  }

  const judgeStackNode = async (state) => {
    const stack = await deps.judgeStack(state.prepared, state.citesR)
    return { stack }
  }

  const answerNode = async (state) => {
    const replied = await deps.answer(state.prepared, state.stack, state.citesR)
    const reply = String(replied?.reply ?? '')
    const result = {
      reply,
      fatalError: replied?.fatalError || null,
      aborted: replied?.aborted === true || reply === '\u0000COREAD_ABORTED',
      // 与旧 processMessage 同一判定顺序：先停止、再致命、最后才是普通失败提示。
      failed: reply.startsWith('⚠️'),
      sayOpts: replied?.sayOpts || null,
    }
    if (!result.aborted && result.fatalError) result.failed = false
    return { replied: result }
  }

  const persistSuccessNode = async (state) => {
    await deps.persistSuccess(state.prepared, state.stack, state.replied, state.citesR)
    return { outcome: 'ok' }
  }
  const handleFatalNode = async (state) => {
    await deps.handleFatal(state.prepared, state.stack, state.replied, state.citesR)
    return { outcome: 'fatal' }
  }
  const markFailedNode = async (state) => {
    await deps.markFailed(state.prepared, state.stack, state.replied, state.citesR)
    return { outcome: 'failed' }
  }
  const discardStoppedNode = async () => {
    deps.discardStopped()
    return { outcome: 'stopped' }
  }

  const workflow = new StateGraph(GraphState)
    .addNode('resolve_citations', resolveCitationsNode)
    .addNode('handle_resolve_failure', handleResolveFailureNode)
    .addNode('prepare_turn', prepareTurnNode)
    .addNode('judge_stack', judgeStackNode)
    .addNode('answer', answerNode)
    .addNode('persist_success', persistSuccessNode)
    .addNode('handle_fatal', handleFatalNode)
    .addNode('mark_failed', markFailedNode)
    .addNode('discard_stopped', discardStoppedNode)
    .addEdge(START, 'resolve_citations')
    .addConditionalEdges('resolve_citations', (s) => {
      if (s.stopped) return 'discard_stopped'
      return s.error ? 'handle_resolve_failure' : 'prepare_turn'
    }, ['discard_stopped', 'handle_resolve_failure', 'prepare_turn'])
    .addConditionalEdges('handle_resolve_failure', (s) => (s.outcome === 'stopped' ? 'discard_stopped' : END), ['discard_stopped', END])
    .addConditionalEdges('prepare_turn', (s) => (s.outcome === 'stopped' ? 'discard_stopped' : 'judge_stack'), ['discard_stopped', 'judge_stack'])
    .addEdge('judge_stack', 'answer')
    .addConditionalEdges('answer', (s) => {
      if (s.replied?.aborted) return 'discard_stopped'
      if (s.replied?.fatalError) return 'handle_fatal'
      if (s.replied?.failed) return 'mark_failed'
      return 'persist_success'
    }, ['discard_stopped', 'handle_fatal', 'mark_failed', 'persist_success'])
    .addEdge('persist_success', END)
    .addEdge('handle_fatal', END)
    .addEdge('mark_failed', END)
    .addEdge('discard_stopped', END)
  const app = workflow.compile()

  async function run() {
    const finalState = await app.invoke({ error: null, citesR: null, prepared: null, stack: null, replied: null })
    return finalState?.outcome || 'unknown'
  }
  return { app, run }
}
