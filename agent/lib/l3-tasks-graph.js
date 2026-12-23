#!/usr/bin/env node
/**
 * L3 命题递归的 LangGraph 编排（生产路径）。
 *
 * 这里只重写「先跑谁、再跑谁、结果怎么传」：材料渲染、提示词装配、解析、报告读取、
 * 汇总文案、计费/追踪回调全部复用 l3-tasks.js 与 reading-node-agent.js 的既有实现。
 * 与手写版 runTasksPipeline 的边界一致：不碰 fs / graph / LLM SDK，全部由 deps 注入。
 *
 * 和试点版的关键区别：
 * - 跨节点要读写的账本（records、expanded、kidSeq、dispatchPurposes、unusedHits、
 *   exploreCalls、materialChars）全部放进 LangGraph 的 state（状态），节点只返回
 *   「自己这一份更新」；闭包里只剩并发闸、停止标记、流式片段队列这些运行时设施。
 * - 取材按层推进：同一层的 read_report 全部回来、状态合并后，dispatch_children 再统一
 *   派下一层。结果与手写版一致，时序不同；层内派题串行，因此共享父节点时不会重复派题。
 * - 取材并发上限 parallelRequests 仍由一个信号量（callOnce）控制。
 */
import { StateGraph, Annotation, START, END, Send } from '@langchain/langgraph'
import {
  TASK_LIMITS, buildFactCheckBrief, parseFactCheckPlan, buildDispatchBrief, parseDraftTasks,
  buildMergeMessage, buildAggregateMessage, checkCoverage, renumberCitations,
  ROLE_DISPATCH, ROLE_FACT_CHECK, ROLE_MERGE, asSystem, readerAssignment,
} from './l3-tasks.js'
import { readNodeReport } from './reading-node-agent.js'

export const TASKS_GRAPH_NODE_IDS = [
  'r1_fact_check', 'dispatch_roots', 'read_report',
  'dispatch_children', 'merge_up', 'r4_final',
]

const mergeObj = (a, b) => ({ ...(a || {}), ...(b || {}) })
const addNum = (a, b) => (Number(a) || 0) + (Number(b) || 0)

const GraphState = Annotation.Root({
  plan: Annotation(),
  roots: Annotation(),
  nextBranches: Annotation(),
  // 关键账本全部是可交给框架合并的普通值：键是课题号 K-1 / K-1.1。
  records: Annotation({ reducer: mergeObj, default: () => ({}) }),
  dispatchPurposes: Annotation({ reducer: mergeObj, default: () => ({}) }),
  // expanded 用数组存（Set 不是可序列化的状态值）；只在 dispatch 节点里读写。
  expanded: Annotation(),
  kidSeq: Annotation(),
  unusedHits: Annotation(),
  searchTask: Annotation(),
  exploreCalls: Annotation({ reducer: addNum, default: () => 0 }),
  materialChars: Annotation({ reducer: addNum, default: () => 0 }),
  finalText: Annotation(),
})

/**
 * 建一张可编译的图，并返回与 runTasksPipeline 同形的运行器：
 * run() 是 async generator，yield {chunk, accumulated}，return 终稿全文。
 * @param {object} deps 与 runTasksPipeline 完全相同的 deps
 */
export function createTasksGraphRun(deps = {}) {
  const {
    hist = [], persona = '', anchored = '', question: curQuestion = '',
    retrievalQuery = '', answerForm, hits = [], nodeOf = () => null, parentsOf = () => [],
    relevanceConfirmedIds = [], retrievalMatches = [], getTurnIndex,
    complete, stream, judgeSystem = '', checkStop: pollStop = () => {}, log = () => ({}),
    onEvent = () => {}, onRefusal = null, opts = {}, search = null,
  } = deps
  if (typeof complete !== 'function') throw new TypeError('runTasksGraph: 缺少 deps.complete')
  if (typeof stream !== 'function') throw new TypeError('runTasksGraph: 缺少 deps.stream')

  const emit = (evt) => { try { onEvent(evt) } catch {} }
  const lim = { ...TASK_LIMITS, ...(opts || {}) }
  if (!Number.isSafeInteger(lim.parallelRequests) || lim.parallelRequests < 1) throw new RangeError('取材并行数必须是正整数')
  let t0 = Date.now()

  // ── 本轮输入归一：命中 → K-1、K-2…（与手写版同）────────────────────────────
  const live = []
  const relevanceConfirmed = new Set(relevanceConfirmedIds)
  for (const id of new Set(hits)) {
    const node = nodeOf(id)
    if (node) {
      const descriptions = Array.isArray(node.descriptions) ? node.descriptions : node.aliases
      live.push({ id, point: String(node.point || '').trim(), aliases: (descriptions || []).filter(Boolean),
        relevanceConfirmed: relevanceConfirmed.has(id) })
    }
  }
  const points = live.map((h, i) => ({ ...h, kid: 'K-' + (i + 1) }))
  const noHits = points.length === 0
  if (noHits) {
    log('这一轮没有可派题的命中 → 不派题，但仍列核查事实并按需联网')
    emit({ type: 'note', text: '没有命中节点 → 不派题，但仍列核查事实并按需联网' })
  } else if (points.length > 3) {
    log('命中 ' + points.length + ' 个（设计：超过 3 个只记日志，不做硬截断）')
  }

  // ── 运行时设施（不是业务账本）：并发闸、停止标记、流式片段队列 ─────────────
  let stopError
  const checkStop = () => {
    if (stopError) throw stopError
    try { pollStop() } catch (error) {
      stopError = error
      throw error
    }
  }
  let activeRequests = 0
  const requestQueue = []
  /**
   * 取材并发闸（与手写版 callOnce 同语义）：只限制同时在飞的模型调用数。
   * onCount 在真正发出 complete 前调用，让调用方把「探索调用数」记进自己的 state 更新。
   */
  const callOnce = async (o, countExploration = true, onCount = null) => {
    checkStop()
    if (activeRequests < lim.parallelRequests) activeRequests++
    else await new Promise(resolve => requestQueue.push(resolve))
    try {
      checkStop()
      if (countExploration) onCount?.()
      const out = await complete(o)
      checkStop()
      return out
    } catch (error) {
      if (error?.code === 'COREAD_USER_STOPPED') stopError = error
      throw error
    } finally {
      const next = requestQueue.shift()
      if (next) next()
      else activeRequests--
    }
  }

  let fullText = ''
  const chunkQueue = []
  const waiters = []
  const wake = () => { const w = waiters.splice(0); w.forEach((f) => f()) }
  const pushChunk = (piece) => { chunkQueue.push(piece); wake() }
  // 每交出一片，等消费者取走这一片后再拉下一片（相当于手写版的背压）：
  // 否则 LangGraph 会替消费者把整条模型流一口气读到底，停止时还会多拉在途分片。
  let chunkAck = null
  // 消费者（say()）点停止/异常时会 return() 这个生成器。图由 LangGraph 直接驱动，
  // 不依赖我们再去 next()，所以必须用一个本轮内共享的标记让 r4_final 停止拉取模型流。
  let consumerClosed = false
  const stoppedByConsumer = () => Object.assign(new Error('用户停止了本轮回答'), { code: 'COREAD_USER_STOPPED' })

  // ── 工具：下一次子编号（纯函数，账本由 state.kidSeq 提供）──────────────────
  const nextKid = (parentKid, seq) => {
    const n = (seq[parentKid] || 0) + 1
    seq[parentKid] = n
    return parentKid + '.' + n
  }

  /**
   * 派题（往下）：用途留给汇总；返回 { tasks, purposes }，不再直接改外部 Map。
   * 调用方的 exploreCalls 增量通过 onCount 回调记。
   */
  const dispatchDown = async ({ kid, taskText, body, candidates, depth, purposes, onCount }) => {
    checkStop()
    const t = Date.now()
    const currentPurposes = { ...(purposes || {}) }
    try {
      const out = await callOnce({
        kind: '课题派题',
        system: asSystem(judgeSystem, ROLE_DISPATCH),
        contentOnly: true, thinking: false,
        messages: [{
          role: 'user',
          content: buildDispatchBrief({
            question: curQuestion, retrievalQuery, points: candidates,
            version: body, layer: depth, prevTasks: [taskText],
          }),
        }],
        maxTokens: lim.askTokens, temperature: 0,
      }, true, onCount)
      const unusedReasons = new Map(), purposes2 = new Map()
      const tasks = parseDraftTasks(out, candidates.map((c) => c.kid), unusedReasons, purposes2)
      for (const [k, purpose] of purposes2) currentPurposes[k] = purpose
      const brief = [...tasks].map(([k, v]) => k + ':' + (v ? '有题' : `用不上${unusedReasons.has(k) ? '（' + unusedReasons.get(k) + '）' : ''}`)).join('、')
      log(`${kid} 派题 → ${tasks.size}/${candidates.length}${tasks.size ? '（' + brief + '）' : '（没派出来）'}｜${((Date.now() - t) / 1000).toFixed(1)}s`)
      emit({ type: 'dispatch', kid, depth, ms: Date.now() - t, tasks: [...tasks].map(([k, task]) => ({ kid: k, task, ...(purposes2.has(k) ? { purpose: purposes2.get(k) } : {}), ...(!task && unusedReasons.has(k) ? { reason: unusedReasons.get(k) } : {}) })), raw: String(out || '').trim().slice(0, 600) })
      return { tasks, purposes: currentPurposes }
    } catch (e) {
      checkStop()
      log(`${kid} 派题失败：${e.message}（这一层不再往下）`)
      emit({ type: 'note', text: `${kid} 派题失败：${e.message}` })
      return { tasks: new Map(), purposes: currentPurposes }
    }
  }

  // ── 节点 1：R1 事实核查清单（格式错重列一次；启动与派题并行的联网搜索）────────
  const r1FactCheck = async () => {
    checkStop()
    const assignment = readerAssignment(answerForm)
    const readerTurn = assignment ? anchored + '\n\n' + assignment : anchored
    if (assignment) emit({ type: 'note', text: assignment })
    const startedPlan = Date.now()
    const planRequest = {
      kind: '事实核查清单', system: asSystem(judgeSystem, ROLE_FACT_CHECK),
      messages: [...hist, { role: 'user', content: persona },
        { role: 'user', content: buildFactCheckBrief() }, { role: 'user', content: readerTurn }],
      contentOnly: true, thinking: true, maxTokens: lim.verificationTokens,
    }
    let planRaw = '', verifyPoints
    try {
      planRaw = await complete(planRequest)
      try { verifyPoints = parseFactCheckPlan(planRaw) }
      catch (error) {
        emit({ type: 'note', text: '核查清单格式错误，重列一次：' + error.message })
        checkStop()
        planRaw = await complete({ ...planRequest, messages: [...planRequest.messages,
          { role: 'assistant', content: String(planRaw || '') },
          { role: 'user', content: '只重列核查清单：验：具体事实各一行，或待查：无。不能写回答、论点或步骤，不能为通过格式检查一律填无。' }] })
        try { verifyPoints = parseFactCheckPlan(planRaw) }
        catch (remaining) { throw new Error('核查清单重列后格式仍不完整：' + remaining.message) }
      }
    } catch (error) { throw new Error('事实核查清单生成失败：' + error.message, { cause: error }) }
    log(`待联网核查 ${verifyPoints.length} 项（未生成回答路线）`)
    const searchTask = (async () => {
      if (typeof search !== 'function' || !verifyPoints.length) return { text: '', stats: null }
      try {
        const result = await search(verifyPoints)
        return typeof result === 'string' ? { text: result, stats: null } : (result || { text: '', stats: null })
      } catch (error) {
        log(`联网搜索失败（不影响这一轮回答）：${error.message}`)
        return { text: '', stats: { error: error.message } }
      }
    })()
    emit({ type: 'verification-plan', raw: String(planRaw), chars: String(planRaw).length,
      assignment, verify: verifyPoints, ms: Date.now() - startedPlan })
    if (!noHits) emit({ type: 'section', text: '② 读取相关旧讨论' })
    return { plan: { planRaw, verifyPoints, assignment, readerTurn }, searchTask }
  }

  // ── 节点 2：顶层派题（一次调用决定哪些命中要取材、各取什么）────────────────
  const dispatchRoots = async (state) => {
    checkStop()
    let exploreDelta = 0
    let purposes = state.dispatchPurposes || {}
    let tasks = new Map()
    if (!noHits) {
      const d = await dispatchDown({ kid: '当前问题', taskText: '', body: '',
        candidates: points.map((p) => ({ ...p, depth: 0, askedBy: '' })), depth: 0,
        purposes, onCount: () => { exploreDelta++ } })
      tasks = d.tasks
      purposes = d.purposes
    }
    const roots = []
    const unusedHits = [...(state.unusedHits || [])]
    for (const p of points) {
      const t = tasks.get(p.kid)
      if (!t) {
        unusedHits.push(p.id)
        emit({ type: 'ask', kid: p.kid, depth: 0, skipped: '用不上' })
        continue
      }
      roots.push({ ...p, depth: 0, askedBy: '', taskText: t })
    }
    return { roots, nextBranches: roots, dispatchPurposes: purposes, unusedHits, exploreCalls: exploreDelta }
  }

  // ── 节点 3：R2 选读 + 交付（每条枝一个并行实例；由 Send 扇出）─────────────────
  const readReportNode = async (state) => {
    const b = state.branch
    const { kid, id, point, aliases, depth, askedBy, taskText } = b
    const node = nodeOf(id)
    const base = { kid, id, depth, point, aliases, askedBy, taskText }
    if (!node) {
      return { records: { [kid]: { ...base, hasReport: false, own: '', summary: '', refused: false, kids: [] } } }
    }
    const t1 = Date.now()
    let materialChars = 0
    let exploreDelta = 0
    let got
    try {
      const report = await readNodeReport({ original: node,
        candidate: { kid, matchedMaterial: retrievalMatches.find(m => m.id === id)?.matchedText || '',
          clues: node.descriptions || node.aliases || [] },
        question: curQuestion, task: taskText, purpose: state.dispatchPurposes?.[kid] || '',
        askedBy: depth === 0 ? '' : askedBy, maxTokens: lim.reportTokens,
        checkStop, judgeSystem, complete: (o) => callOnce(o, true, () => { exploreDelta++ }),
        ...(getTurnIndex ? { getIndex: getTurnIndex } : {}),
        diagnostic: (kind, data) => {
          if (data.result?.turns) materialChars += JSON.stringify(data.result).length
          emit({ type: 'read', kid, depth, kind, ...data })
        },
      })
      got = { report }
    } catch (error) {
      checkStop()
      if (error?.code === 'COREAD_USER_STOPPED') throw error
      got = { reason: error.message }
      log(`R2 ${kid} 选读失败：${error.message}`)
    }
    const counters = { exploreCalls: exploreDelta, materialChars }
    if (!got.report) {
      emit({ type: 'report', ok: false, reason: got.reason, kid, point, depth, task: taskText, askedBy: askedBy || '', materialChars, truncated: false, ms: Date.now() - t1 })
      return { records: { [kid]: { ...base, hasReport: false, own: '', summary: '', refused: false, kids: [] } }, ...counters }
    }
    const mine = { ...got.report, task: taskText }
    log(`R2 ${kid}｜${mine.refused ? '拒绝交付' : '交付 ' + String(mine.body || '').length + ' 字'}｜题：${String(taskText).slice(0, 36)}`)
    emit({
      type: 'report', kid, point, depth, task: taskText, askedBy: askedBy || '',
      taskFrom: depth === 0 ? 'R1' : (askedBy || ''), materialChars, truncated: false, ms: Date.now() - t1,
      body: mine.body, refused: !!mine.refused, refuseWhy: mine.refuseWhy || '', aliases: aliases || [],
    })
    if (mine.refused) {
      const r = { kid, nodeId: id, point, aliases: aliases || [], why: mine.refuseWhy || '', question: taskText || '', depth }
      if (typeof onRefusal === 'function') { try { onRefusal(r) } catch {} }
      emit({ type: 'mismatch', kid, askedBy: askedBy || '', task: taskText, point: point || '', body: mine.body || '' })
      return { records: { [kid]: { ...base, hasReport: true, own: '', summary: '', refused: true, kids: [] } }, ...counters }
    }
    const own = String(mine.body || '').trim()
    return { records: { [kid]: { ...base, hasReport: true, own, summary: own, refused: false, kids: [] } }, ...counters }
  }

  // ── 节点 4：给刚交付的枝条派父题（层内串行决定 → 下一层 Send 扇出）──────────
  const dispatchChildren = async (state) => {
    checkStop()
    const records = state.records || {}
    const frontier = state.nextBranches || []
    const expandedSet = new Set(state.expanded || [])
    const unusedSet = new Set(state.unusedHits || [])
    const kidSeq = { ...(state.kidSeq || {}) }
    let purposes = state.dispatchPurposes || {}
    let exploreDelta = 0
    const nextBranches = []
    const recUpdates = {}
    for (const b of frontier) {
      const rec = records[b.kid]
      if (!rec || rec.refused || !rec.own) continue
      if (b.depth >= lim.maxDepth) continue
      const candidates = []
      for (const pid of (parentsOf(b.id) || [])) {
        if (!pid) continue
        if (expandedSet.has(pid)) {
          if (unusedSet.has(pid)) log(b.kid + ' 的候选 ' + pid + ' 因顶层「用不上」被整轮屏蔽（材料没读）')
          continue
        }
        const n = nodeOf(pid)
        if (!n) continue
        candidates.push({ kid: nextKid(b.kid, kidSeq), id: pid, point: String(n.point || '').trim(),
          aliases: (n.aliases || []).filter(Boolean), depth: b.depth + 1, askedBy: b.kid })
      }
      if (!candidates.length) continue
      const d = await dispatchDown({ kid: b.kid, taskText: b.taskText, body: rec.own, candidates, depth: b.depth,
        purposes, onCount: () => { exploreDelta++ } })
      purposes = d.purposes
      const assigned = []
      for (const c of candidates) {
        const t = d.tasks.get(c.kid)
        if (!t) { emit({ type: 'ask', kid: c.kid, depth: c.depth, skipped: '用不上' }); continue }
        if (expandedSet.has(c.id)) {
          const text = c.kid + ' 已由本轮其他分支派题，跳过重复取材'
          log(text); emit({ type: 'note', text }); continue
        }
        expandedSet.add(c.id)
        assigned.push({ ...c, taskText: t })
      }
      if (assigned.length) {
        recUpdates[b.kid] = { ...rec, kids: assigned.map((a) => a.kid) }
        nextBranches.push(...assigned)
      }
    }
    return {
      nextBranches,
      expanded: [...expandedSet],
      kidSeq,
      dispatchPurposes: purposes,
      exploreCalls: exploreDelta,
      ...(Object.keys(recUpdates).length ? { records: recUpdates } : {}),
    }
  }

  // ── 节点 5：回归汇总（从最深层往上一层，逐层并；不是 R4）───────────────────
  const mergeUp = async (state) => {
    checkStop()
    const records = { ...(state.records || {}) }
    const depths = Object.values(records).map((r) => r.depth || 0)
    const deepest = depths.length ? Math.max(...depths) : 0
    for (let depth = Math.min(lim.maxDepth, deepest) - 1; depth >= 0; depth--) {
      for (const kid of Object.keys(records)) {
        const rec = records[kid]
        if (rec.depth !== depth || !Array.isArray(rec.kids) || !rec.kids.length) continue
        const kidsWithSummary = rec.kids.map((k) => records[k]).filter((k) => k && k.summary)
        if (!kidsWithSummary.length) {
          log(rec.kid + ' 没有可合并的回归（孩子都没交）→ 直接把自己的交付往上传')
          continue
        }
        const merged = buildMergeMessage({ own: rec.own, kids: kidsWithSummary.map((k) => ({ kid: k.kid, summary: k.summary })) })
        emit({ type: 'aggregate', kid: rec.kid, depth, message: merged })
        const t = Date.now()
        try {
          const out = await callOnce({ kind: '课题汇总', system: asSystem(judgeSystem, ROLE_MERGE),
            messages: [{ role: 'user', content: merged }], maxTokens: lim.reportTokens, contentOnly: true }, false)
          const txt = String(out || '').trim()
          log(rec.kid + ' 汇总：' + txt.length + ' 字（回归层，不流给用户，' + ((Date.now() - t) / 1000).toFixed(1) + 's）')
          emit({ type: 'report', kid: rec.kid, point: '', depth, task: '（回归汇总）', body: txt, refused: false, merged: kidsWithSummary.map((k) => k.kid), ms: Date.now() - t })
          records[kid] = { ...rec, summary: txt || rec.own }
        } catch (e) {
          checkStop()
          log(rec.kid + ' 汇总失败：' + e.message + '（直接把交付往上传）')
          records[kid] = { ...rec, summary: rec.own }
        }
      }
    }
    return { records }
  }

  // ── 节点 6：R4 终稿（唯一流式给用户看的东西；消费搜索、重排引用、发统计）───────
  const r4Final = async (state) => {
    checkStop()
    const records = state.records || {}
    const roots = state.roots || []
    const finalReports = []
    for (const b of roots) {
      const rec = records[b.kid]
      if (rec?.summary) finalReports.push({ kid: b.kid, task: '', body: rec.summary, purpose: state.dispatchPurposes?.[b.kid] || '' })
    }

    // 「真读到」= 这一轮取到料、并交上了东西的节点。按树的根→子顺序排一遍，结果不随网络快慢变。
    const usedSeen = new Set()
    const usedIds = []
    const walk = (kid) => {
      const r = records[kid]
      if (!r || usedSeen.has(r.id)) return
      if (r.summary) { usedSeen.add(r.id); usedIds.push(r.id) }
      for (const k of r.kids || []) walk(k)
    }
    for (const b of roots) walk(b.kid)
    const usedHits = points.filter((p) => usedSeen.has(p.id)).map((p) => p.id)
    if (usedIds.length) log('本轮真读到 ' + usedIds.length + ' 个：' + usedIds.join('、') + '（图命中只亮这些）')
    emit({ type: 'used', nodes: usedIds, hits: usedHits })

    const searched = await state.searchTask
    checkStop()
    const searchText = String(searched?.text || '')
    if (searched?.stats) {
      const s = searched.stats
      if (s.error) log('这一轮没联网：' + s.error)
      else log('联网查了 ' + s.queries + ' 处' + (s.requests > s.queries ? '（拆成 ' + s.requests + ' 次）' : '') + ' → ' + s.kept + ' 条可用（' + s.ms + 'ms，' + s.chars + ' 字进终稿）')
      emit({ type: 'search', queries: s.queries, requests: s.requests, results: s.results, kept: s.kept, chars: s.chars, ms: s.ms, split: s.split || 0, error: s.error || '' })
    }
    const searchItems = Array.isArray(searched?.items) ? searched.items : []
    const readerTurn = state.plan?.readerTurn ?? anchored
    const r4Message = buildAggregateMessage({ reports: finalReports, search: searchText })
    emit({ type: 'aggregate', message: r4Message })
    fullText = ''
    if (consumerClosed) throw stoppedByConsumer()
    const source = stream({ kind: '主回复', messages: [
      ...hist, { role: 'user', content: persona }, { role: 'user', content: r4Message }, { role: 'user', content: readerTurn },
    ] })
    const iterator = source[Symbol.asyncIterator]()
    while (true) {
      const step = await iterator.next()
      // 消费者已经走了：不再收、不再 push。先关掉这层生成器再退出，后面的 final/live/stats 也不发。
      if (consumerClosed) { try { await iterator.return?.() } catch {}; throw stoppedByConsumer() }
      if (step.done) break
      const piece = step.value
      if (piece && piece.accumulated) fullText = piece.accumulated
      pushChunk(piece)
      await new Promise((resolve) => {
        chunkAck = resolve
        if (consumerClosed) resolve()
      })
      if (consumerClosed) { try { await iterator.return?.() } catch {}; throw stoppedByConsumer() }
    }
    log('终稿 ' + fullText.length + ' 字（搜索结果 + ' + finalReports.length + ' 份旧讨论汇总）')
    let roundItems = []
    if (searchItems.length) {
      const cited = new Set([...String(fullText).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))
      const bad = [...cited].filter((n) => !searchItems.some((it) => it.n === n))
      if (bad.length) log('终稿里有 ' + bad.length + ' 处编号对不上材料（' + bad.join('、') + '），原样留着、不改成链接')
      const re = renumberCitations(fullText, searchItems)
      fullText = re.text
      roundItems = re.items
      if (roundItems.length) log('终稿引到 ' + roundItems.length + ' 条材料，已按出现先后重排为 [1]…[' + roundItems.length + ']（这一轮印了 ' + searchItems.length + ' 条）')
      else log('终稿一处材料都没引（这一轮虽然查到了）')
    }
    emit({ type: 'final', text: fullText, coverage: [], ...(lim.finalLabel ? { label: lim.finalLabel } : {}), ...(lim.finalShown === false ? { shown: false } : {}) })
    if (roundItems.length) emit({ type: 'sources', items: roundItems })

    // 跨轮继承增量：成功上报的来路节点（depth ≥ 1）；没起作用的 = 交付被拒 + 顶层判「用不上」。
    const allRecords = Object.values(records)
    const liveUp = []
    const liveSeen = new Set()
    for (const id of usedIds) {
      const rec = allRecords.find((r) => r.id === id && (r.depth || 0) >= 1)
      if (rec && !liveSeen.has(rec.id)) { liveSeen.add(rec.id); liveUp.push(rec.id) }
    }
    const refusedIds = allRecords.filter((r) => r.refused).map((r) => r.id)
    const deadNodes = new Set([...refusedIds, ...(state.unusedHits || [])])
    if (liveUp.length) log('本轮有效来路 ' + liveUp.length + ' 个：' + liveUp.join('、') + '（下一轮同栈继续时可继承）')
    if (deadNodes.size) log('本轮没起作用 ' + deadNodes.size + ' 个：' + [...deadNodes].join('、') + '（从继承集合里去掉）')
    emit({ type: 'live', nodes: [...liveUp], failed: [...deadNodes] })

    // 以下统计全部从 state 账本推导，和手写版的口径一致。
    const reports = allRecords.filter((r) => r.hasReport)
    const kept = reports.filter((r) => !r.refused).map((r) => ({ kid: r.kid, body: r.own, refused: false }))
    const refusedCount = reports.filter((r) => r.refused).length
    const cov = checkCoverage(fullText, kept)
    log('终稿 ' + fullText.length + ' 字｜登记 ' + reports.length + ' 份（拒绝 ' + refusedCount + '）｜疑似丢弃 ' + cov.dropped.length)
    emit({
      type: 'stats',
      text: '命中 ' + points.length + ' 个｜探索调用 ' + (state.exploreCalls || 0) + ' 次（材料约 ' + Math.round((state.materialChars || 0) * lim.tokenPerChar) + ' token）'
        + '｜登记 ' + reports.length + ' 份｜全程 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's'
        + (refusedCount ? '｜⚠️ 概述与正文不一致 ' + refusedCount + ' 个' : '')
        + (refusedCount ? '｜🛑 拒绝交付 ' + refusedCount + ' 个' : ''),
    })
    return { finalText: fullText }
  }

  // ── 连线 ───────────────────────────────────────────────────────────────────
  const workflow = new StateGraph(GraphState)
    .addNode('r1_fact_check', r1FactCheck)
    .addNode('dispatch_roots', dispatchRoots)
    .addNode('read_report', readReportNode)
    .addNode('dispatch_children', dispatchChildren)
    .addNode('merge_up', mergeUp)
    .addNode('r4_final', r4Final)
    .addEdge(START, 'r1_fact_check')
    .addConditionalEdges('r1_fact_check', () => (noHits ? 'r4_final' : 'dispatch_roots'), ['dispatch_roots', 'r4_final'])
    .addConditionalEdges('dispatch_roots', (s) => ((s.roots || []).length
      ? s.roots.map((b) => new Send('read_report', { branch: b })) : 'r4_final'), ['read_report', 'r4_final'])
    .addEdge('read_report', 'dispatch_children')
    .addConditionalEdges('dispatch_children', (s) => ((s.nextBranches || []).length
      ? s.nextBranches.map((b) => new Send('read_report', { branch: b })) : 'merge_up'), ['read_report', 'merge_up'])
    .addEdge('merge_up', 'r4_final')
    .addEdge('r4_final', END)
  const app = workflow.compile()

  async function* run() {
    t0 = Date.now()
    consumerClosed = false
    let done = false, failure = null, finalState = null
    const invokeP = app.invoke({
      records: {}, roots: [],
      // 命中节点一开始就算「已访问」：它们不会再被当成别人的父节点重复取材。
      expanded: points.map((p) => p.id),
      kidSeq: {}, unusedHits: [], dispatchPurposes: {},
      exploreCalls: 0, materialChars: 0,
    }).then(
      (r) => { finalState = r; done = true; wake() },
      (e) => { failure = e; done = true; wake() },
    )
    try {
      while (true) {
        if (chunkQueue.length) {
          yield chunkQueue.shift()
          // 消费者取走这一片后再放行 r4_final 拉下一片。消费者若在这时 return()，
          // 这里不会恢复执行，由 finally 统一放行并置 consumerClosed。
          if (chunkAck) { const ack = chunkAck; chunkAck = null; ack() }
          continue
        }
        if (done) { await invokeP; if (failure) throw failure; return finalState?.finalText ?? fullText }
        await new Promise((res) => waiters.push(res))
      }
    } finally {
      consumerClosed = true
      if (chunkAck) { const ack = chunkAck; chunkAck = null; ack() }
    }
  }
  return { app, run }
}
