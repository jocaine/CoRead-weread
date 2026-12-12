import { parseDraftTasks, TASK_LIMITS } from './l3-tasks.js'
import { readNodeReport } from './reading-node-agent.js'
import { isFatalConfigError } from './error-classify.js'

const DISPATCH_SYSTEM = '你替这位读者看视频，负责向旧讨论派题。作者的 claim 不是用户的问题或立场。只从目录寻找可帮助理解本段的用户思考线索，不假设用户已经理解或接受。目录不是原始证据。'

/** 一段一次派题；每个选中节点只读取自身原始问答。写作者收到报告，不再通读候选全文。 */
export async function collectReadingDiscussionReports({ bite, discussions, nodeOf, complete,
  intent = '', matches = [], getIndex, checkStop = () => {}, diagnostic = () => {} }) {
  if (!discussions.length) return { reports: [], discussions: [], notice: '' }
  const candidates = discussions.map((d, i) => {
    const node = nodeOf?.(d.id)
    return { kid: `K-${i + 1}`, id: d.id, title: node?.point || '', matchedMaterial: matches.find(m => m.id === d.id)?.matchedText || '',
      clues: [...new Set([...(node?.aliases || []), ...(node?.descriptions || [])].filter(Boolean))],
      sources: d.discussions.map(x => ({ book: x.book, chapter: x.chapter })) }
  })
  const prompt = `你在为读者理解本段作准备，不是回答作者的问题。当前作者主张和论证只作派题背景，不是用户已经认同的观点。
从候选目录找能帮助理解本段具体问题的旧讨论。给选中的节点派一道只索取旧记录的题，可以问用户当时卡在哪、解释到了哪、后来如何回应，也可以问曾用过的具体例子或区分。说明这份记录能帮读者看清本段哪一步。只有同类话题或通用道理就标为无，可以全部标为无。
材料：${JSON.stringify({ claim: bite.claim, note: bite.note, text: bite.text, intent, candidates })}
逐个候选输出一行，沿用此格式：
K-1：请交出当时关于某个具体问题的用户理解、助手解释、用户后续回应与记录边界｜用途：帮助理解本段哪一点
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
  diagnostic('代读旧讨论派题', { claim: bite.claim, candidates, raw,
    tasks: candidates.map(c => ({ id: c.id, task: tasks.get(c.kid) || '', purpose: purposes.get(c.kid) || '', reason: unused.get(c.kid) || '' })) })
  const selected = candidates.filter(c => tasks.get(c.kid))
  // 节点之间相互独立，报告并行读取；全部结果收齐后才交给本段写作。
  const results = await Promise.allSettled(selected.map(async c => {
    checkStop()
    const original = discussions.find(d => d.id === c.id)
    return readNodeReport({ original, candidate: c, task: tasks.get(c.kid), purpose: purposes.get(c.kid) || '',
      bite, intent, complete, checkStop, diagnostic, ...(getIndex ? { getIndex } : {}) })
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
