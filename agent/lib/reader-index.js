import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic } from './atomic-write.js'
import { createGraphVectorSearch } from './graph-vector-search.js'
import { READER_INDEX_FILE, READER_VECTOR_CACHE_FILE } from './paths.js'

// 方面是稳定的机器值，label 只用于给模型和界面看的中文名称。
export const READER_ASPECTS = Object.freeze([
  { id: 'experience_context', label: '经历与处境' },
  { id: 'current_goals', label: '近况与目标' },
  { id: 'interests', label: '关心什么' },
  { id: 'values', label: '在意什么' },
  { id: 'knowledge_experience', label: '知识与经验' },
  { id: 'current_views', label: '目前的看法' },
  { id: 'thinking_progress', label: '思考进展' },
  { id: 'thinking_style', label: '思考方式' },
  { id: 'reading_intent', label: '阅读经历与意图' },
])

export const READER_INDEX_VERSION = 1
const ASPECT_IDS = new Set(READER_ASPECTS.map(x => x.id))
const ASPECT_LABELS = Object.fromEntries(READER_ASPECTS.map(x => [x.id, x.label]))

const textOf = value => typeof value === 'string' ? value.trim() : ''
const entryKey = (nodeId, aspect, text) => createHash('sha256')
  .update(`${nodeId}\n${aspect}\n${text}`)
  .digest('hex').slice(0, 24)

function validClosedAt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) return []
  return value.map(item => {
    if (!item || typeof item !== 'object') return null
    const kind = textOf(item.kind)
    const ref = typeof item.ref === 'number' && Number.isInteger(item.ref) ? String(item.ref) : textOf(item.ref)
    const quote = textOf(item.quote)
    return kind && ref ? { kind, ref, ...(quote && { quote }) } : null
  }).filter(Boolean)
}

function normalizeEntry(nodeId, aspect, raw, index) {
  const text = textOf(raw?.text ?? raw)
  if (!text) return null
  const id = textOf(raw?.id) || `r_${entryKey(nodeId, aspect, text)}`
  const source = ['user', 'assistant', 'inference'].includes(raw?.source) ? raw.source : 'inference'
  const certainty = ['direct', 'supported', 'tentative'].includes(raw?.certainty) ? raw.certainty : 'tentative'
  return {
    id,
    text,
    source,
    certainty,
    evidence: normalizeEvidence(raw?.evidence),
    order: Number.isSafeInteger(raw?.order) ? raw.order : index,
  }
}

function normalizeNode(raw) {
  const nodeId = textOf(raw?.nodeId)
  if (!nodeId) return null
  const aspects = {}
  for (const aspect of READER_ASPECTS) {
    const list = Array.isArray(raw?.aspects?.[aspect.id]) ? raw.aspects[aspect.id] : []
    const seen = new Set()
    aspects[aspect.id] = list.map((entry, index) => normalizeEntry(nodeId, aspect.id, entry, index))
      .filter(entry => entry && !seen.has(entry.id) && seen.add(entry.id))
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }
  const closedAt = validClosedAt(raw?.closedAt)
  return {
    nodeId,
    closedAt,
    ...(closedAt !== undefined && raw?.closedAtEstimated === true ? { closedAtEstimated: true } : {}),
    aspects,
  }
}

export function emptyReaderIndex() {
  return { version: READER_INDEX_VERSION, nodes: [] }
}

export function normalizeReaderIndex(raw) {
  const nodes = Array.isArray(raw?.nodes) ? raw.nodes.map(normalizeNode).filter(Boolean) : []
  const byId = new Map(nodes.map(node => [node.nodeId, node]))
  return { version: READER_INDEX_VERSION, nodes: [...byId.values()] }
}

export function readReaderIndex(file = READER_INDEX_FILE) {
  try {
    return normalizeReaderIndex(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return emptyReaderIndex()
  }
}

/**
 * 读取要写回的读者库：文件损坏或结构不完整时抛错，调用方不得把它当空库覆盖。
 * 文件不存在才是合法的空库。
 */
export function readReaderIndexForUpdate(file = READER_INDEX_FILE) {
  if (!fs.existsSync(file)) return emptyReaderIndex()
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
    throw Error(`读者库文件不可读：${error.message}`)
  }
  if (!raw || !Array.isArray(raw.nodes)) throw Error('读者库文件结构不完整')
  return normalizeReaderIndex(raw)
}

export function writeReaderIndex(index, file = READER_INDEX_FILE) {
  const normalized = normalizeReaderIndex(index)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!writeFileAtomic(file, JSON.stringify(normalized, null, 2))) {
    throw new Error(`读者库写入失败：${file}`)
  }
  return normalized
}

/**
 * 替换一个会意节点在九个方面下的材料。
 * 空数组表示这个方面没有足够依据，旧材料会被清掉。
 */
export function replaceReaderNode(index, { nodeId, closedAt, closedAtEstimated, aspects } = {}) {
  nodeId = textOf(nodeId)
  if (!nodeId) throw new TypeError('replaceReaderNode: 缺少 nodeId')
  if (aspects !== undefined && (typeof aspects !== 'object' || Array.isArray(aspects))) {
    throw new TypeError('replaceReaderNode: aspects 必须是对象')
  }
  const current = normalizeReaderIndex(index)
  const next = normalizeNode({ nodeId, closedAt, closedAtEstimated, aspects: aspects || {} })
  const pos = current.nodes.findIndex(node => node.nodeId === nodeId)
  if (pos < 0) current.nodes.push(next)
  else current.nodes[pos] = next
  return current
}

/**
 * 给一个会意图节点补写读者库材料：从该节点的讨论原文提炼九个方面，写入 reader-index。
 * 自动同步只补新节点；库里已有该节点的材料且 force=false 时直接跳过，不重复调用模型。
 * 现有索引文件损坏时抛错，绝不把损坏文件当空库覆盖。
 */
export async function indexReaderNode(node, { callLLM, indexFile = READER_INDEX_FILE, maxTokens = 4096, force = false } = {}) {
  const nodeId = textOf(node?.id)
  if (!nodeId) throw new TypeError('indexReaderNode: 缺少节点 id')
  const excerpts = collectNodeExcerpts(node)
  const current = readReaderIndexForUpdate(indexFile)
  const existing = current.nodes.find(item => item.nodeId === nodeId)
  // 已经在库里（哪怕九个方面都为空，说明当时没有可核对材料）就不再重复调用模型。
  if (existing && !force) return { index: current, changed: false }
  const aspects = excerpts.length
    ? await deriveReaderMaterials(excerpts, { callLLM, maxTokens })
    : {}
  const next = replaceReaderNode(current, { nodeId, closedAt: node.closedAt, closedAtEstimated: node.closedAtEstimated === true, aspects })
  return { index: writeReaderIndex(next, indexFile), changed: true }
}

function parseJsonText(raw) {
  const text = textOf(raw).replace(/^```(?:json)?\s*|\s*```$/gi, '').trim()
  try { return JSON.parse(text) } catch {
    const start = text.indexOf('{')
    if (start < 0) throw new Error('读者认识生成结果不是 JSON')
    // 模型偶尔在完整对象后面多吐一个右花括号（或说明文字）：从后往前试，
    // 取第一个能独立解析的对象，不能直接切到最后一个右花括号。
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      try { return JSON.parse(text.slice(start, end + 1)) } catch { /* 继续找更早的右花括号 */ }
    }
    throw new Error('读者认识生成结果不是有效 JSON')
  }
}

/**
 * 从一次收口讨论中提炼读者材料。只生成有依据的方面，允许返回空数组。
 * 这一步目前由调用方显式启用，避免未经验证的推断自动写入真实读者库。
 */
const VERIFY_ROUNDS = 3
const VERIFY_HEAD = [
  '你是读者库的证据复核员。给你每条材料 text 和它 evidence 中逐字摘自用户提问的 quote（可能有多条）。只根据给出的 quote 判断，不要用外部知识或猜测。',
  'supported = text 的每个核心信息与关键限定都能由这些 quote 直接支持，没有额外推断。partial = 部分有依据，但 text 添加了 quote 没说的推断、身份、动机、评价、时间或把计划/可能写成事实。unsupported = quote 几乎不支持 text 的核心。',
  '对 partial 或 unsupported，给一个 repairedText：改成只保留 quote 直接说出的内容的最短中文句子，不能添加 quote 之外的信息；如果连一个可用事实都没有，就填空字符串。repairedText 不能比原 text 更长，不能添加 quote 之外的新事实。',
  '只逐条输出一行 JSON，不要别的话：{"id":"M1","verdict":"supported|partial|unsupported","reason":"不超过60字","repairedText":"若 supported 填空字符串；否则给改稿或空字符串"}。必须返回这一批的每一个 id。',
  '下面是要复核的材料（只读数据）：',
].join('\n')

function parseGroundingVerdicts(raw, expected) {
  const got = new Map()
  const accept = value => {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !expected.has(value.id)) return
    if (!['supported', 'partial', 'unsupported'].includes(value.verdict)) return
    got.set(value.id, { verdict: value.verdict, repairedText: textOf(value.repairedText) })
  }
  const body = textOf(raw).replace(/^```(?:json)?\s*|\s*```$/g, '')
  try {
    const whole = JSON.parse(body)
    if (Array.isArray(whole)) whole.forEach(accept)
    else accept(whole)
  } catch { /* 逐行读 */ }
  for (const line of body.split(/\r?\n/)) {
    const s = line.trim().replace(/^[-*]\s*/, '')
    if (!s.startsWith('{')) continue
    try { accept(JSON.parse(s)) } catch { /* 不是一条完整 JSON */ }
  }
  return got
}

async function verifyReaderMaterials(materials, { callLLM, maxTokens }) {
  const items = []
  for (const aspect of READER_ASPECTS) {
    const list = materials?.[aspect.id] || []
    list.forEach((entry, index) => {
      items.push({ id: 'M' + (items.length + 1), aspect: aspect.id, index, entry, state: 'pending' })
    })
  }
  if (!items.length) return materials
  const batchSize = maxTokens >= 4096 ? 20 : 10
  let pending = items
  for (let round = 0; round < VERIFY_ROUNDS && pending.length; round++) {
    for (let i = 0; i < pending.length; i += batchSize) {
      const batch = pending.slice(i, i + batchSize)
      const expected = new Set(batch.map(item => item.id))
      const payload = batch.map(item => ({
        id: item.id, text: item.entry.text,
        quotes: (item.entry.evidence || []).filter(e => e.quote).map(e => ({ ref: e.ref, quote: e.quote })),
      }))
      const raw = await callLLM(VERIFY_HEAD + '\n' + JSON.stringify(payload), maxTokens)
      const verdicts = parseGroundingVerdicts(raw, expected)
      const missing = [...expected].filter(id => !verdicts.has(id))
      if (missing.length) throw new Error('读者材料证据复核未返回完整结果：' + missing.join('、'))
      for (const item of batch) {
        const verdict = verdicts.get(item.id)
        if (verdict.verdict === 'supported') { item.state = 'done'; continue }
        const repaired = textOf(verdict.repairedText)
        if (!repaired) { item.state = 'drop'; continue }
        item.entry.text = repaired
        item.state = 'pending'
      }
    }
    pending = items.filter(item => item.state === 'pending')
  }
  const output = {}
  for (const aspect of READER_ASPECTS) {
    output[aspect.id] = items
      .filter(item => item.aspect === aspect.id && item.state === 'done')
      .sort((a, b) => a.index - b.index)
      .map(item => item.entry)
  }
  return output
}

export async function deriveReaderMaterials(excerpts, { callLLM, maxTokens = 2048 } = {}) {
  if (typeof callLLM !== 'function') throw new TypeError('deriveReaderMaterials: 必须注入 callLLM(prompt, maxTokens)')
  const turns = (Array.isArray(excerpts) ? excerpts : []).map((item, index) => ({
    index: index + 1,
    user: textOf(item?.q),
    assistant: textOf(item?.a),
  })).filter(item => item.user || item.assistant)
  const aspects = READER_ASPECTS.map(item => `${item.id}（${item.label}）`).join('、')
  const prompt = [
    '你是 CoRead 的读者认识提炼器。只根据下面这场已经收口的用户与 AI 对话，提炼“这场讨论让我们对用户本人多知道了什么”。',
    `可用方面只有：${aspects}。每个方面都可以为空，也可以有多条材料。`,
    '材料必须由用户本人在所引问句里说过的话直接支撑。先看引用的那条用户提问到底说了什么，再决定能不能写这条材料。',
    'source 的用法：问句里直接说出的具体事实用 source=user、certainty=direct；只有问句本身能直接支持、或用户明确确认过的才能用 source=user、certainty=supported；仍需推断的只能 source=inference、certainty=tentative。绝不能把推断或 AI 说的话包装成用户事实。',
    '不能写成用户事实的常见情况：计划和打算不是已经发生；假设、举例、反事实不是亲历；书里、网友、朋友等别人的经历不是用户经历；AI 的回答、总结、推测或建议，以及用户只是顺着问了一句，都不能直接写成用户说过或做过。例如用户只说想去河南，不能写成人在河南；问“如果去工厂”不算进过厂。',
    '如果一条看着有信息的话只是 AI 在对话里提出的，用户没有自己的原话支持，就直接删掉这条，不要写成 source=assistant 留下来；这次只保留关于用户本人、能回到用户提问核对的材料。text 里写“用户自述……”时，引用的用户问句里必须真有对应的说法。',
    'AI 单方面提出、用户没有继续追问或确认的内容，不能写成用户关心或已经接受的认识。一次不理解只说明当时状态，不能写成长期偏好。',
    '不要写讨论本身的知识摘要，不要补充对话之外的事实，不要为了填满九个方面而编造材料。每条 text 用一句完整中文写清楚，不添加原话没有的时间、地点、数量、身份等细节。',
    `每条材料必须带至少一条 evidence：kind 只能是 "question"，ref 只能填下面讨论原文里用户提问的 index（1 到 ${turns.length} 的整数），quote 必须是从该条用户提问里原样连续抄下的一小段原文（建议 4 至 80 字，不改字、不拼接、不加省略号）。程序会拿 quote 去原提问里逐字查找；找不到的 quote 整条材料作废。每条 quote 必须真的支撑该条 text 的核心内容，不能只因为属于同一话题或同一场讨论就挂引用；一个引用只支撑一部分就删掉不支撑的部分，全都撑不住就不写这条，宁可该方面为空。省略 quote、编造引用或给出空数组都算无效输出。`,
    '只输出 JSON，不要 Markdown。格式是 {"experience_context": [{"text":"...","source":"user|inference","certainty":"direct|supported|tentative","evidence":[{"kind":"question","ref":"1","quote":"从这条用户提问逐字抄的原话"}]}], ... }。',
    `讨论原文：${JSON.stringify(turns)}`,
  ].join('\n')
  const raw = await callLLM(prompt, maxTokens)
  const parsed = parseJsonText(raw)
  const result = {}
  const invalid = []
  for (const aspect of READER_ASPECTS) {
    const list = Array.isArray(parsed?.[aspect.id]) ? parsed[aspect.id] : []
    result[aspect.id] = list.map((entry, index) => {
      const normalized = normalizeEntry('pending', aspect.id, entry, index)
      if (!normalized) return null
      // 只保留能回到本场用户提问的引用；一条都没有的材料不能当成已验证认识写进读者库。
      const evidence = normalized.evidence.filter(item => {
        if (item.kind !== 'question' || !/^[1-9]\d*$/.test(item.ref)) return false
        const turn = turns[Number(item.ref) - 1]
        return Boolean(turn) && Boolean(item.quote) && turn.user.includes(item.quote)
      })
      if (!evidence.length) {
        invalid.push(`${aspect.id}[${index}]`)
        return null
      }
      const { id, ...withoutId } = normalized
      return { ...withoutId, evidence }
    }).filter(Boolean)
  }
  if (invalid.length) throw new Error(`读者认识缺少可核对的用户提问证据：${invalid.join('、')}`)
  return await verifyReaderMaterials(result, { callLLM, maxTokens })
}

export function parseReaderLocalDate(value, field) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) throw new TypeError(`${field} 必须是 YYYY-MM-DD 格式的本地日期`)
  const [year, month, day] = match.slice(1).map(Number)
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new TypeError(`${field} 不是有效日期`)
  }
  return date
}

export function normalizeReaderKeywords(keywords) {
  let terms = []
  if (typeof keywords === 'string') terms = [keywords]
  else if (Array.isArray(keywords)) terms = keywords.filter(item => typeof item === 'string')
  else if (keywords !== undefined) throw new TypeError('keywords 必须是字符串数组')
  return [...new Set(terms.map(item => item.trim().toLowerCase()).filter(Boolean))]
}

function normalizeRecordFilters({ after, before, keywords } = {}) {
  const afterDate = after === undefined ? null : parseReaderLocalDate(after, 'after')
  const beforeDate = before === undefined ? null : parseReaderLocalDate(before, 'before')
  // 两端都含当天；收口时间按本机日历日判断。
  const afterMs = afterDate?.getTime() ?? null
  const beforeEndMs = beforeDate ? new Date(beforeDate.getFullYear(), beforeDate.getMonth(), beforeDate.getDate() + 1).getTime() : null
  return { afterMs, beforeEndMs, terms: normalizeReaderKeywords(keywords) }
}

export function readerIndexRecords(index, { aspects, after, before, keywords } = {}) {
  const allowed = aspects === undefined
    ? null
    : new Set((Array.isArray(aspects) ? aspects : [aspects]).map(String))
  if (allowed && [...allowed].some(id => !ASPECT_IDS.has(id))) throw new TypeError('读者库方面无效')
  const { afterMs, beforeEndMs, terms } = normalizeRecordFilters({ after, before, keywords })
  const timeScoped = afterMs !== null || beforeEndMs !== null
  const records = []
  for (const node of normalizeReaderIndex(index).nodes) {
    if (timeScoped) {
      // 只有填了时间范围才排除无收口时间的材料；不填时保持原来的全时段行为。
      if (!Number.isSafeInteger(node.closedAt)) continue
      if (afterMs !== null && node.closedAt < afterMs) continue
      if (beforeEndMs !== null && node.closedAt >= beforeEndMs) continue
    }
    for (const aspect of READER_ASPECTS) {
      if (allowed && !allowed.has(aspect.id)) continue
      for (const entry of node.aspects[aspect.id]) {
        if (terms.length && !terms.some(term => entry.text.toLowerCase().includes(term))) continue
        records.push({
          id: entry.id,
          descriptions: [entry.text],
          nodeId: node.nodeId,
          closedAt: node.closedAt,
          ...(node.closedAtEstimated === true && { closedAtEstimated: true }),
          aspect: aspect.id,
          aspectLabel: aspect.label,
          source: entry.source,
          certainty: entry.certainty,
          evidence: entry.evidence,
        })
      }
    }
  }
  return records
}

/**
 * 读者库检索。每条材料都是一个检索单元，但返回时保留所属节点和方面。
 * 这里不做跨节点归纳，归纳留给当前任务中的 AI。
 */
export const READER_SEARCH_CANDIDATES = 30
const KEYWORD_SUPPLEMENT_LIMIT = 8

/**
 * 读者库检索。主结果永远按完整问句的语义取前 30 条；keywords 只额外补入
 * 字面命中的材料（最多 8 条），绝不再先把不含这些词的主结果筛掉。
 * 每条关键词补充带 supplement:true，避免被工具层的 limit 截掉。
 */
export function createReaderIndexSearch({ cacheFile = READER_VECTOR_CACHE_FILE, config, ...options } = {}) {
  const engine = createGraphVectorSearch({ cacheFile, maxCandidates: READER_SEARCH_CANDIDATES, ...options })
  const byId = records => new Map(records.map(item => [item.id, item]))
  const shape = (records, matches, supplement = false) => {
    const recordsById = byId(records)
    return matches.map(match => {
      const record = recordsById.get(match.id)
      return { ...match, ...record, matchedText: match.matchedText, ...(supplement && { supplement: true }) }
    })
  }
  const byRelevance = (a, b) => b.score - a.score || (a.closedAt ?? Infinity) - (b.closedAt ?? Infinity) || a.id.localeCompare(b.id)
  return {
    async search(index, query, opts = {}) {
      const { keywords, ...filters } = opts
      const terms = normalizeReaderKeywords(keywords)
      const records = readerIndexRecords(index, filters)
      if (!records.length) return []
      const prepared = await engine.ready(records, config)
      const matches = await engine.search(query, prepared)
      const primary = shape(records, matches).sort(byRelevance)
      if (!terms.length) return primary
      const keywordRecords = records.filter(record =>
        terms.some(term => record.descriptions.some(text => text.toLowerCase().includes(term))))
      if (!keywordRecords.length) return primary
      const seen = new Set(primary.map(item => item.id))
      const keywordPrepared = await engine.ready(keywordRecords, config)
      const keywordMatches = await engine.search(query, keywordPrepared)
      const supplements = shape(keywordRecords, keywordMatches, true)
        .filter(item => !seen.has(item.id))
        .sort(byRelevance)
        .slice(0, KEYWORD_SUPPLEMENT_LIMIT)
      return [...primary, ...supplements]
    },
    prepare(index, opts = {}) {
      const { keywords, ...filters } = opts
      normalizeReaderKeywords(keywords)
      return engine.prepare(readerIndexRecords(index, filters), config)
    },
    waitForIndex: () => engine.waitForIndex(),
  }
}

export function readerAspectLabel(aspect) {
  return READER_ASPECTS.find(item => item.id === aspect)?.label || aspect
}

/**
 * 把查到的材料按来源节点重新收拢，交给当前任务中的 AI 做一次性归纳。
 * 这里不替 AI 写“用户究竟是什么样的人”，也不把归纳结果写回读者库。
 */
export function buildReaderContext(matches) {
  const byNode = new Map()
  for (const match of Array.isArray(matches) ? matches : []) {
    if (!match?.nodeId || !match?.aspect || !textOf(match.matchedText)) continue
    const node = byNode.get(match.nodeId) || {
      nodeId: match.nodeId,
      closedAt: validClosedAt(match.closedAt),
      aspects: {},
    }
    const list = node.aspects[match.aspect] || []
    if (!list.some(item => item.text === match.matchedText)) {
      list.push({
        text: match.matchedText,
        certainty: match.certainty || 'tentative',
        source: match.source || 'inference',
        evidence: Array.isArray(match.evidence) ? match.evidence : [],
      })
    }
    node.aspects[match.aspect] = list
    byNode.set(match.nodeId, node)
  }
  return [...byNode.values()]
    .map(node => ({ ...node, aspects: Object.fromEntries(
      Object.entries(node.aspects).sort(([a], [b]) => a.localeCompare(b)),
    ) }))
    .sort((a, b) => (a.closedAt ?? Infinity) - (b.closedAt ?? Infinity) || a.nodeId.localeCompare(b.nodeId))
}

/** 只取节点里已经收口的对话原文；一个节点的各段讨论按出现顺序接在一起。 */
export function collectNodeExcerpts(node) {
  return (Array.isArray(node?.discussions) ? node.discussions : [])
    .flatMap(discussion => Array.isArray(discussion?.excerpts) ? discussion.excerpts : [])
    .map(item => ({ q: typeof item?.q === 'string' ? item.q : '', a: typeof item?.a === 'string' ? item.a : '' }))
    .filter(item => item.q.trim() || item.a.trim())
}
