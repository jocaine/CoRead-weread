import { parseDraftTasks, TASK_LIMITS } from './l3-tasks.js'
import { readNodeReport } from './reading-node-agent.js'
import { isFatalConfigError } from './error-classify.js'
import { MAX_CANDIDATES } from './graph-vector-search.js'

const DISPATCH_SYSTEM = '你替这位读者看视频，负责向旧讨论派题。作者的 claim 不是用户的问题或立场。只从目录寻找可帮助理解本段的用户思考线索，不假设用户已经理解或接受。目录不是原始证据。'

/** 各段仍独立检索。合并同一条视频内重复命中的目录，回读后只交给所选段落。 */
export async function prepareVideoMaterials(materials, options) {
  const slots = new Map(), byId = new Map()
  const output = materials.map(({ matches, discussions, ...material }, i) => {
    for (const original of discussions) {
      if (!slots.has(original.id)) slots.set(original.id, [])
      const entries = slots.get(original.id)
      if (entries.at(-1)?.number === i + 1) continue
      byId.set(original.id, original)
      const matchedText = matches.find(m => m.id === original.id)?.matchedText || ''
      entries.push({ number: i + 1, claim: material.partBite.claim, matchedText })
    }
    return { ...material, prepared: { reports: [], notice: '' }, discussions: [] }
  })
  // 每批最多八个候选，和现有逐段候选规模相当。所有批都处理，不丢弃后面的候选。
  const batches = []
  const unique = [...byId.values()]
  for (let i = 0; i < unique.length; i += MAX_CANDIDATES) batches.push(unique.slice(i, i + MAX_CANDIDATES))
  const groups = await Promise.all(batches.map(async discussions => {
    const numbers = new Set(discussions.flatMap(d => slots.get(d.id).map(s => s.number)))
    const parts = [...numbers].sort((a, b) => a - b).map(number => {
      const { claim, note, focus } = output[number - 1].partBite
      return { number, claim, note, focus }
    })
    const matches = discussions.map(({ id }) => ({ id, matchedText: [...new Set(slots.get(id).map(s => s.matchedText).filter(Boolean))].join(' / ') }))
    const prepared = await collectReadingDiscussionReports({ ...options, video: true, slots, discussions, matches, bite: { parts } })
    return { numbers, prepared }
  }))
  for (const { numbers, prepared } of groups) {
    for (const { number, ...report } of prepared.reports) {
      const item = output[number - 1]
      item.prepared.reports.push(report)
      item.discussions.push(byId.get(report.id))
    }
    if (prepared.notice) for (const number of numbers) {
      const item = output[number - 1]
      item.prepared.notice = prepared.notice
      item.retrievalNotice = [...new Set([item.retrievalNotice, prepared.notice].filter(Boolean))].join('；')
    }
  }
  return output
}

/** 普通材料一段一次派题，多段视频用 slots 指定每条讨论实际命中的范围。 */
export async function collectReadingDiscussionReports({ bite, discussions, nodeOf, complete,
  intent = '', video = false, matches = [], slots, getIndex, checkStop = () => {}, diagnostic = () => {} }) {
  if (!discussions.length) return { reports: [], discussions: [], notice: '' }
  const candidates = discussions.map((d, i) => {
    const node = nodeOf?.(d.id)
    // 只有一个问题的记录可以直接用它的提问缩影。多轮记录留到选中后按目录回读。
    const only = video && d.discussions.length === 1 && d.discussions[0].exchanges?.length === 1
      ? d.discussions[0].exchanges[0].questionPreview : ''
    const matchedMaterial = matches.find(m => m.id === d.id)?.matchedText || ''
    const clues = [...new Set([only, ...(node?.aliases || []), ...(node?.descriptions || [])].filter(Boolean))]
    return { kid: `K-${i + 1}`, id: d.id, title: node?.point || '', matchedMaterial,
      ...(slots ? { sections: slots.get(d.id).map(s => s.number) } : {}),
      clues: video ? clues.filter(q => q !== matchedMaterial && q !== node?.point) : clues,
      sources: d.discussions.map(x => ({ book: x.book, chapter: x.chapter })) }
  })
  const context = slots ? { parts: bite.parts } : discussionContext(bite, video)
  const priority = intent
    ? '严格以 intent 为准。能解释视频主题却不能回答 intent 的，一律标无。字幕没回答所问的内容时，不用往事填补。'
    : '先读每位候选的实际疑问，再回看视频片段。把场景、人名、行业换掉，读者当时分不清的两件事能否被其中一个例子分开？这条视频若能回答、修正或具体说明那个旧问题，就去查记录。即使没有提到同一个场景，即使只用到一处旁例，也应去查。videoQuestion 是从视频归纳的难题，不代表读者说过。只有话题或词语相同就标无。'
  const prompt = `你在为读者理解本段作准备，不是回答作者的问题。当前作者主张和论证只作派题背景，不是用户已经认同的观点。
从候选目录找能帮助理解本段具体问题的旧讨论。给选中的节点派一道只索取旧记录的题，可以问用户当时卡在哪、解释到了哪、后来如何回应，也可以问曾用过的具体例子或区分。说明这份记录能帮读者看清本段哪一步。只有同类话题或通用道理就标为无，可以全部标为无。
材料：${JSON.stringify({ ...context, ...(!intent && video && bite.connection ? { videoQuestion: bite.connection } : {}), intent, candidates })}
${video ? priority + '\n' : ''}${slots ? 'parts 是各段的主张。对每个候选，从它的 sections 中只选最能回应旧问题的一段。用途必须以第N段开头，N 用该段的整数编号。\n' : ''}逐个候选输出一行，沿用此格式：
K-1：请交出当时关于某个具体问题的用户理解、助手解释、用户后续回应与记录边界｜用途：${slots ? '第N段，' : ''}帮助理解本段哪一点
或 K-1：无｜具体原因
只输出这些行，不写讲解。`
  let raw
  let tasks
  const unused = new Map(), purposes = new Map()
  try {
    checkStop()
    raw = await complete({ kind: '代读旧讨论派题', system: DISPATCH_SYSTEM, thinking: false,
      contentOnly: true, temperature: 0, maxTokens: TASK_LIMITS.askTokens,
      messages: [{ role: 'user', content: prompt }] })
    checkStop()
    tasks = parseDraftTasks(raw, candidates.map(c => c.kid), unused, purposes)
    if (tasks.size !== candidates.length) throw Error('派题未逐项交代候选的任务或不用原因')
  } catch (error) {
    checkStop()
    if (error?.code === 'COREAD_USER_STOPPED' || isFatalConfigError(error)) throw error
    diagnostic('代读旧讨论派题', { claim: bite.claim, candidates, raw, error: error.message })
    return { reports: [], discussions: [], notice: '旧讨论派题未完成，不能据此判断读者的理解进度。' }
  }
  const target = new Map()
  if (slots) for (const c of candidates) {
    if (!tasks.get(c.kid)) continue
    const number = Number(purposes.get(c.kid)?.match(/^第\s*(\d+)\s*段/u)?.[1])
    const slot = slots.get(c.id).find(s => s.number === number)
    if (slot) target.set(c.id, slot)
    else {
      tasks.set(c.kid, '')
      unused.set(c.kid, '未选中有效的命中段落')
    }
  }
  diagnostic('代读旧讨论派题', { claim: bite.claim, candidates, raw,
    tasks: candidates.map(c => ({ id: c.id, task: tasks.get(c.kid) || '', purpose: purposes.get(c.kid) || '',
      ...(slots ? { number: target.get(c.id)?.number } : {}), reason: unused.get(c.kid) || '' })) })
  const selected = candidates.filter(c => tasks.get(c.kid))
  // 选题已经定位到相关段落。回查每条旧记录只需要作者主张、具体任务和用途。
  // 否则读一次旧提问、交一次报告就要重复输入两次整段字幕。
  // 节点之间相互独立，报告并行读取；全部结果收齐后才交给本段写作。
  const results = await Promise.allSettled(selected.map(async c => {
    checkStop()
    const original = discussions.find(d => d.id === c.id)
    const slot = target.get(c.id)
    const result = await readNodeReport({ original, candidate: slot ? { ...c, matchedMaterial: slot.matchedText } : c,
      task: tasks.get(c.kid), purpose: purposes.get(c.kid) || '',
      bite: video ? { claim: slot?.claim || bite.claim } : bite, intent, complete, checkStop, diagnostic,
      ...(getIndex ? { getIndex } : {}) })
    return result && slot ? { ...result, number: slot.number } : result
  }))
  const reports = []
  let failures = 0
  for (const [i, result] of results.entries()) {
    checkStop()
    if (result.status === 'fulfilled') { if (result.value) reports.push(result.value); continue }
    if (result.reason?.code === 'COREAD_USER_STOPPED' || isFatalConfigError(result.reason)) throw result.reason
    failures++
    diagnostic('代读旧讨论报告失败', { id: selected[i].id, error: result.reason?.message || String(result.reason) })
  }
  return { reports, discussions: discussions.filter(d => reports.some(r => r.id === d.id)),
    notice: failures ? '部分旧讨论报告未完成，未据此推断读者已经理解或接受。' : '' }
}

// 总体判断时派题只需重点原句和相邻语境。原文由后面的写作者核对。
// 两条路径都按一行一个定位单元准备 partBite，无法按编号还原时保留整段。
function discussionContext(bite, video) {
  const { claim, note, text } = bite
  if (!video || !bite.review?.length) return { claim, note, text }
  const lines = text.split('\n')
  if (lines.length !== bite.to - bite.from + 1) return { claim, note, text }
  const selected = new Set(bite.review.flatMap(n => [n - 1, n, n + 1]))
  const excerpts = lines.flatMap((line, i) => selected.has(i + bite.from) ? [{ n: i + bite.from, text: line }] : [])
  return excerpts.length && excerpts.length < lines.length ? { claim, excerpts } : { claim, note, text }
}
