#!/usr/bin/env node
/**
 * 固定范围代读的 LangGraph 编排（与旧 runGuidedReading 同形）。
 *
 * 只重写「先跑谁、再跑谁、结果怎么传」：读源、视频润色、观点归属、引述核查、
 * 分段校验、前提核查、逐段检索/旧讨论材料准备、逐段观点生成、全文概括/归并、
 * 组装输出都是图上的真实节点；提示词、解析、校验、模型调用工厂全部复用
 * guided-reading.js 的既有实现，不在这里另写一份。
 *
 * 关键状态放 LangGraph 的 state（源文、归属、分段计划、核查、各段材料与结果、
 * 概括重试等）；进度回调、诊断事件、读提问工具、已完成段数计数这些外部副作用
 * 留在闭包里。重试用条件边回环：分段 2 次、每段观点 2 次、全文概括 2 次。
 *
 * 与旧版的执行时序差异（结果与调用顺序在确定性假模型下一致）：
 * - 各段材料由 Send 并行准备，全部回来后再统一开始逐段写作；旧版同理（Promise.all）。
 * - 分段/概括的重试由条件边表达，不再在节点内部写 for 循环；每段失败后等本轮
 *   已返回的分支汇合，再由条件边 Send 重试；个别慢段的重试可能晚一轮发出。
 * - 多段各自的 retrievalNotice 在输出时按段序去重拼接（旧版按完成先后累积）。
 */
import { StateGraph, Annotation, START, END, Send } from '@langchain/langgraph'
import {
  resolveReadingSource, readingUnits, polishVideoTranscript, attributionPrompt, validateCitations,
  verifyCitations, verifyReadingClaims, segmentPromptOf, validateReadingPoints, validateReadingBite,
  buildBitePrompt, historyForPrompt, biteBudget, pickDiscussions, salvageReadingBite,
  dropRepeatedHighlights, renderReadingResult, readingBurden, buildWholeSummaryPrompt,
  buildVideoReportPrompt, finishVideoReport, withBiteRetryPrompt, withSummaryRetryPrompt, createGuidedReadingCall,
  rethrowReadingFailure, deliveryError, text, json, skeletonOf, MAX_BITE_ATTEMPTS,
  VIDEO_DECISION_PROMPT, videoReportPlan, readingDiscussionQuery, videoSummaryContext, needsReadingSummary, assembleReadingSections,
  readingDirectionOf, isDeepReadingRequest, videoReadingPlan,
} from './guided-reading.js'
import { collectReadingDiscussionReports, prepareVideoMaterials } from './reading-discussion-reports.js'
import { normalizeReadingAnchors } from '../../extension/shared/guided-reading-model.js'

export const GUIDED_READING_GRAPH_NODE_IDS = [
  'resolve_source', 'polish_video', 'attribute_citations', 'verify_citations', 'segment', 'segment_ready',
  'verify_claims', 'prepare_part', 'after_materials', 'video_report', 'start_sections', 'generate_section',
  'collect_section_attempts', 'finalize_sections', 'summary', 'merge_sections', 'assemble_final', 'segment_failed',
]

const mergeObj = (a, b) => ({ ...(a || {}), ...(b || {}) })

const GraphState = Annotation.Root({
  source: Annotation(),
  purpose: Annotation(),
  direction: Annotation(),
  citations: Annotation(),
  plan: Annotation(),
  segmentAttempt: Annotation(),
  segmentIssue: Annotation(),
  claims: Annotation(),
  verifyResult: Annotation(),
  // 各段材料/结果/状态都按段下标存成普通对象：可并进 state，也可被框架存下来。
  materials: Annotation({ reducer: mergeObj, default: () => ({}) }),
  sectionRuns: Annotation({ reducer: mergeObj, default: () => ({}) }),
  sectionResults: Annotation({ reducer: mergeObj, default: () => ({}) }),
  pendingSections: Annotation(),
  orderedSections: Annotation(),
  summaryAttempt: Annotation(),
  summaryIssue: Annotation(),
  summaryResult: Annotation(),
  readerIntroduction: Annotation(),
  reportDiscussionIds: Annotation(),
  sections: Annotation(),
  rendered: Annotation(),
})

/** 本段的核查结论（只带本段相关的那几条）。 */
const verificationForPart = (claims, verifyResult, partIndex) => (claims || []).flatMap((c) => {
  if (c.part !== partIndex) return []
  const checked = (verifyResult?.checked || []).find(v => v.id === c.id)
  return checked ? [{ claim: c.claim, status: checked.status, finding: checked.finding, sourceIds: checked.sourceIds || [] }] : []
})

/** 本段核查用到的来源条目。 */
const sourcesForPart = (claims, verifyResult, partIndex) => [...new Set(verificationForPart(claims, verifyResult, partIndex).flatMap(v => v.sourceIds))]
  .map(n => (verifyResult?.evidence?.items || []).find(s => s.n === n)).filter(Boolean)

const citationPrompts = list => list.map(({ quote, speaker, stance, check }) =>
  ({ quote, speaker, stance, ...(check ? { check } : {}) }))

// Send 的参数也会进入调用记录。不要给每段各存一份全文、所有候选、所有成稿和重试记录。
export function readingPreparationInput(state, partIndex, grouped) {
  const part = state.plan.parts[partIndex]
  const partText = state.source.units.slice(part.from - 1, part.to).map(u => u.text).join('\n')
  const partSkeleton = skeletonOf(partText)
  const partCitations = (state.citations || []).filter(c => partSkeleton.includes(skeletonOf(c.quote)))
  return { purpose: state.purpose, prepTask: { partIndex, part, partText, partCitations, grouped } }
}

export function readingSectionInput(state, task, video) {
  const { index, attempt = 0, issue = '' } = task
  const { parts, overall, structure } = state.plan
  const { partBite, partCitations, prepared, discussions } = state.materials[index]
  const readerOverview = !video && index === parts.length - 1 ? {
    sections: parts.map(p => ({ claim: p.claim })),
    reports: parts.flatMap((_, i) => state.materials[i].prepared.reports.map(r => ({ section: i + 1, ...r }))),
  } : undefined
  return { purpose: state.purpose, sectionTask: {
    index, total: parts.length, attempt, issue, lastValue: state.sectionRuns?.[index]?.lastValue,
    partBite, partCitations, discussions, reports: prepared.reports, notice: prepared.notice,
    overall, structure, sourceTitle: state.source.title, budget: biteBudget(parts[index], state.source.units),
    history: historyForPrompt(parts.slice(0, index)), readerOverview,
    verification: verificationForPart(state.claims, state.verifyResult, index),
    partSources: sourcesForPart(state.claims, state.verifyResult, index),
    ...(state.direction ? { direction: state.direction } : {}),
  } }
}

/**
 * 建一张固定范围代读的 LangGraph 图，并返回 { app, run }。
 * deps 与旧 runGuidedReading 完全同形；run() 是 async generator，
 * yield { accumulated } 一次并 return 同一份 rendered，行为与旧版同形。
 */
export function createGuidedReadingRun(deps = {}) {
  const {
    request, message, complete, search, retrieve, nodeOf, checkStop = () => {},
    onEvent = () => {}, log = () => {}, readerProfile = '', progress = async () => {},
    audit = null, attribution = false,
  } = deps
  const video = request?.scope === 'video'
  const deepReading = isDeepReadingRequest(request)

  // 进度是纯展示，失败/超时都不许影响代读本身。
  const notify = async (payload) => { try { await progress(payload) } catch {} }
  // 诊断记录不参与正文判定；记录失败也不能触发模型重写。
  const diagnostic = (kind, data) => {
    try { onEvent({ type: 'reading-step', kind, raw: '', data }) } catch {}
  }
  const call = createGuidedReadingCall({ complete, checkStop, onEvent, deepReading })
  const prepareReports = deps.prepareDiscussionReports || collectReadingDiscussionReports
  const groupVideo = state => video && state.plan.parts.length > 1 && !deps.prepareDiscussionReports
  let completedSections = 0
  let introLogged = false

  // ── ① 读源（视频另走润色节点）────────────────────────────────────────────────
  const resolveSource = async () => {
    const source = await resolveReadingSource(request, message, { chapterText: deps.chapterText, loadUrl: deps.loadUrl, checkStop })
    checkStop()
    return { source, purpose: text(request.intent), direction: readingDirectionOf(request.recommendation) }
  }

  // ── ② 视频字幕润色（失败按原字幕读；停止/网络/致命错误必须抛出）──────────────
  const polishVideo = async (state) => {
    let source = state.source
    if (video) {
      try {
        // 润色改动台账：每次改字尝试都记下来；带来源，写失败不影响代读。
        const auditPolish = typeof audit === 'function'
          ? (rows) => { try { audit(rows.map(row => ({ ...row, scope: source.scope, title: source.title, url: source.url }))) } catch {} }
          : null
        const polished = await polishVideoTranscript(call, source.text, log, { audit: auditPolish })
        if (polished) source = { ...source, text: polished, units: readingUnits(polished) }
      } catch (e) {
        rethrowReadingFailure(e)
        checkStop()   // 用户点了停止：把"停止"抛出去，别当成润色失败继续读
        log('视频原文断句未完成，按原字幕代读：' + ((e && e.message) || e))
      }
    }
    checkStop()
    return { source }
  }

  // ── ③ 观点归属（独立一次调用；失败按整篇作者主张处理）──────────────────────
  const attributeCitations = async (state) => {
    const source = state.source
    let citations = state.citations || []
    if (attribution === true && source.text.length >= 300) {
      try {
        const raw = await call('观点归属', attributionPrompt(source.title, source.text), 4096, { parse: false })
        citations = validateCitations(raw, source.text)
        log(citations.length
          ? `观点归属：标出 ${citations.length} 处整段引述/他人主张`
          : '观点归属：没有需要单独标的引述（整段按作者本人主张处理）')
      } catch (e) {
        rethrowReadingFailure(e)
        log(`观点归属标注未完成，按整篇都是作者主张处理：${e.message}`)
      }
    }
    return { citations }
  }

  // ── ④ 引述核查（有引述且有搜索能力时才核；失败全部按未核实）────────────────
  const verifyCitationChecks = async (state) => {
    let citations = state.citations || []
    if (citations.length && typeof search === 'function') {
      try {
        citations = await verifyCitations({ call, search, checkStop, citations })
        const counts = citations.reduce((acc, c) => { acc[c.check?.status || '未核实'] = (acc[c.check?.status || '未核实'] || 0) + 1; return acc }, {})
        log(`引述核查：${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join('，')}`)
      } catch (e) {
        rethrowReadingFailure(e)
        citations = citations.map(c => ({ ...c, check: { status: '未核实', finding: '本轮引述核查未完成，不能据此判断这段引文真伪。' } }))
        log(`引述核查未完成，全部按未核实处理：${e.message}`)
      }
    }
    return { citations }
  }

  // ── ⑤ 分段（一次尝试一个节点；失败由条件边回环重试，最多 MAX_BITE_ATTEMPTS 次）──
  const segment = async (state) => {
    if (!introLogged) {
      introLogged = true
      log(`固定范围代读：${state.source.text.length} 字符，${state.source.units.length} 个定位单元，逐段读`)
    }
    const attempt = state.segmentAttempt || 0
    const source = state.source
    const citations = state.citations || []
    const issueMsg = state.segmentIssue?.message || ''
    const prompt = segmentPromptOf({ source, citations, issue: issueMsg, videoDecision: video ? VIDEO_DECISION_PROMPT : '', purpose: state.purpose, direction: state.direction, deepReading })
    let plan = null
    let issue = null
    try {
      const response = await call('代读分段', prompt, 16384)
      if (video) {
        plan = videoReadingPlan(response, source, { deepReading, attempt })
        diagnostic('视频阅读方式', { mode: plan.mode || 'guided', reason: text(response.reason), ...(deepReading ? { deepReading: true } : {}) })
      } else {
        plan = validateReadingPoints(response, source)
      }
      return { plan, segmentIssue: null }
    } catch (e) {
      rethrowReadingFailure(e)
      issue = e
      plan = null
    }
    // 与旧版同：每一次失败都记日志与事件，然后用条件边决定是否再来一版。
    log(`代读分段第${attempt + 1}版未通过：${issue.message}`)
    onEvent({ type: 'reading-step', kind: `分段第${attempt + 1}版未通过`, raw: issue.message })
    const failure = { message: issue?.message || String(issue), name: issue?.name || 'Error', ...(issue?.code ? { code: issue.code } : {}) }
    return { plan: null, segmentIssue: failure, segmentAttempt: attempt + 1 }
  }

  /** 分段两次都没过：重建错误类型后抛旧版同款 deliveryError。 */
  const segmentFailed = async (state) => {
    const failure = state.segmentIssue || { message: '', name: 'Error' }
    const cause = failure.name === 'SyntaxError'
      ? new SyntaxError(failure.message || '')
      : Object.assign(new Error(failure.message || ''), failure.code ? { code: failure.code } : {})
    throw deliveryError(cause, state.source?.scope)
  }

  /** 分段成功后的派生账本：units 用分段结果、claims 编号、默认核查结果、首条进度。 */
  const segmentReady = async (state) => {
    checkStop()
    const plan = state.plan
    const source = { ...state.source, units: plan.units }
    const parts = plan.parts
    const citations = state.citations || []
    if (citations.length) log(`观点归属：${citations.length} 处引述随结果带给页面`)
    log(`代读分段：${parts.length} 段（按大块）；含需核事实 ${parts.filter(p => p.check).length} 段`)
    // 让侧栏立刻知道"共几段"。
    await notify({ done: 0, total: parts.length, title: '' })
    const claims = []
    for (const [i, part] of parts.entries()) {
      if (part.check) claims.push({ id: `C${claims.length + 1}`, claim: part.claim, query: part.check.query, part: i })
    }
    return {
      source, claims,
      verifyResult: { evidence: { items: [], text: '', stats: {} }, checked: [], sourceIds: [] },
    }
  }

  // ── ⑥ 前提核查（只查标了 check 的段；失败不拦代读，保留未核实）──────────────
  const verifyClaims = async (state) => {
    const claims = state.claims || []
    let verifyResult = state.verifyResult || { evidence: { items: [], text: '', stats: {} }, checked: [], sourceIds: [] }
    if (claims.length) {
      try {
        verifyResult = await verifyReadingClaims({ call, search, checkStop, claims })
      } catch (e) {
        rethrowReadingFailure(e)
        log(`代读核查未完成，按未核实处理：${e.message}`)
        verifyResult = { evidence: { items: [], text: '', stats: { error: e.message } }, sourceIds: [],
          checked: claims.map(c => ({ id: c.id, status: '未核实', sourceIds: [], finding: '本轮联网核查未完成，不能据此判断该说法不存在或已被证伪。' })) }
      }
    }
    checkStop()
    return { verifyResult }
  }

  // ── ⑦ 各段检索 + 旧讨论材料准备（Send 并行；每段一个实例）──────────────────
  const preparePart = async (state) => {
    checkStop()
    const { partIndex: i, part, partText, partCitations, grouped } = state.prepTask
    const number = i + 1
    let retrievalNotice = ''
    let discussions = []
    let retrievalStatus = 'not_configured'
    let retrievalError = ''
    let matches = []
    const query = readingDiscussionQuery(part, state.purpose)
    try {
      if (typeof retrieve === 'function') {
        matches = await retrieve(query)
        discussions = pickDiscussions(matches, nodeOf)
        retrievalStatus = 'ok'
      }
    } catch (e) {
      rethrowReadingFailure(e)
      retrievalStatus = 'error'
      retrievalError = e.message
      log(`第${number}段旧讨论查找未完成：${e.message}`)
      retrievalNotice = '本轮部分旧讨论查找未完成；没有据此推断你过去的理解。'
    }
    diagnostic('代读旧讨论输入', { number, from: part.from, to: part.to, claim: part.claim,
      retrievalStatus, retrievalError,
      matches: (Array.isArray(matches) ? matches : []).map(m => ({ id: m?.id, score: m?.score, ...(m?.matchedText ? { matchedText: m.matchedText } : {}) })),
      discussions })
    checkStop()
    if (request.scope === 'video' && retrievalStatus === 'ok' && deps.recordReadingFeedback) {
      await deps.recordReadingFeedback({ query, matches, complete })
      checkStop()
    }
    // 这一段的原文（逐字）同时交给提示词、校验与"最后一版照收"。
    const partBite = { ...part, text: partText }
    if (grouped) return { materials: { [i]: {
      matches: discussions.map(({ id }) => ({ id, matchedText: matches.find(m => m.id === id)?.matchedText })),
      retrievalNotice, partCitations, partBite,
    } } }
    const prepared = await prepareReports({
      bite: partBite, discussions, matches, nodeOf, complete, intent: state.purpose, video, checkStop,
      diagnostic: (kind, data) => diagnostic(kind, { number, ...data }),
    })
    checkStop()
    const finalDiscussions = prepared.discussions
    if (prepared.notice) retrievalNotice = [...new Set([retrievalNotice, prepared.notice].filter(Boolean))].join('；')
    const material = { discussions: finalDiscussions, prepared: { reports: prepared.reports, notice: prepared.notice },
      retrievalNotice, partCitations, partBite }
    return { materials: { [i]: material } }
  }

  /** 材料齐备后的分流：视频 report 整篇只写一个总体判断，其余进逐段生成。 */
  const afterMaterials = async state => {
    if (!groupVideo(state)) return {}
    checkStop()
    const ordered = state.plan.parts.map((_, i) => {
      const item = state.materials[i]
      return { ...item, discussions: pickDiscussions(item.matches, nodeOf) }
    })
    const materials = await prepareVideoMaterials(ordered, { nodeOf, complete, intent: state.purpose, checkStop, diagnostic })
    checkStop()
    return { materials: { ...materials } }
  }

  // ── ⑧ 视频 report：整篇只写一段总体判断（仍复用已准备的旧讨论报告）────────────
  const videoReport = async (state) => {
    checkStop()
    const material = state.materials[0]
    const { prepared, partBite, partCitations } = material
    diagnostic('代读旧讨论写作输入', { number: 1, reports: prepared.reports, notice: prepared.notice,
      reportChars: JSON.stringify(prepared.reports).length })
    const report = await call('代读视频总体判断', buildVideoReportPrompt({
      source: state.source, partText: partBite.text, plan: state.plan, purpose: state.purpose, prepared,
      partCitationPrompt: citationPrompts(partCitations), readerProfile, direction: state.direction,
    }))
    const { body: readerIntroduction, usedDiscussionIds: reportDiscussionIds } = finishVideoReport(report, prepared.reports, state.purpose)
    diagnostic('代读总体判断采用', { usedDiscussionIds: reportDiscussionIds })
    await notify({ done: 1, total: 1, title: '总体判断' })
    return { readerIntroduction, reportDiscussionIds }
  }

  // ── ⑨ 逐段观点生成：每次尝试一个节点实例；失败段由条件边 Send 重试 ────────────
  const startSections = async (state) => {
    checkStop()
    const parts = state.plan.parts
    return {
      pendingSections: parts.map((_, i) => ({ index: i, attempt: 0, issue: '' })),
      sectionRuns: {}, sectionResults: {},
    }
  }

  const generateSection = async (state) => {
    checkStop()
    const { index, total, attempt, issue, partBite, partCitations, discussions, reports, notice,
      overall, structure, sourceTitle, budget, history, readerOverview, verification, partSources, direction } = state.sectionTask
    const number = index + 1
    diagnostic('代读旧讨论写作输入', { number, reports, notice, reportChars: JSON.stringify(reports).length })
    const prompt = buildBitePrompt({
      bite: partBite, video, budget, overall, structure, sourceTitle,
      readerProfile, intent: state.purpose, direction, deepReading,
      discussionReports: reports, discussionNotice: notice,
      verification, sources: partSources, citations: citationPrompts(partCitations), history, readerOverview,
    })
    let section
    let issueObj = null
    // 与旧版一致：重写是同一段里的两次尝试，第二次调用本身抛错时，第一版拿到的正文仍留着，
    // 最终可走 salvageReadingBite（最后一版照收）。所以把它随本轮重试记录带进下一次节点。
    let lastValue = state.sectionTask.lastValue ?? null
    let readQuestions = new Set()
    try {
      readQuestions = new Set()
      lastValue = await call('代读段落观点', attempt ? withBiteRetryPrompt(prompt, issue) : prompt, 8192, { parse: false, discussions, readQuestions })
      let reported
      try { reported = json(lastValue) } catch {}
      const decisions = Array.isArray(reported?.discussionDecisions) ? reported.discussionDecisions : []
      diagnostic('代读旧讨论选择理由', { number, attempt: attempt + 1,
        // 模型报告的理由，不代表已验证其真实因果；未报告也照实留空，不增加请求。
        status: !reported ? 'unparseable' : Array.isArray(reported.discussionDecisions) ? 'reported' : 'missing',
        decisions, missingDiscussionIds: discussions.filter(d => !decisions.some(x => x?.id === d.id)).map(d => d.id),
        usedDiscussionIds: reported?.usedDiscussionIds, memories: reported?.memories,
        readerDecision: reported?.readerDecision || null,
        readQuestions: [...readQuestions] })
      section = validateReadingBite(lastValue, { bite: partBite, number, sources: partSources, discussions, budget, readQuestions, deepReading })
      issueObj = null
    } catch (e) {
      rethrowReadingFailure(e)
      issueObj = e
      checkStop()
    }
    // 还没到最后一版：把问题交回条件边，由它决定是否再 Send 一次本段。
    if (!section && attempt + 1 < MAX_BITE_ATTEMPTS) {
      const failure = issueObj?.message || String(issueObj || '')
      return { sectionRuns: { [index]: { done: false, retry: true, attempt: attempt + 1, issue: failure, lastValue } } }
    }
    if (!section && lastValue != null) {
      // 格式或引用修正后仍不合格时，试着收下最后一版，只做安全清理。
      section = salvageReadingBite(lastValue, { bite: partBite, sources: partSources, discussions, readQuestions, budget, deepReading })
      if (section) {
        log(`第${number}段重写后仍不合规，按最后一版收货：${issueObj?.message}`)
        onEvent({ type: 'reading-step', kind: `第${number}段按最后一版收货`, raw: String(issueObj?.message || '') })
      }
    }
    if (!section) {
      // 最后一版连正文都解析不出来：按原文交给读者亲读，不写"没有生成观点"这类提示。
      section = { kind: deepReading ? 'deep' : 'read', from: partBite.from, to: partBite.to, title: partBite.claim, reason: '', body: '', usedDiscussionIds: [] }
      log(`第${number}段重写后仍不合格：${issueObj?.message}`)
      onEvent({ type: 'reading-step', kind: `第${number}段未通过`, raw: String(issueObj?.message || '') })
    }
    diagnostic('代读旧讨论最终采用', { number, usedDiscussionIds: section.usedDiscussionIds,
      userQuotes: section.userQuotes || [], acceptedAfterCleanup: !!issueObj })
    // 本段引述：谁的观点、支持还是批驳、原文起止偏移。
    const citeList = []
    for (const c of partCitations) {
      if (citeList.some(x => x.quote === c.quote && x.speaker === c.speaker && x.stance === c.stance)) continue
      citeList.push({ quote: c.quote, speaker: c.speaker, stance: c.stance, start: c.start, end: c.end, ...(c.check ? { check: c.check } : {}) })
    }
    if (citeList.length) section = { ...section, citations: citeList }
    let readerIntroduction
    if (readerOverview) {
      let reported
      try { reported = json(lastValue) } catch {}
      const intro = typeof reported?.readerIntroduction === 'string' && reported.readerIntroduction.trim()
        && !/\[用户原话\]|\[原文\]/.test(reported.readerIntroduction) ? reported.readerIntroduction.trim() : ''
      diagnostic('代读面向读者的导言', { status: intro ? 'reported' : 'missing',
        introduction: intro, evidenceIds: [...new Set(readerOverview.reports.map(r => r.id))] })
      readerIntroduction = intro
    }
    log(`逐段代读 ${number}/${total}：${section.kind === 'deep' ? '深度带读' : section.kind === 'read' ? '亲读' : '带过'}｜${section.title}`)
    // 每写完一段报一次进度：闭包计数保持旧版"完成一段 +1"的展示语义。
    await notify({ done: ++completedSections, total, title: section.title })
    return {
      sectionResults: { [index]: section },
      sectionRuns: { [index]: { done: true, retry: false, attempt: attempt + 1 } },
      ...(readerIntroduction !== undefined ? { readerIntroduction } : {}),
    }
  }

  /** 本轮 Send 出来的各段都回来后，收集还要重试的段（供条件边再次 Send）。 */
  const collectSectionAttempts = async (state) => {
    const retries = []
    for (const p of state.pendingSections || []) {
      const run = state.sectionRuns?.[p.index]
      if (run && !run.done && run.retry && run.attempt < MAX_BITE_ATTEMPTS) {
        retries.push({ index: p.index, attempt: run.attempt, issue: run.issue || '' })
      }
    }
    return { pendingSections: retries }
  }

  /** 按原文顺序归位；同一处原文只在第一次提到它的段里映射。 */
  const finalizeSections = async (state) => {
    const results = state.sectionResults || {}
    const usedSourceQuotes = new Set()
    const ordered = []
    for (let i = 0; i < (state.plan.parts || []).length; i++) {
      if (results[i]) ordered.push(dropRepeatedHighlights(results[i], usedSourceQuotes))
    }
    return { orderedSections: ordered }
  }

  // ── ⑩ 全文概括（仅当所有分段都判带过；失败由条件边回环重试）──────────────────
  const summary = async (state) => {
    const attempt = state.summaryAttempt || 0
    const ordered = state.orderedSections || []
    const { reports, discussions } = video ? videoSummaryContext(ordered, state.materials) : { discussions: [] }
    const base = buildWholeSummaryPrompt({ source: state.source, purpose: state.purpose, ordered, reports, direction: state.direction })
    const prompt = attempt ? withSummaryRetryPrompt(base, state.summaryIssue) : base
    const allText = state.source.units.map(unit => unit.text).join('\n')
    const wholeBite = { from: 1, to: state.source.units.length, text: allText }
    try {
      const raw = await call('代读全文概括', prompt, 4096, { parse: false })
      const result = validateReadingBite(raw, { bite: wholeBite, number: 1, sources: [], discussions, readQuestions: new Set() })
      return { summaryResult: result, summaryIssue: null }
    } catch (e) {
      rethrowReadingFailure(e)
      checkStop()
      return { summaryResult: null, summaryIssue: e?.message || String(e), summaryAttempt: attempt + 1 }
    }
  }

  // ── ⑪ 归并：全文概括结果落到全文；否则按原文顺序合并相邻带过段 ──────────────
  const mergeSections = async state => ({ sections: assembleReadingSections(state.orderedSections || [], {
    summary: state.summaryResult, issue: state.summaryIssue, video, log, keepSections: deepReading,
  }) })

  // ── ⑫ 组装：发出 sources / used / guided-reading 事件，产出最终渲染文本 ───────
  const assembleFinal = async (state) => {
    checkStop()
    const source = state.source
    const plan = state.plan
    const sections = state.sections || []
    const result = { introduction: state.readerIntroduction || '', sections }
    const usedIds = [...new Set([...(state.reportDiscussionIds || []), ...sections.flatMap(s => s.usedDiscussionIds || [])])]
    result.usedDiscussionIds = usedIds
    const verifyResult = state.verifyResult || { evidence: { items: [], text: '', stats: {} }, checked: [], sourceIds: [] }
    const evidence = verifyResult.evidence
    const verification = verifyResult.checked
    const claims = state.claims || []
    // 多段的旧讨论查找提示按段序去重拼接（结果与旧版相同，顺序不随网络快慢变）。
    const retrievalNotice = [...new Set((plan?.parts || []).map((_, i) => state.materials?.[i]?.retrievalNotice).filter(Boolean))].join('；')
    const notice = [
      retrievalNotice,
      claims.length && evidence.stats?.error ? '本轮联网核查未完成；以下明确保留未核实事项，不表示网上没有证据。' : '',
    ].filter(Boolean).join('\n')

    checkStop()
    onEvent({ type: 'sources', items: evidence.items || [] })
    onEvent({ type: 'used', nodes: result.usedDiscussionIds })
    onEvent({ type: 'guided-reading', meta: { version: 1, ...(video ? { mode: plan.mode || 'guided' } : {}), scope: source.scope, title: source.title, url: source.url, chars: source.text.length,
      ...(request.regeneratesReadingId ? { regeneratesReadingId: request.regeneratesReadingId } : {}),
      sourceText: source.text, coverage: source.coverage || '', notice, verification,
      // 覆盖范围在原文里的位置（只有 PDF 阅读器的选段才有）：随结果一起存，重开阅读器仍能标回来。
      anchors: normalizeReadingAnchors(request.scope === 'selection' ? request.anchors : []),
      intent: state.purpose,
      ...(state.direction ? { direction: state.direction } : {}),
      ...(deepReading ? { deepReading: true } : {}),
      burden: readingBurden(result, source.units),
      introduction: result.introduction, units: source.units.map(u => u.text), sections: result.sections } })
    const rendered = renderReadingResult(result, source, notice)
    return { rendered }
  }

  // ── 连线：节点字段 + 条件边（含分段/概括/逐段重试的回环）────────────────────
  const sendPrepareParts = (state) => {
    const parts = state.plan?.parts || []
    if (!parts.length) return 'after_materials'
    return parts.map((_, i) => new Send('prepare_part', readingPreparationInput(state, i, groupVideo(state))))
  }
  const sendSectionTasks = (tasks, state) => tasks.map(p => new Send('generate_section', readingSectionInput(state, p, video)))
  const routeAfterSegment = (state) => {
    if (state.plan) return 'segment_ready'
    if ((state.segmentAttempt || 0) < MAX_BITE_ATTEMPTS) return 'segment'
    return 'segment_failed'
  }
  const routeAfterCollect = (state) => ((state.pendingSections || []).length
    ? sendSectionTasks(state.pendingSections, state) : 'finalize_sections')
  const routeAfterFinalize = (state) => {
    const ordered = state.orderedSections || []
    return !deepReading && needsReadingSummary(ordered) ? 'summary' : 'merge_sections'
  }
  const routeAfterSummary = (state) => {
    if (state.summaryResult) return 'merge_sections'
    return (state.summaryAttempt || 0) < MAX_BITE_ATTEMPTS ? 'summary' : 'merge_sections'
  }

  const workflow = new StateGraph(GraphState)
    .addNode('resolve_source', resolveSource)
    .addNode('polish_video', polishVideo)
    .addNode('attribute_citations', attributeCitations)
    .addNode('verify_citations', verifyCitationChecks)
    .addNode('segment', segment)
    .addNode('segment_failed', segmentFailed)
    .addNode('segment_ready', segmentReady)
    .addNode('verify_claims', verifyClaims)
    .addNode('prepare_part', preparePart)
    .addNode('after_materials', afterMaterials)
    .addNode('video_report', videoReport)
    .addNode('start_sections', startSections)
    .addNode('generate_section', generateSection)
    .addNode('collect_section_attempts', collectSectionAttempts)
    .addNode('finalize_sections', finalizeSections)
    .addNode('summary', summary)
    .addNode('merge_sections', mergeSections)
    .addNode('assemble_final', assembleFinal)
    .addEdge(START, 'resolve_source')
    .addConditionalEdges('resolve_source', () => (video ? 'polish_video' : 'attribute_citations'), ['polish_video', 'attribute_citations'])
    .addEdge('polish_video', 'attribute_citations')
    .addEdge('attribute_citations', 'verify_citations')
    .addEdge('verify_citations', 'segment')
    .addConditionalEdges('segment', routeAfterSegment, ['segment', 'segment_ready', 'segment_failed'])
    .addEdge('segment_failed', END)
    .addEdge('segment_ready', 'verify_claims')
    .addConditionalEdges('verify_claims', sendPrepareParts, ['prepare_part', 'after_materials'])
    .addEdge('prepare_part', 'after_materials')
    .addConditionalEdges('after_materials', (state) => (state.plan?.mode === 'report' ? 'video_report' : 'start_sections'), ['video_report', 'start_sections'])
    .addEdge('video_report', 'assemble_final')
    .addConditionalEdges('start_sections', (state) => sendSectionTasks(state.pendingSections || [], state), ['generate_section', 'finalize_sections'])
    .addEdge('generate_section', 'collect_section_attempts')
    .addConditionalEdges('collect_section_attempts', routeAfterCollect, ['generate_section', 'finalize_sections'])
    .addConditionalEdges('finalize_sections', routeAfterFinalize, ['summary', 'merge_sections'])
    .addConditionalEdges('summary', routeAfterSummary, ['summary', 'merge_sections'])
    .addEdge('merge_sections', 'assemble_final')
    .addEdge('assemble_final', END)
  const app = workflow.compile()

  async function* run() {
    const finalState = await app.invoke({
      citations: [], source: null, plan: null, direction: null, segmentAttempt: 0, segmentIssue: null,
      claims: [], materials: {}, sectionRuns: {}, sectionResults: {}, pendingSections: [],
      orderedSections: [], summaryAttempt: 0, summaryIssue: null, summaryResult: null,
      readerIntroduction: '', reportDiscussionIds: [], sections: [], rendered: '',
    })
    const rendered = finalState?.rendered ?? ''
    yield { accumulated: rendered }
    return rendered
  }
  return { app, run }
}
