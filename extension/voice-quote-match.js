/**
 * 语音 → 书中原文的近似匹配（纯函数，无 DOM / 无 chrome 依赖）。
 *
 * 用户不会照着书逐字念：常见输入是转述、漏字、口头语、问句尾巴和同音错字。
 * 这里把语音拆成"候选句"，再拿字符二元组（相邻两个字算一组）的重合程度，
 * 在书里找最像的一段。它匹配的是"字面有多像"，不是"意思有多近"；
 * 纯换一种说法的转述可能匹配不到——这是有意的取舍：宁可不划线，也不能画到别的句子上。
 */

const SEARCHABLE = /[\p{L}\p{N}\p{M}]/u

/** 只留下可比较的字符：去标点、空白、符号，统一大小写与全半角。 */
export function normalizeForQuote(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '')
}

const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '…'])
const SENTENCE_CLOSERS = new Set(['”', '’', '」', '』', '》', '）', ')', '"', "'"])

/**
 * 把命中的一小段扩到它所在的整句：
 *   · 往前扩到上一处句末标点之后（找不到就不动，避免把章节标题吞进来）；
 *   · 往后扩到下一处句末标点（连同紧跟的右引号/右括号）。
 * 只处理同一页里的 raw 字符串；跨页由调用方处理首尾两页。
 * 关键词：匹配到的范围只是"壳"，引用应该显示完整的一句话。
 */
export function expandRangeToSentence(rawText, start, end, opts = {}) {
  const raw = String(rawText ?? '')
  const len = raw.length
  let s = Math.max(0, Math.min(len, Math.trunc(Number(start) || 0)))
  let e = Math.max(s, Math.min(len, Math.trunc(Number(end) || s)))
  if (!len || e <= s) return { start: s, end: e }
  const backward = opts.backward !== false
  const forward = opts.forward !== false
  const maxBack = Number.isFinite(opts.maxBack) ? opts.maxBack : 120
  const maxForward = Number.isFinite(opts.maxForward) ? opts.maxForward : 300
  if (backward) {
    const floor = Math.max(0, s - maxBack)
    let i = s - 1
    while (i >= floor) {
      if (SENTENCE_END.has(raw[i]) || raw[i] === '\n') {
        s = i + 1
        break
      }
      i--
    }
  }
  if (forward) {
    // 命中的末尾本来就是句号：只补上紧跟的右引号，别一路扫到下一句
    if (e > 0 && SENTENCE_END.has(raw[e - 1])) {
      let j = e
      while (j < len && SENTENCE_CLOSERS.has(raw[j])) j++
      e = j
    } else {
      const ceil = Math.min(len, e + maxForward)
      let i = e
      while (i < ceil) {
        if (SENTENCE_END.has(raw[i])) {
          let j = i + 1
          while (j < len && SENTENCE_CLOSERS.has(raw[j])) j++
          e = j
          break
        }
        i++
      }
    }
  }
  while (s < e && /\s/.test(raw[s])) s++
  while (e > s && /\s/.test(raw[e - 1])) e--
  return { start: s, end: e }
}

/**
 * 口语里常见、但不属于要划的那段原文的开头/结尾。
 * 只在开头/结尾剥，不动句子中间；原句本身也保留为候选，所以剥多了还有退路。
 */
const SPEECH_LEAD = [
  '嗯', '呃', '额', '哎', '啊', '那个', '这个', '然后', '就是', '我觉得', '我想问', '请问',
  '作者说', '作者', '书上说', '书里说', '原文说', '书上', '书里', '他说', '她说', '它说',
  '有句话说', '有一句话说', '那段话说', '那段', '这段话说', '这段', '这句话', '这句',
  '这里说', '那里说', '你看', '你知道吗',
].map(normalizeForQuote).filter(Boolean).sort((a, b) => b.length - a.length)

const SPEECH_TAIL = [
  '这句话是什么意思', '这句话什么意思', '这句话怎么理解', '这句话怎么讲', '这句话啥意思',
  '这段话是什么意思', '这段话什么意思', '这段话怎么理解', '这段话怎么讲', '这段话啥意思',
  '这句话', '这段话', '这个说法', '这句', '这段',
  '是什么意思', '什么意思', '怎么理解', '怎么讲', '咋理解', '啥意思', '怎么回事',
  '为什么呀', '为什么', '为啥', '怎么说呢', '怎么解释',
  '对不对', '对吧', '是不是这个意思', '是不是', '是吗', '对吗', '是吧', '你看呢',
  '吗', '呢', '吧', '啊', '呀', '嘛', '哦', '嗯',
].map(normalizeForQuote).filter(Boolean).sort((a, b) => b.length - a.length)

const MAX_VARIANTS = 16
const MIN_QUERY_CHARS = 4
const MIN_WINDOW_CHARS = 4

/** 剥掉句首/句尾的口头语与问句尾巴；只剥首尾，最多剥 6 轮（如"作者说…这句话什么意思"）。 */
function strippedSpoken(text) {
  let s = normalizeForQuote(text)
  for (let round = 0; round < 6; round++) {
    const before = s
    const lead = SPEECH_LEAD.find((p) => s.startsWith(p))
    if (lead) s = s.slice(lead.length)
    const tail = SPEECH_TAIL.find((p) => s.endsWith(p))
    if (tail) s = s.slice(0, -tail.length)
    if (s === before) break
  }
  return s
}

/**
 * 把一段语音拆成可以拿去书里比的候选句（已归一化）。
 * 按标点断句，每一句同时保留"原样"和"剥掉口头语/问句尾巴"两种；
 * 整段也作为一个候选，防止语音识别把标点全吃掉。
 */
export function voiceQuoteVariants(transcript) {
  const raw = String(transcript ?? '')
  const parts = raw.split(/[。！？!?；;，,、：:\n\r]+/)
  const out = []
  const seen = new Set()
  const push = (s) => {
    if (s.length < MIN_QUERY_CHARS || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  for (const part of parts) {
    push(normalizeForQuote(part))
    push(strippedSpoken(part))
  }
  push(normalizeForQuote(raw))
  push(strippedSpoken(raw))
  return out.slice(0, MAX_VARIANTS)
}

/**
 * 在已归一化的全书文字里找与候选句最像的若干段。
 *
 * 打分：字符二元组的 Dice 系数 = 2 × 重合组数 ÷（候选句组数 + 书里窗口组数）。
 * 1 表示完全逐字一致；只会因换词、漏字、错字而下降。
 *
 * 窗口长度会按候选句长度的 0.4～1.6 倍（每 0.1 一档）各扫一遍：
 * 用户漏说半句或加了几句评论时，真正的原文窗口未必和语音一样长。
 * 档位必须够密：0.75/1.0 两档会跳过真实长度，逼着窗口多吞前后一两个不相干的字。
 *
 * 返回按分数从高到低排好的若干段（已把同一处的重叠命中合并掉）。
 */
export function matchBookPassages(bookText, variants, opts = {}) {
  const text = String(bookText || '')
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0.34
  const minOverlap = Number.isFinite(opts.minOverlap) ? opts.minOverlap : 4
  const maxCandidates = Math.max(1, Math.trunc(opts.maxCandidates) || 8)
  const n = text.length
  if (n < MIN_WINDOW_CHARS) return []

  // 先把书里每个二元组编成整数 id，滑窗时只做数组计数，避免每个位置都切字符串。
  const ids = new Int32Array(n - 1)
  const idMap = new Map()
  let idCount = 0
  for (let i = 0; i < n - 1; i++) {
    const b = text.slice(i, i + 2)
    let id = idMap.get(b)
    if (id === undefined) {
      id = idCount++
      idMap.set(b, id)
    }
    ids[i] = id
  }

  const found = []
  const seen = new Set()
  for (const query of variants) {
    if (!query || query.length < MIN_QUERY_CHARS || seen.has(query)) continue
    seen.add(query)
    const qCounts = new Int32Array(idCount)
    let possible = 0
    for (let i = 0; i < query.length - 1; i++) {
      const id = idMap.get(query.slice(i, i + 2))
      if (id === undefined) continue
      qCounts[id]++
      possible++
    }
    // 至少要撞上"5 个相邻两字组"（约 6 个字）才算数，并且随候选句变长按 30% 抬高。
    // 没有这一条时，"这个东西到底是什么意思"这类普通问句会靠"这个/什么/东西"
    // 几个常见词撞上正文里另一句无关的话（实测真实文档上发生过）。
    const needOverlap = Math.max(minOverlap, 5, Math.ceil(query.length * 0.3))
    // 连 needOverlap 个二元组都不可能重合，压根儿不必滑窗。
    if (possible < needOverlap) continue

    const nQ = query.length - 1
    const lengthSet = new Set()
    for (const factor of [0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]) {
      const l = Math.max(MIN_WINDOW_CHARS, Math.round(query.length * factor))
      if (l <= n) lengthSet.add(l)
    }
    for (const Lw of lengthSet) {
      const nW = Lw - 1
      if (nW <= 0) continue
      const denom = nQ + nW
      const wCounts = new Int32Array(idCount)
      let overlap = 0
      const add = (id) => {
        const cq = qCounts[id]
        if (!cq) return
        if (wCounts[id] < cq) overlap++
        wCounts[id]++
      }
      const remove = (id) => {
        const cq = qCounts[id]
        if (!cq) return
        wCounts[id]--
        if (wCounts[id] < cq) overlap--
      }
      for (let j = 0; j < nW; j++) add(ids[j])
      for (let i = 0; i <= n - Lw; i++) {
        if (i > 0) {
          remove(ids[i - 1])
          add(ids[i + Lw - 2])
        }
        if (overlap < needOverlap) continue
        const score = (2 * overlap) / denom
        if (score < minScore) continue
        found.push({ start: i, end: i + Lw, score, overlap, query })
      }
    }
  }

  found.sort((a, b) => b.score - a.score || b.overlap - a.overlap
    || (a.end - a.start) - (b.end - b.start) || a.start - b.start)

  // 同一个位置会被不同候选句/窗口长度命中多次，只留分数最高的那一笔。
  const kept = []
  for (const c of found) {
    if (kept.length >= maxCandidates) break
    const len = c.end - c.start
    let samePlace = false
    for (const k of kept) {
      const lo = Math.max(c.start, k.start)
      const hi = Math.min(c.end, k.end)
      if (hi <= lo) continue
      const inter = hi - lo
      if (inter >= Math.max(2, Math.min(len, k.end - k.start) * 0.3)) {
        samePlace = true
        break
      }
    }
    if (!samePlace) kept.push(c)
  }
  return kept
}
