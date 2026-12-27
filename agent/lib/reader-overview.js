import { readerIndexRecords, readerAspectLabel } from './reader-index.js'

// 大类只描述观察范围。每个方面分别选取材料，不在九个方面之间混排。
export const READER_GROUPS = [
  { id: 'reality', label: '他所处的现实', aspects: ['experience_context', 'current_goals'] },
  { id: 'concerns', label: '他的内在关注', aspects: ['interests', 'values'] },
  { id: 'understanding', label: '他如何认识世界', aspects: ['knowledge_experience', 'current_views', 'thinking_progress', 'thinking_style'] },
  { id: 'reading', label: '他与阅读的关系', aspects: ['reading_intent'] },
]

export const ASPECT_PURPOSES = {
  experience_context: '了解读者经历过哪些事、处于什么环境、受哪些现实条件限制。',
  current_goals: '查读者某一阶段在做什么、想达成什么、遇到哪些实际困难。',
  interests: '查读者反复提出、希望弄明白的具体问题。',
  values: '查读者做取舍时在意的原则、不能接受的代价和判断标准。',
  knowledge_experience: '查读者已掌握哪些概念、方法或实践经验，避免把接触过当成掌握了。',
  current_views: '查读者对某个问题曾明确表达的判断、分歧与保留。',
  thinking_progress: '追踪读者的一个疑问如何变化、哪里得到解答、还有什么没想通。',
  thinking_style: '查读者习惯怎样思考、论证、寻找反例或检验自己的判断。',
  reading_intent: '查读者过去为什么选择某类材料、带着什么问题读、希望从中获得什么。',
}

const rank = item => (item.source === 'user' ? 3 : 0) + ({ direct: 2, supported: 1 }[item.certainty] ?? 0)

const eligible = (item, aspect) => item.aspect === aspect && item.source !== 'assistant' &&
  item.evidence.some(e => e.kind === 'question' && /^[1-9]\d*$/.test(e.ref))

function eligibleNodes(records, aspect) {
  const best = new Map()
  for (const item of records) {
    if (!eligible(item, aspect)) continue
    const existing = best.get(item.nodeId)
    if (!existing || rank(item) > rank(existing)) best.set(item.nodeId, item)
  }
  return best
}

// 仅通用入口明确不限定主题时使用跨时期摘录。选书调查必须提供问题。
function samplePeriods(best, count) {
  const dated = [...best.values()].filter(r => r.closedAt).sort((a, b) => a.closedAt - b.closedAt)
  const undated = [...best.values()].filter(r => !r.closedAt)
  const sample = []
  const slots = Math.min(count - (undated.length ? 1 : 0), dated.length)
  for (let i = 0; i < slots; i++) {
    const period = dated.slice(Math.floor(i * dated.length / slots), Math.floor((i + 1) * dated.length / slots))
    sample.push(period.reduce((a, b) => rank(a) > rank(b) ? a : b))
  }
  sample.push(...undated.sort((a, b) => rank(b) - rank(a)).slice(0, count - sample.length))
  return sample.map(item => ({ ...item, matchedText: item.descriptions[0] }))
}

// 先在该方面所有材料中按语义相关度排序，再按节点去重，避免同一讨论占满概览。
// 不用跨时期摘录填空。交给模型时再由 formatHits 按收口时间排列。
async function relevantNodes(query, aspect, count, search, filters = {}) {
  const matches = await search(query, { aspects: [aspect], ...filters })
  const selected = new Map()
  for (const match of matches) {
    if (selected.has(match.nodeId) || !eligible(match, aspect)) continue
    selected.set(match.nodeId, match)
    if (selected.size === count) break
  }
  return [...selected.values()]
}

export async function readerOverview(index, group, { question, indexTexts, search, after, before } = {}) {
  // keywords 只作为专项检索的补漏提示，不能拿来做概览的硬筛选；概览始终看时间范围内的全部材料。
  const filters = { ...(after !== undefined && { after }), ...(before !== undefined && { before }) }
  const records = readerIndexRecords(index, { aspects: group.aspects, ...filters })
  const perAspect = Math.min(6, Math.floor(12 / group.aspects.length))
  const sections = []
  for (const aspect of group.aspects) {
    const best = eligibleNodes(records, aspect)
    const query = indexTexts ? indexTexts[aspect].trim() : question
    const sample = query
      ? await relevantNodes(query, aspect, perAspect, search, filters)
      : samplePeriods(best, perAspect)
    sections.push({
      aspect: readerAspectLabel(aspect), nodes: best.size,
      undated: [...best.values()].filter(r => !r.closedAt).length, sample,
    })
  }
  return sections
}
