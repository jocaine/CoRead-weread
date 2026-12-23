import { randomUUID } from 'node:crypto'
import { SYSTEM_PREFIX, JUDGE_INSTRUCTION, summaryInstruction, onwardReader, parseOnwardSummary } from './onward-reading-prompts.js'
import { fetchOnwardPage } from './onward-source.js'

// 不给实际预算上限：长度由提示词管，不由 max_tokens 截断（用户 2026-12-08 定）。
const MAX_OUTPUT = 65536

// 编号只在本次代读中使用；原文和位置均来自阅读来源。
export async function* runOnwardReading({ request, message, chapterText, complete, readerQuestions, readerProfile, readPage = fetchOnwardPage, progress = async () => {}, checkStop = () => {}, onEvent = () => {} }) {
  checkStop()
  const pdf = String(message.bookId || '').startsWith('rd_') && request.anchors?.length
  const runId = randomUUID()
  const startedAt = Date.now()
  let cancelled = false
  let lastPassed = []
  let finished = false
  const mergeAnchors = list => {
    const merged = []
    for (const a of list.filter(Boolean)) {
      const last = merged.at(-1)
      if (last && last.page === a.page && last.end >= a.start) last.end = Math.max(last.end, a.end)
      else merged.push({ ...a })
    }
    return merged
  }
  const notify = async (phase, current = [], passed = lastPassed, resume = [], summary = '', handoff = null) => {
    lastPassed = passed
    if (pdf) await progress({ runId, startedAt, bookId: message.bookId, phase,
      current: mergeAnchors(current), passed: mergeAnchors(passed), resume: mergeAnchors(resume), summary, ...(handoff ? { handoff } : {}) })
  }
  try {
    // 先把「正在读」推出去。后面要先从阅读器取回这一页的正文，取回来之前算不出第一批；
    // 那段空档如果什么都不显示，用户会以为没反应（2026-12-08 实报）。
    // 起点这时候就已经知道了，先画出来，等正文到了再换成真实范围。
    if (pdf && request.anchors?.[0]) await notify('reading', [request.anchors[0]])
    const chapter = pdf ? '' : await chapterText(message)
    const selection = message.selectedText?.trim()
    if ((!pdf && !chapter) || !selection) throw Error('未取得起点所在章节的正文，请加载本章并重新划选。')
    const start = pdf ? 0 : chapter.indexOf(selection)
    if (!pdf && (start < 0 || chapter.indexOf(selection, start + 1) >= 0)) throw Error('无法唯一确定起点，请多划几个相邻的字再试。')
    const sentences = chapter.slice(start).match(/[^。！？!?\n]{1,600}[。！？!?」”’]*|[。！？!?」”’]+/gu)?.map(s => s.trim()).filter(Boolean) || []
    const anchors = []
    let cursor = pdf ? { page: request.anchors[0].page, offset: request.anchors[0].start } : null
    let eof = !pdf
    const loadMore = async () => {
      checkStop()
      const page = await readPage({ bookId: message.bookId, ...cursor }, { checkStop })
      checkStop()
      if (!Array.isArray(page.units) || !page.units.length && !page.eof) throw Error('阅读器没有返回连续正文。')
      for (const unit of page.units) {
        if (!unit.text?.trim()) throw Error('遇到没有文字的片段，已停止代读。')
        sentences.push(unit.text.trim())
        anchors.push(unit.anchor)
      }
      cursor = page.next
      eof = page.eof === true
      if (!eof && !cursor) throw Error('阅读器未返回下一处位置。')
    }
    if (pdf) await loadMore()
    if (!sentences.length) throw Error('起点之后没有可读正文。')
    const windowAt = async index => {
      if (index >= sentences.length && !eof) await loadMore()
      const rows = []
      let chars = 0
      while (index < sentences.length && chars < 1200 && rows.length < 30) {
        const sentence = sentences[index++]
        rows.push([index, sentence])
        chars += sentence.length
      }
      return rows
    }
    const ask = async (kind, instruction, data, opts = {}) => {
      checkStop()
      // 2026-12-08 用户定：这两步不设预算上限——真正的长度由提示词控制，不该被预算截断。
      // API 又必须传 max_tokens，所以给一个远高于实际需要的上限（实测这个模型接受 65536）。
      // 这两步也都是"要给读者看的话"：判断要权衡读到哪儿，交代要写成人话，都开深度思考。
      const value = await complete({ kind, maxTokens: MAX_OUTPUT, temperature: 0, thinking: opts.thinking ?? true, contentOnly: true,
        system: SYSTEM_PREFIX + instruction,
        messages: [{ role: 'user', content: JSON.stringify(data) }] })
      checkStop()
      return String(value).trim()
    }
    const reader = onwardReader({ request, readerQuestions, readerProfile })
    let rows = await windowAt(0)
    let seen = rows.at(-1)[0]
    let resume = null
    let reason = ''
    let handedBack = false
    let stopDecision
    const notes = []
    let confirmed = 0
    let reviewing = false
    for (let turn = 0; turn < 20; turn++) {
      await notify(reviewing ? 'reviewing' : 'reading', rows.map(([id]) => anchors[id - 1]), anchors.slice(0, confirmed))
      reviewing = false
      const judgeCall = () => ask('自主代读判断', JUDGE_INSTRUCTION,
        { ...reader.decision, notes, before: sentences.slice(Math.max(0, rows[0][0] - 3), rows[0][0] - 1).map((text, i) => [Math.max(1, rows[0][0] - 2) + i, text]), rows, seen, atSourceEnd: eof && seen === sentences.length })
      // 从模型正文里取 JSON：先整体解析；不行再抠最外层花括号。
      // 模型偶尔先说一句“好的，我继续”，后面才跟 JSON——那不该算失败。
      const pickJson = value => {
        const text = String(value || '')
        const strip = text.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '')
        try { return JSON.parse(strip) } catch {}
        const from = strip.indexOf('{'), to = strip.lastIndexOf('}')
        if (from >= 0 && to > from) {
          try { return JSON.parse(strip.slice(from, to + 1)) } catch {}
        }
        return null
      }
      const judge = async () => {
        const value = await judgeCall()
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
      // 模型偶尔把答案全写进思考、正文只剩空壳（2026-12-08 实报：判断调用成功、
      // 输出 497 token 里 466 是思考，正文解析不出 JSON，整次代读直接失败）。
      // 多问一次几秒钟，让用户重做整次代读几分钟——这个代价不对等，所以重试一次。
      let d = await judge()
      if (!d) d = await judge()
      if (d?.action === 'next') {
        confirmed = seen
        notes.push({ from: rows[0][0], to: rows.at(-1)[0], note: String(d.note || '').slice(0, 600) })
        if (eof && seen === sentences.length) { reason = pdf ? '这本书到这儿就读完了。' : '这一章到这儿就结束了。'; break }
        if (turn === 19) break
        rows = await windowAt(seen)
        seen = rows.at(-1)[0]
      } else if (Number.isInteger(d?.at) && d.at >= 1 && d.at <= seen && d.action === 'review') {
        rows = (await windowAt(d.at - 1)).filter(([id]) => id <= seen)
        reviewing = true
      } else if (Number.isInteger(d?.at) && d.at >= 1 && d.at <= seen && d.action === 'stop' && typeof d.reason === 'string' && d.reason.trim()) {
        resume = d.at - 1
        reason = d.reason.trim()
        stopDecision = d
        handedBack = true
        break
      } else throw Error('模型未给出有效阅读位置，可重试本次代读。')
    }
    if (!reason) {
      if (seen === sentences.length && !eof) await loadMore()
      resume = seen < sentences.length ? seen : null
      reason = '先读到这儿——再往后就太长了。'
    }
    const prefix = sentences.slice(0, resume ?? seen)
    // 启下：交还点之后已经看到的几句；如果当时还没看到后续且没到末尾，就再取一小段做预告。
    // 2026-12-10 用户定：交还不能只说"这里接着读"，要告诉读者——为什么 AI 不替你读了、后面有什么。
    let after = []
    if (handedBack) {
      after = sentences.slice(resume, resume + 6)
      if (!after.length && !eof) {
        try { after = (await windowAt(resume)).map(([, text]) => text).slice(0, 5) } catch { after = [] }
      }
    }
    await notify('summarizing', [], anchors.slice(0, prefix.length))
    const sourceUnits = [...prefix.map((text, i) => ({ id: i + 1, text, kind: 'covered' })),
      ...after.map((text, i) => ({ id: resume + i + 1, text, kind: 'preview' }))]
    const data = reader.summary({ handedBack, sourceUnits, reason, decision: stopDecision })
    const summaryRaw = (prefix.length || handedBack) ? await ask('自主代读交代', summaryInstruction(data), data) : ''
    const parsed = summaryRaw ? parseOnwardSummary(summaryRaw, sourceUnits) : null
    const summary = parsed?.content || ''
    if (prefix.length && !summary) throw Error('本次未取得代读总结，请重试。')
    const quote = resume === null ? '' : sentences[resume]
    // 亲读原文和内部判断保存在位置记录中，正文只做简短交还。异常停止原因仍如实显示。
    // 交还时 summary 已经包含"为什么交还 + 后面有什么"，不再单独拼 reason；读到章末没有交还时仍补一句原因。
    const content = handedBack
      ? (summary || reason || '这里可以接着自己读了。')
      : [summary, reason].filter(Boolean).join('\n\n')
    const handoff = parsed?.handoff || { version: 1, parts: [], units: [] }
    if (content.length > summary.length) {
      const start = handedBack ? 0 : summary.length
      handoff.parts.push({ start, end: content.length, kind: 'judgment', sourceIds: [] })
    }
    checkStop()
    onEvent({ type: 'guided-reading', meta: { scope: 'onward', runId, finished: true, handoff, sourceUnits, coveredSourceText: prefix.join('\n'), source: { bookId: message.bookId, bookTitle: message.bookTitle, chapter: message.chapter, chapterUid: message.chapterUid, sourceUrl: request.sourceUrl }, anchors: mergeAnchors(anchors.slice(0, prefix.length)), resume: quote && {
      bookId: message.bookId, chapter: message.chapter, chapterUid: message.chapterUid,
      sourceUrl: request.sourceUrl, chapterUidInt: request.chapterUidInt, selectedText: quote,
      ...(pdf ? { anchors: [anchors[resume]] } : {}),
    } } })
    await notify('done', [], anchors.slice(0, prefix.length), resume === null ? [] : [anchors[resume]], content, handoff)
    finished = true
    yield { accumulated: content }
    return content
  } catch (e) {
    cancelled = e.code === 'COREAD_USER_STOPPED' || e.name === 'AbortError'
    throw e
  } finally {
    if (!finished) {
      let stopped = cancelled
      try { checkStop() } catch { stopped = true }
      await notify(stopped ? 'stopped' : 'error')
    }
  }
}
