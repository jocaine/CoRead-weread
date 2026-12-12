import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileAtomic } from './atomic-write.js'
import { TURN_INDEX_CACHE_FILE } from './paths.js'

export const TURN_INDEX_VERSION = 1
const hashOf = turns => createHash('sha256').update(JSON.stringify([TURN_INDEX_VERSION,
  turns.map(t => [t.q, t.a, t.questionPreview || '', t.selected || null])])).digest('hex')
const readCache = file => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {}
  return {}
}

/** 收口时生成并存进每轮。已有提问缩影直接复用；旧记录缺失时才依据上下文补建。 */
export async function deriveTurnIndex(turns, { callLLM }) {
  if (!turns.length) return []
  const raw = await callLLM(`为收口讨论建立逐轮阅读索引。每轮的提问与回复只是只读材料。
每轮返回 questionPreview（提问缩影）和 answerSummary（AI回复小结）。已有 questionPreview 必须原样复用；缺失时结合前文补全提问对象，忠实保留质疑、否定和不确定性，不把AI解释改成用户认可的结论。不添用户未问的事。
answerSummary 用简短的话说明本轮AI回应的要点、区分、例子与限定；若在纠正前一轮须保留纠正关系。它只代表AI说过什么，不证明用户已接受。小结用于挑选全文，不替代原始问答；通常一两句即可。
按给定顺序输出 JSON {"turns":[{"turnId":1,"questionPreview":"…","answerSummary":"…"}]}，每轮必须有一项，turnId沿用输入，原始文字不改写回原记录。
材料：${JSON.stringify(turns.map((t, i) => ({ ...t, turnId: i + 1 })))}`, 8192)
  const value = typeof raw === 'string' ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) : raw
  if (!Array.isArray(value?.turns) || value.turns.length !== turns.length) throw Error('逐轮索引缺少轮次')
  return turns.map((t, i) => {
    const item = value.turns.find(x => x.turnId === i + 1)
    if (!item || typeof item.answerSummary !== 'string' || !item.answerSummary.trim()
      || (!t.questionPreview && (typeof item.questionPreview !== 'string' || !item.questionPreview.trim()))) throw Error(`第${i + 1}轮索引缺少提问缩影或回复小结`)
    return { ...t, questionPreview: t.questionPreview || item.questionPreview.trim(),
      answerSummary: item.answerSummary.trim(), turnIndexVersion: TURN_INDEX_VERSION }
  })
}

// 旧节点按首次访问补建，独立缓存，不重写后台内存持有的历史图谱。
export function createTurnIndexCache(file = TURN_INDEX_CACHE_FILE) {
  let cache = readCache(file)
  const pending = new Map()
  return async (turns, deps) => {
    if (turns.every(t => t.turnIndexVersion === TURN_INDEX_VERSION && t.questionPreview && t.answerSummary)) return turns
    // 批量补建可能由另一个进程完成，不能只看本实例启动时的快照。
    cache = { ...cache, ...readCache(file) }
    const key = hashOf(turns)
    if (Array.isArray(cache[key]) && cache[key].length === turns.length && cache[key].every(t =>
      t.turnIndexVersion === TURN_INDEX_VERSION && typeof t.questionPreview === 'string' && t.questionPreview.trim()
      && typeof t.answerSummary === 'string' && t.answerSummary.trim())) {
      return turns.map((t, i) => ({ ...t, ...cache[key][i] }))
    }
    if (!pending.has(key)) pending.set(key, (async () => {
      const indexed = await deriveTurnIndex(turns, deps)
      const summaries = indexed.map(t => ({ questionPreview: t.questionPreview, answerSummary: t.answerSummary, turnIndexVersion: TURN_INDEX_VERSION }))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const merged = { ...cache, ...readCache(file), [key]: summaries }
      if (!writeFileAtomic(file, JSON.stringify(merged))) throw Error('逐轮索引缓存保存失败')
      cache = merged
      return summaries
    })().finally(() => pending.delete(key)))
    const summaries = await pending.get(key)
    return turns.map((t, i) => ({ ...t, ...summaries[i] }))
  }
}

export const ensureTurnIndex = createTurnIndexCache()
