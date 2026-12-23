import { StateGraph, Annotation, START, END } from '@langchain/langgraph'
import { randomUUID } from 'node:crypto'
import { SYSTEM_PREFIX, JUDGE_INSTRUCTION, summaryInstruction, onwardReader, parseOnwardSummary } from './onward-reading-prompts.js'
import { fetchOnwardPage } from './onward-source.js'

// 不给实际预算上限：长度由提示词管，不由 max_tokens 截断（用户 2026-12-08 定）。
const MAX_OUTPUT = 65536

export const ONWARD_GRAPH_NODE_IDS = [
  'prepare', 'first_batch', 'announce_reading', 'judge',
  'next_action', 'load_next_window', 'review_window', 'stop_action', 'invalid_action',
  'wrap_up', 'prepare_summary', 'summarize', 'finalize', 'notify_done',
]

/** 把同页上首尾相接/重叠的阅读范围并成一段（旧版 notify 里的纯函数，原样搬来）。 */
function mergeAnchors(list = []) {
  const merged = []
  for (const a of (list || []).filter(Boolean)) {
    const last = merged.at(-1)
    if (last && last.page === a.page && last.end >= a.start) last.end = Math.max(last.end, a.end)
    else merged.push({ ...a })
  }
  return merged
}

/** 从模型正文里取 JSON：先整体解析；不行再抠最外层花括号（含说一句“好的”再给 JSON 的容错）。 */
function pickJson(value) {
  const text = String(value || '')
  const strip = text.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '')
  try { return JSON.parse(strip) } catch {}
  const from = strip.indexOf('{'), to = strip.lastIndexOf('}')
  if (from >= 0 && to > from) {
    try { return JSON.parse(strip.slice(from, to + 1)) } catch {}
  }
  return null
}

const OnwardState = Annotation.Root({
  // 运行身份（由 run() 在每次开始时生成，节点只读）
  runId: Annotation(),
  startedAt: Annotation(),
  pdf: Annotation(),
  // 原文与阅读位置（PDF 按页累积；普通章节一开始就是整章）
  sentences: Annotation(),
  anchors: Annotation(),
  cursor: Annotation(),
  eof: Annotation(),
  // 循环账本：当前窗口、迄今最大编号、第几轮、前情笔记、已确认编号、下一轮进度阶段
  rows: Annotation(),
  seen: Annotation(),
  turn: Annotation(),
  notes: Annotation(),
  confirmed: Annotation(),
  reviewing: Annotation(),
  decision: Annotation(),
  // 交还点与收束
  resume: Annotation(),
  reason: Annotation(),
  handedBack: Annotation(),
  prefix: Annotation(),
  after: Annotation(),
  sourceUnits: Annotation(),
  summaryRaw: Annotation(),
  parsed: Annotation(),
  summary: Annotation(),
  handoff: Annotation(),
  content: Annotation(),
  lastPassed: Annotation(),
  finished: Annotation(),
})

/**
 * 建一张可编译的图，并返回与 runOnwardReading 同形的运行器。
 * run() 是 async generator：最后 yield { accumulated: content }，return content。
 * @param {object} deps 与 runOnwardReading 完全相同的 deps
 */
export function createOnwardReadingRun(deps = {}) {
  const {
    request, message, chapterText, complete,
    readPage = fetchOnwardPage, progress = async () => {}, checkStop = () => {}, onEvent = () => {},
  } = deps
  const pdf = Boolean(String(message.bookId || '').startsWith('rd_') && request.anchors?.length)
  const reader = onwardReader(deps)

  // 外部设施（不是业务状态）：进度回传、本轮身份、最后一次已确认范围、完成/取消标记。
  const runtime = { runId: '', startedAt: 0, lastPassed: [], finished: false, cancelled: false }

  /**
   * 与旧版 notify 同语义：更新 lastPassed；只有 PDF 才把进度推给外部。
   * current/passed/resume 都是纯坐标数组，合并后交给 progress。
   */
  const notify = async ({ runId, startedAt }, phase, current = [], passed = runtime.lastPassed, resume = [], summary = '', handoff = null) => {
    runtime.lastPassed = passed
    if (pdf) await progress({ runId, startedAt, bookId: message.bookId, phase,
      current: mergeAnchors(current), passed: mergeAnchors(passed), resume: mergeAnchors(resume), summary,
      ...(handoff ? { handoff } : {}) })
  }

  const ask = async (kind, instruction, data, opts = {}) => {
    checkStop()
    // 2026-12-08 用户定：这两步不设预算上限——真正的长度由提示词控制，不该被预算截断。
    // API 又必须传 max_tokens，所以给一个远高于实际需要的上限（实测这个模型接受 65536）。
    // 这两步也都是“要给读者看的话”：判断要权衡读到哪儿，交代要写成人话，都开深度思考。
    const value = await complete({ kind, maxTokens: MAX_OUTPUT, temperature: 0, thinking: opts.thinking ?? true, contentOnly: true,
      system: SYSTEM_PREFIX + instruction,
      messages: [{ role: 'user', content: JSON.stringify(data) }] })
    checkStop()
    return String(value).trim()
  }

  // 取文助手：把「句子数组 + 坐标数组 + 游标 + 是否到末页」当成一份工作副本，节点里只改副本，
  // 返回的字段全是可序列化数组/对象/布尔，交给 LangGraph 合并进 state。
  const startWork = (state) => ({
    sentences: [...(state.sentences || [])],
    anchors: [...(state.anchors || [])],
    cursor: state.cursor ?? null,
    eof: !!state.eof,
  })

  const loadMoreInto = async (work) => {
    checkStop()
    const page = await readPage({ bookId: message.bookId, ...work.cursor }, { checkStop })
    checkStop()
    if (!Array.isArray(page.units) || !page.units.length && !page.eof) throw Error('阅读器没有返回连续正文。')
    for (const unit of page.units) {
      if (!unit.text?.trim()) throw Error('遇到没有文字的片段，已停止代读。')
      work.sentences.push(unit.text.trim())
      work.anchors.push(unit.anchor)
    }
    work.cursor = page.next
    work.eof = page.eof === true
    if (!work.eof && !work.cursor) throw Error('阅读器未返回下一处位置。')
  }

  const windowAtInto = async (work, index) => {
    if (index >= work.sentences.length && !work.eof) await loadMoreInto(work)
    const rows = []
    let chars = 0
    while (index < work.sentences.length && chars < 1200 && rows.length < 30) {
      const sentence = work.sentences[index++]
      rows.push([index, sentence])
      chars += sentence.length
    }
    return rows
  }

  // ── 节点 1：准备（初始进度、章节/起点校验、PDF 第一批取文）──────────────────
  // 开头那一次 checkStop 在 run() 里调用（对应旧版 try 外的第 10 行），这里不重复调用，
  // 否则停止检查的调用次数会与旧版不一致。
  const prepare = async (state) => {
    // 先把「正在读」推出去：起点这时候已经知道，不能等正文回来才显示。
    if (state.pdf && request.anchors?.[0]) await notify(state, 'reading', [request.anchors[0]])
    const chapter = state.pdf ? '' : await chapterText(message)
    const selection = message.selectedText?.trim()
    if ((!state.pdf && !chapter) || !selection) throw Error('未取得起点所在章节的正文，请加载本章并重新划选。')
    const start = state.pdf ? 0 : chapter.indexOf(selection)
    if (!state.pdf && (start < 0 || chapter.indexOf(selection, start + 1) >= 0)) throw Error('无法唯一确定起点，请多划几个相邻的字再试。')
    const sentences = chapter.slice(start).match(/[^。！？!?\n]{1,600}[。！？!?」”’]*|[。！？!?」”’]+/gu)?.map(s => s.trim()).filter(Boolean) || []
    const work = {
      sentences,
      anchors: [],
      cursor: state.pdf ? { page: request.anchors[0].page, offset: request.anchors[0].start } : null,
      eof: !state.pdf,
    }
    if (state.pdf) await loadMoreInto(work)
    if (!work.sentences.length) throw Error('起点之后没有可读正文。')
    return { sentences: work.sentences, anchors: work.anchors, cursor: work.cursor, eof: work.eof,
      resume: null, reason: '', handedBack: false, notes: [], confirmed: 0, reviewing: false,
      turn: 0, decision: null, lastPassed: state.lastPassed || [] }
  }

  // ── 节点 2：取首批（第一窗原文）─────────────────────────────────────────────
  const firstBatch = async (state) => {
    const work = startWork(state)
    const rows = await windowAtInto(work, 0)
    const seen = rows.at(-1)[0]
    return { sentences: work.sentences, anchors: work.anchors, cursor: work.cursor, eof: work.eof, rows, seen }
  }

  // ── 节点 3：每轮开工前报进度（回看后的下一轮报 reviewing，其余报 reading）──────
  const announceReading = async (state) => {
    const phase = state.reviewing ? 'reviewing' : 'reading'
    const passed = state.anchors.slice(0, state.confirmed)
    await notify(state, phase, state.rows.map(([id]) => state.anchors[id - 1]), passed)
    return { reviewing: false, lastPassed: passed }
  }

  // ── 节点 4：判断（解析失败把模型原话记下来，并再问一次；仍失败返回 null）────────
  const judge = async (state) => {
    const before = state.sentences.slice(Math.max(0, state.rows[0][0] - 3), state.rows[0][0] - 1).map((text, i) => [Math.max(1, state.rows[0][0] - 2) + i, text])
    const data = { ...reader.decision, notes: state.notes, before, rows: state.rows, seen: state.seen, atSourceEnd: state.eof && state.seen === state.sentences.length }
    const runJudge = async () => {
      const value = await ask('自主代读判断', JUDGE_INSTRUCTION, data)
      const parsed = pickJson(value)
      if (!parsed) {
        // 解析失败时把模型原话留下：只有看到它到底回了什么，才知道是改提示词还是改解析。
        // 不拿思考链顶替（正文空就是空），但也不能一句“无效”就把整次代读作废。
        // 走 console 而不是 log：代读这条调用链没传 log，默认是空函数。
        const raw = String(value || '')
        console.warn(`[代读] 判断未能解析（${raw.length} 字）：${raw.slice(0, 300)}`)
      }
      return parsed
    }
    // 模型偶尔把答案全写进思考、正文只剩空壳（2026-12-08 实报）：多问一次几秒钟，
    // 让用户重做整次代读几分钟——这个代价不对等，所以重试一次。
    let decision = await runJudge()
    if (!decision) decision = await runJudge()
    return { decision: decision ?? null }
  }

  // ── 节点 5a：next 分支（确认到 seen、记前情、20 轮上限/章末收束只改状态）────────
  const nextAction = async (state) => {
    const d = state.decision
    const confirmed = state.seen
    const notes = [...state.notes, { from: state.rows[0][0], to: state.rows.at(-1)[0], note: String(d.note || '').slice(0, 600) }]
    const turn = state.turn + 1
    const endReason = state.eof && state.seen === state.sentences.length
      ? (state.pdf ? '这本书到这儿就读完了。' : '这一章到这儿就结束了。')
      : ''
    return { confirmed, notes, turn, ...(endReason ? { reason: endReason } : {}) }
  }

  // ── 节点 5b：取下一窗（从 seen 之后接着取；PDF 到页末会先取下一页）──────────────
  const loadNextWindow = async (state) => {
    const work = startWork(state)
    const rows = await windowAtInto(work, state.seen)
    const seen = rows.at(-1)[0]
    return { sentences: work.sentences, anchors: work.anchors, cursor: work.cursor, eof: work.eof, rows, seen }
  }

  // ── 节点 5c：回看窗口（重取已见编号的原文，不越出 seen；下一轮进度报 reviewing）──
  const reviewWindow = async (state) => {
    const at = state.decision.at
    const work = startWork(state)
    const rows = (await windowAtInto(work, at - 1)).filter(([id]) => id <= state.seen)
    return { sentences: work.sentences, anchors: work.anchors, cursor: work.cursor, eof: work.eof,
      rows, reviewing: true, turn: state.turn + 1 }
  }

  // ── 节点 5d：stop 分支（交还点留给读者，进入启下/交代）───────────────────────
  const stopAction = async (state) => ({
    resume: state.decision.at - 1,
    reason: state.decision.reason.trim(),
    handedBack: true,
  })

  const invalidAction = async () => {
    throw Error('模型未给出有效阅读位置，可重试本次代读。')
  }

  // ── 节点 6：循环收束（20 轮到了/章的末句之后的默认理由；stop 的启下预告取文）────
  // 旧版循环退出后统一经过这一段：next 到章末、next 撞 20 轮上限、review 撞上限、
  // stop 都在这里算出 prefix / after / resume / reason；handedBack 时补采后几句做预告。
  const wrapUp = async (state) => {
    const work = startWork(state)
    let reason = state.reason || ''
    let resume = state.resume ?? null
    const handedBack = !!state.handedBack
    if (!reason) {
      if (state.seen === work.sentences.length && !work.eof) await loadMoreInto(work)
      resume = state.seen < work.sentences.length ? state.seen : null
      reason = '先读到这儿——再往后就太长了。'
    }
    const prefix = work.sentences.slice(0, resume ?? state.seen)
    // 启下：交还点之后已经看到的几句；如果当时还没看到后续且没到末尾，就再取一小段做预告。
    let after = []
    if (handedBack) {
      after = work.sentences.slice(resume, resume + 6)
      if (!after.length && !work.eof) {
        try { after = (await windowAtInto(work, resume)).map(([, text]) => text).slice(0, 5) } catch { after = [] }
      }
    }
    return { sentences: work.sentences, anchors: work.anchors, cursor: work.cursor, eof: work.eof,
      prefix, after, resume, reason, handedBack }
  }

  // ── 节点 7：交代前的进度 + 源片段编号表（已读 covered / 预告 preview 分开）──────
  const prepareSummary = async (state) => {
    const passed = state.anchors.slice(0, state.prefix.length)
    await notify(state, 'summarizing', [], passed)
    const sourceUnits = [
      ...state.prefix.map((text, i) => ({ id: i + 1, text, kind: 'covered' })),
      ...state.after.map((text, i) => ({ id: state.resume + i + 1, text, kind: 'preview' })),
    ]
    return { sourceUnits, lastPassed: passed }
  }

  // ── 节点 8：交代总结与校验（一次调用同时产出交代与编号对应；无编号交给 buildOnwardHandoff 校验）──
  const summarize = async (state) => {
    const data = reader.summary(state)
    const summaryRaw = (state.prefix.length || state.handedBack)
      ? await ask('自主代读交代', summaryInstruction(data), data)
      : ''
    const parsed = summaryRaw ? parseOnwardSummary(summaryRaw, state.sourceUnits) : null
    const summary = parsed?.content || ''
    if (state.prefix.length && !summary) throw Error('本次未取得代读总结，请重试。')
    return { summaryRaw, parsed: parsed || null, summary }
  }

  // ── 节点 9：终稿拼装 + handoff 补 judgment 段 + onEvent 元数据（位置与亲读原文）────
  const finalize = async (state) => {
    const resume = state.resume
    const summary = state.summary
    const handedBack = !!state.handedBack
    const reason = state.reason || ''
    const quote = resume === null ? '' : state.sentences[resume]
    // 交还时 summary 已经包含“为什么交还 + 后面有什么”，不再单独拼 reason；读到章末没有交还时仍补一句原因。
    const content = handedBack
      ? (summary || reason || '这里可以接着自己读了。')
      : [summary, reason].filter(Boolean).join('\n\n')
    const baseHandoff = state.parsed?.handoff
    const handoff = baseHandoff
      ? { ...baseHandoff, parts: [...(baseHandoff.parts || [])], units: [...(baseHandoff.units || [])] }
      : { version: 1, parts: [], units: [] }
    if (content.length > summary.length) {
      const start = handedBack ? 0 : summary.length
      handoff.parts.push({ start, end: content.length, kind: 'judgment', sourceIds: [] })
    }
    checkStop()
    onEvent({ type: 'guided-reading', meta: { scope: 'onward', runId: state.runId, finished: true, handoff, sourceUnits: state.sourceUnits, coveredSourceText: state.prefix.join('\n'), source: { bookId: message.bookId, bookTitle: message.bookTitle, chapter: message.chapter, chapterUid: message.chapterUid, sourceUrl: request.sourceUrl }, anchors: mergeAnchors(state.anchors.slice(0, state.prefix.length)), resume: quote && {
      bookId: message.bookId, chapter: message.chapter, chapterUid: message.chapterUid,
      sourceUrl: request.sourceUrl, chapterUidInt: request.chapterUidInt, selectedText: quote,
      ...(state.pdf ? { anchors: [state.anchors[resume]] } : {}),
    } } })
    return { content, handoff }
  }

  // ── 节点 10：done 阶段进度（带 summary 与 handoff）；到这里才算完成 ─────────────
  const notifyDone = async (state) => {
    const passed = state.anchors.slice(0, state.prefix.length)
    const resumeAnchors = state.resume === null ? [] : [state.anchors[state.resume]]
    await notify(state, 'done', [], passed, resumeAnchors, state.content, state.handoff)
    return { finished: true, lastPassed: passed }
  }

  // ── 连线：判断后的三分支与循环上限都由状态决定，循环次数由 turn 计数 ───────────
  const routeDecision = (state) => {
    const d = state.decision
    const at = d?.at
    // 顺序与旧版 if/else if 完全一致：next 最优先；review/stop 都要求编号落在已见范围。
    if (d?.action === 'next') return 'next_action'
    if (Number.isInteger(at) && at >= 1 && at <= state.seen && d.action === 'review') return 'review_window'
    if (Number.isInteger(at) && at >= 1 && at <= state.seen && d.action === 'stop' && typeof d.reason === 'string' && d.reason.trim()) return 'stop_action'
    return 'invalid_action'
  }
  const routeAfterNext = (state) => ((state.reason || state.turn >= 20) ? 'wrap_up' : 'load_next_window')
  const routeAfterReview = (state) => (state.turn >= 20 ? 'wrap_up' : 'announce_reading')

  const workflow = new StateGraph(OnwardState)
    .addNode('prepare', prepare)
    .addNode('first_batch', firstBatch)
    .addNode('announce_reading', announceReading)
    .addNode('judge', judge)
    .addNode('next_action', nextAction)
    .addNode('load_next_window', loadNextWindow)
    .addNode('review_window', reviewWindow)
    .addNode('stop_action', stopAction)
    .addNode('invalid_action', invalidAction)
    .addNode('wrap_up', wrapUp)
    .addNode('prepare_summary', prepareSummary)
    .addNode('summarize', summarize)
    .addNode('finalize', finalize)
    .addNode('notify_done', notifyDone)
    .addEdge(START, 'prepare')
    .addEdge('prepare', 'first_batch')
    .addEdge('first_batch', 'announce_reading')
    .addEdge('announce_reading', 'judge')
    .addConditionalEdges('judge', routeDecision, ['next_action', 'review_window', 'stop_action', 'invalid_action'])
    .addConditionalEdges('next_action', routeAfterNext, ['wrap_up', 'load_next_window'])
    .addEdge('load_next_window', 'announce_reading')
    .addConditionalEdges('review_window', routeAfterReview, ['announce_reading', 'wrap_up'])
    .addEdge('stop_action', 'wrap_up')
    .addEdge('invalid_action', END)
    .addEdge('wrap_up', 'prepare_summary')
    .addEdge('prepare_summary', 'summarize')
    .addEdge('summarize', 'finalize')
    .addEdge('finalize', 'notify_done')
    .addEdge('notify_done', END)
  const app = workflow.compile()

  async function* run() {
    // 旧版这一句在 try 外：一开始就被要求停止时直接抛错、不进 finally 的 stopped/error 通知。
    checkStop()
    const runId = randomUUID()
    const startedAt = Date.now()
    runtime.runId = runId
    runtime.startedAt = startedAt
    runtime.lastPassed = []
    runtime.finished = false
    runtime.cancelled = false
    try {
      const finalState = await app.invoke({
        runId, startedAt, pdf,
        sentences: [], anchors: [], cursor: null, eof: false,
        rows: [], seen: 0, turn: 0, notes: [], confirmed: 0, reviewing: false,
        decision: null, resume: null, reason: '', handedBack: false,
        prefix: [], after: [], sourceUnits: [], summaryRaw: '', parsed: null, summary: '',
        handoff: null, content: '', lastPassed: [],
      }, { recursionLimit: 256 })   // 20 轮 × 每轮最多 4 个超步 + 收束/交代节点，留足余量
      runtime.finished = true
      const content = finalState?.content ?? ''
      yield { accumulated: content }
      return content
    } catch (e) {
      runtime.cancelled = e?.code === 'COREAD_USER_STOPPED' || e?.name === 'AbortError'
      throw e
    } finally {
      if (!runtime.finished) {
        let stopped = runtime.cancelled
        try { checkStop() } catch { stopped = true }
        await notify({ runId: runtime.runId, startedAt: runtime.startedAt }, stopped ? 'stopped' : 'error')
      }
    }
  }
  return { app, run }
}
