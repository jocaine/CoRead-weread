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
    return kind && ref ? { kind, ref } : null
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
  return {
    nodeId,
    closedAt: validClosedAt(raw?.closedAt),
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
export function replaceReaderNode(index, { nodeId, closedAt, aspects } = {}) {
  nodeId = textOf(nodeId)
  if (!nodeId) throw new TypeError('replaceReaderNode: 缺少 nodeId')
  if (aspects !== undefined && (typeof aspects !== 'object' || Array.isArray(aspects))) {
    throw new TypeError('replaceReaderNode: aspects 必须是对象')
  }
  const current = normalizeReaderIndex(index)
  const next = normalizeNode({ nodeId, closedAt, aspects: aspects || {} })
  const pos = current.nodes.findIndex(node => node.nodeId === nodeId)
  if (pos < 0) current.nodes.push(next)
  else current.nodes[pos] = next
  return current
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
    '材料必须是可回到本场用户发言核对的具体判断。用户明确说过的内容用 source=user，用户多次追问或确认后可以归为 supported，仍需谨慎推断的内容用 source=inference、certainty=tentative。',
    'AI 单方面提出、用户没有继续追问或确认的内容，不能写成用户关心或已经接受的认识。一次不理解只说明当时状态，不能写成长期偏好。',
    '不要写讨论本身的知识摘要，不要补充对话之外的事实，不要为了填满九个方面而编造材料。每条 text 用一句完整中文写清楚。',
    `每条材料必须带至少一条 evidence：kind 只能是 "question"，ref 只能填下面讨论原文里用户提问的 index（1 到 ${turns.length} 的整数）。省略证据、编造引用或给出空数组都算无效输出。`,
    '只输出 JSON，不要 Markdown。格式是 {"experience_context": [{"text":"...","source":"user|assistant|inference","certainty":"direct|supported|tentative","evidence":[{"kind":"question","ref":"1"}]}], ... }。',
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
      const evidence = normalized.evidence.filter(item => item.kind === 'question'
        && /^[1-9]\d*$/.test(item.ref) && Number(item.ref) <= turns.length)
      if (!evidence.length) {
        invalid.push(`${aspect.id}[${index}]`)
        return null
      }
      const { id, ...withoutId } = normalized
      return { ...withoutId, evidence }
    }).filter(Boolean)
  }
  if (invalid.length) throw new Error(`读者认识缺少可核对的用户提问证据：${invalid.join('、')}`)
  return result
}

export function readerIndexRecords(index, { aspects } = {}) {
  const allowed = aspects === undefined
    ? null
    : new Set((Array.isArray(aspects) ? aspects : [aspects]).map(String))
  if (allowed && [...allowed].some(id => !ASPECT_IDS.has(id))) throw new TypeError('读者库方面无效')
  const records = []
  for (const node of normalizeReaderIndex(index).nodes) {
    for (const aspect of READER_ASPECTS) {
      if (allowed && !allowed.has(aspect.id)) continue
      for (const entry of node.aspects[aspect.id]) {
        records.push({
          id: entry.id,
          descriptions: [entry.text],
          nodeId: node.nodeId,
          closedAt: node.closedAt,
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
export function createReaderIndexSearch({ cacheFile = READER_VECTOR_CACHE_FILE, config, ...options } = {}) {
  const engine = createGraphVectorSearch({ cacheFile, ...options })
  return {
    async search(index, query, opts = {}) {
      const records = readerIndexRecords(index, opts)
      if (!records.length) return []
      const prepared = await engine.ready(records, config)
      const matches = await engine.search(query, prepared)
      return matches.map(match => {
        const record = records.find(item => item.id === match.id)
        return { ...match, ...record, matchedText: match.matchedText }
      }).sort((a, b) => b.score - a.score || (a.closedAt ?? Infinity) - (b.closedAt ?? Infinity) || a.id.localeCompare(b.id))
    },
    prepare(index, opts = {}) {
      return engine.prepare(readerIndexRecords(index, opts), config)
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
