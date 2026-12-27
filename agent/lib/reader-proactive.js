/**
 * 主动提问：在用户没有具体问题时，主动去读者库拉一条经历链、追查一个可疑断点，
 * 再判断有没有真正只有读者本人能补的缺口。只读，不写回知识图谱或读者库。
 *
 * 流程（顺序执行，后一步只拿到前一步交回的报告/任务，不共享完整检索上下文）：
 *   1. 经历链子 agent：通过 investigateReader 查经历与目标，输出报告和疑似缺口；
 *   2. 主 agent：只根据报告判断是否值得再派一个全新子 agent 去追；
 *   3. 追问子 agent（可选）：独立核对断点是否成立、有没有后续材料；
 *   4. 主 agent：汇总两份报告，只输出“问一个问题”或“不问”的结构化判断。
 *
 * 这里不实现触发时机和消息落库；调用方（ask-reader / 外壳）决定什么时候运行、怎么显示。
 */
import { investigateReader } from './reader-investigation.js'

export const PROACTIVE_WORKER_BUDGET = 24

// 只认明确的邀请，不把普通提问误判成“让 AI 主动来问”。QQ、侧栏、命令行共用。
export function isProactiveRequest(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  if (/^[/／]\s*主动提问\s*$/.test(raw)) return true
  if (/^(?:那|好[，,、]?|行[，,、]?|可以[，,、]?)?\s*(?:你|您)?\s*(?:来|就)?\s*主动\s*提(?:个)?问\s*(?:吧|呗|一下|试试)?\s*[?？。！!～~]*$/.test(raw)) return true
  return /^(?:那|好[，,、]?|行[，,、]?)?\s*(?:你|您)?\s*(?:要|想|可以|能不能|可不可以)?\s*(?:就|也|来)?\s*(?:主动|多)?\s*(?:来)?\s*问(?:问)?我\s*(?:一|几)?\s*(?:个|些)?\s*(?:问题)?\s*(?:吧|呗|呀|啊|试试看?|看看)?\s*[?？。！!～~]*$/.test(raw)
}

// 从模型输出里取出第一个能解析成对象的 JSON；跳过代码围栏和前后说明。
export function extractJsonObject(text) {
  const raw = String(text || '').trim()
  for (let start = raw.indexOf('{'); start >= 0; start = raw.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          try {
            const value = JSON.parse(raw.slice(start, i + 1))
            if (value && typeof value === 'object' && !Array.isArray(value)) return value
          } catch {}
          break
        }
      }
    }
  }
  return null
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

// 主 agent 的结构化判断最多问两遍：第一遍不是可用的 JSON 时，把格式要求再说一遍。
async function askAgentJson({ complete, system, user, validate, invalidNote, signal }) {
  let previous = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [{ role: 'user', content: user }]
    if (attempt > 0) {
      messages.push({ role: 'assistant', content: previous || '（空）' })
      messages.push({ role: 'user', content: invalidNote })
    }
    const response = await complete({ system, messages, signal })
    const raw = cleanText(response?.content)
    const parsed = extractJsonObject(raw)
    const accepted = parsed && validate(parsed)
    if (accepted) return { value: accepted, raw }
    previous = raw
    signal?.throwIfAborted()
  }
  return null
}

function budgetText(maxCalls) {
  const stopAt = Math.max(4, Math.floor(maxCalls * 0.75))
  return [
    '你最多能用 ' + maxCalls + ' 次工具调用：到约 ' + stopAt + ' 次就停止继续检索，留最多 4 次核对最关键的原话，然后必须写出报告。已经查到的如实写，查不到就写这次没查到，不要写成“没有发生”，不要无限查。',
    '每轮检索回来后，先看摘要里读者自己用过的具体词（地名、人名、做过的动作、他的说法）。下一轮改用这些词、换一个入口或时间再问，不要只靠最初的抽象问法，也不要凭空列近义词。',
    '专项检索按完整问句的语义返回最多 30 条；keywords 只做字面补漏，只填上一轮真的在结果里看到的词，不填自己猜的泛词。概览和专项可以用 after、before 按收口日期（本机日历日，含当天）限定范围。关键处要调用核对原话。',
    '收口日期只是材料归档日期，不是事情发生时间；标为估算的日期（closedAtEstimated）不得当成确定的当天事实。',
    '不要写 [R数字] 引用标记，用收口日期、方面和简短概括说明出处；核对过原话的注明“已核原话”。',
  ].join('\n')
}

const EXPERIENCE_TASK = (maxCalls) => [
  '【你是子 agent，只负责主动了解这位读者的一条“经历与现实处境”链】',
  '没有具体问题要回答；这是一次主动了解。主 agent 会看你交回的报告，决定是否再派一个子 agent 去追，并最终决定要不要向读者提一个问题。你不要向读者写提问。',
  '从「经历与处境」「近况与目标」等入口查这位读者。把查到的材料按收口时间排成一条经历链：他实际经历过什么（生活、工作、住处、出行、做过的行动），处在什么现实条件里，想达成什么。',
  '严格区分“计划、打算、可能、AI 推断”和读者亲口说过、已经发生的事；摘要、来源和原话核对结果要分清。',
  '检查这条链自己是否完整：哪里断档、跳过、对不上、只有计划没有后续，或哪句结论超出了材料。若链通顺或缺口不值得问，就写没有。',
  budgetText(maxCalls),
  '只输出下面三节：',
  '【经历链】逐条：收口日期｜方面｜要点（核过原话的标注）',
  '【链的完整性】通 / 断在……；实际发生与计划、推断的区别',
  '【仍缺或想确认的】……（没有就写没有）',
].join('\n')

const MAIN_FOLLOWUP = [
  '【你是主 agent，只负责想和决定，不直接查库】',
  '刚才子 agent 完成了一条“经历与现实处境”链并交回报告。先读懂它让你对读者多知道了什么；再从这条链里找一处最值得继续追的线——要能从报告指到具体的时间、地点、人物或说法，追它最可能确认“这是真断点，还是只是第一轮没查到”，或者补上关键后续。',
  '不要让新子 agent 重复第一条链已经查清的事，也不要换一个无关话题。',
  '决定：是否派一个全新的子 agent 去追这一条线。如果要派，给它写清任务和必要背景，让它不需要看之前的对话也能独立开始。若报告已经够完整，或剩下的只是无关紧要的背景，就停。',
  '这一步不要直接向读者提问，只决定下一步去查什么。',
  '只输出一个 JSON，不要别的话：',
  '{"action":"followup","why":"为什么追这一条（具体）","task":"交给新子 agent 的独立任务，含必要背景、要核的具体问题和范围"}',
  '或 {"action":"stop","why":"为什么不追"}',
].join('\n')

const SECOND_TASK_HEAD = (maxCalls) => [
  '【你是主 agent 新派出的子 agent。你没有看过之前的对话，只有下面这份任务和背景。】',
  '请独立去读者库查清主 agent 交给你的这个追问。你只负责这一条路，不向读者写提问。',
  '背景报告里提到的具体说法，要用原话重新核对；背景报告不是证据。若发现背景报告核对错了、把推断当成了事实，要明确指出。',
  budgetText(maxCalls),
  '只输出下面三节：',
  '【这条新链查到什么】逐条：收口日期｜方面｜要点（标注核对过原话的）',
  '【和主 agent 的问题接不接得上】接上了什么，证据不足在哪',
  '【仍然缺或需要读者确认的】没有就写没有',
  '\n以下是主 agent 给你的任务和背景：\n',
].join('\n')

const MAIN_FINAL = [
  '【你是主 agent。现在把第一条经历链和刚追回来的报告摆在一起。】',
  '先看两条链合起来让你对读者的认识发生了什么变化；再看有没有一处真正只有读者本人能补、值得问的断点。不要把“这次没查到”说成“没有发生”；材料已能回答、或者只是无关紧要的背景，就不问。',
  '如果要问，只向读者提一个核心问题，直接对他说，用请教的口气，不用客套或审问；用一两句话说明你顺着哪几处看到了什么、中间哪里没接上，再问出这个缺口。可以提地名、时间；但带 closedAtEstimated 的日期是估算收口日，绝不能写成“某月某日你说／你去了”，要么写成“估算归在……”，要么不提具体日期。引用原话时引号里只能是逐字连续的片段，不能省略中间的字，记不准就改成不加引号的转述；不要写 [R数字]；不要提入口、检索、关键词、工具、材料编号等调查过程；不要问报告里已经明确说过的事；不要把推断当成读者的事实。报告里没查到的后续只能写“我这边没查到／记录里没看到”，不能写成“你从来没说过”“一直没讲”“从未发生”。如果问了也只有客套可答，就选不问。',
  '只输出一个 JSON，不要别的话：',
  '{"action":"ask","question":"直接对读者说的一段话，只问一个问题","reason":"为什么这是真断点、只有读者能补"}',
  '或 {"action":"none","reason":"为什么这次不问"}',
].join('\n')

function normalizeFollowup(value) {
  if (!value || typeof value !== 'object') return null
  const action = cleanText(value.action)
  if (action === 'stop') return { action: 'stop', why: cleanText(value.why) }
  if (action !== 'followup') return null
  const task = cleanText(value.task)
  if (!task) return null
  return { action: 'followup', why: cleanText(value.why), task }
}

function normalizeFinal(value) {
  if (!value || typeof value !== 'object') return null
  const action = cleanText(value.action)
  if (action === 'none') return { action: 'none', reason: cleanText(value.reason) }
  if (action !== 'ask') return null
  // 读者不该看到调查编号；若模型仍写进问句，去掉编号本身，保留原话和问题。
  const question = cleanText(value.question).replace(/\s*\[R\d+\]/g, '').trim()
  if (!question) return null
  return { action: 'ask', question, reason: cleanText(value.reason) }
}

function hasToolCallMarkup(text) {
  return /<(?:tool_call|function_calls|tool_use|invoke)(?:\s|>)/i.test(text) || /antml:/i.test(text)
}

// 个别模型会把工具调用写成正文标记而不是真正的工具请求；去掉这些标记后若还有报告正文就保留。
function stripToolCallMarkup(text) {
  return String(text || '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, '')
    .replace(/<tool_use>[\s\S]*?<\/tool_use>/gi, '')
    .replace(/<invoke[^>]*>[\s\S]*?<\/invoke>/gi, '')
    .replace(/<\/?(?:tool_call|function_calls|tool_use|invoke)(?:\s[^>]*)?>/gi, '')
    .trim()
}

async function runWorker({ label, task, input, budget, deps, complete }) {
  const started = Date.now()
  const title = label === 'experience' ? '经历链子 agent' : '追问子 agent'
  let answer = ''
  let rounds = 0
  let trace = []
  let retriedForToolLeak = false
  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptInput = attempt === 0
      ? input
      : input + '\n\n【上一轮输出问题】上一轮你只输出了工具调用标记文本，没有交回报告。这次请直接按三节写出报告，不要再输出 tool_call、invoke 或 XML 标记；需要工具就正常调用工具。'
    const result = await investigateReader({
      task, input: attemptInput, complete,
      overview: deps.overview, search: deps.search, questionAt: deps.questionAt,
      conversational: true, maxCalls: budget, signal: deps.signal,
      onReasoning: deps.onReasoning ? event => deps.onReasoning({ stage: label, ...event }) : undefined,
      onChoices: deps.onChoices ? batch => deps.onChoices({ stage: label, ...batch }) : undefined,
      onCall: deps.onCall ? event => deps.onCall({ stage: label, ...event }) : undefined,
    })
    rounds += result.rounds
    trace = trace.concat(result.trace)
    const raw = cleanText(result.answer)
    if (!hasToolCallMarkup(raw)) { answer = raw; break }
    if (attempt === 0) { retriedForToolLeak = true; continue }
    const cleaned = stripToolCallMarkup(raw)
    if (cleaned.length >= 20) answer = cleaned
  }
  if (!answer) throw Error(title + '没有返回报告' + (retriedForToolLeak ? '（两次都只输出了工具调用标记）' : ''))
  return {
    label, answer, rounds, trace, elapsedMs: Date.now() - started,
    ...(retriedForToolLeak && { retriedForToolLeak: true }),
  }
}

/**
 * 跑完整条主动提问流程。
 * deps 需提供 complete / overview / search / questionAt；可选 signal 与回调。
 * 返回 { asked, question, reason, followup, stages, workerCalls, rounds }。
 */
export async function exploreReaderGaps(deps) {
  const { complete, signal } = deps
  if (typeof complete !== 'function') throw Error('主动提问需要 complete 模型调用函数')
  const budget = Number.isInteger(deps.workerBudget) && deps.workerBudget >= 2 && deps.workerBudget <= 30
    ? deps.workerBudget : PROACTIVE_WORKER_BUDGET
  signal?.throwIfAborted()

  const experience = await runWorker({
    label: 'experience',
    task: EXPERIENCE_TASK(budget),
    input: '请主动查这位读者的经历与现实处境，按任务写报告。',
    budget, deps, complete,
  })
  signal?.throwIfAborted()

  const chooserUser = '第一条经历链的报告：\n' + experience.answer
  const chooser = await askAgentJson({
    complete, signal, system: MAIN_FOLLOWUP, user: chooserUser,
    validate: normalizeFollowup,
    invalidNote: '上一版不是有合法 action 的 JSON。只输出一个 JSON：{"action":"followup","why":"...","task":"..."} 或 {"action":"stop","why":"..."}；不要再输出别的文字。',
  })
  if (!chooser) {
    return {
      asked: false, question: null,
      reason: '主 agent 没有给出可用的追问判断，这次不向读者提问。',
      followup: null,
      stages: { experience, chooser: { invalid: true } },
      workerCalls: experience.trace.length, rounds: experience.rounds,
    }
  }
  if (chooser.value.action !== 'followup') {
    return {
      asked: false, question: null, reason: chooser.value.why || '第一条经历链已经够完整，不需要再追问。',
      followup: null,
      stages: { experience, chooser: { ...chooser.value, raw: chooser.raw } },
      workerCalls: experience.trace.length, rounds: experience.rounds,
    }
  }

  const followup = { action: 'followup', why: chooser.value.why, task: chooser.value.task }
  const secondInput = [
    SECOND_TASK_HEAD(budget),
    '主 agent 的要求：' + followup.task,
    '为什么追：' + (followup.why || '（未说明）'),
    '\n第一条经历链报告（只作背景，不能当证据，不要照抄）：\n' + experience.answer,
  ].join('\n')
  const followupStage = await runWorker({
    label: 'followup',
    task: '请按主 agent 给你的任务独立调查这一条路，按任务写报告。',
    input: secondInput,
    budget, deps, complete,
  })
  signal?.throwIfAborted()

  const finalUser = JSON.stringify({
    第一条经历链报告: experience.answer,
    主agent选定的追问: followup,
    追问子agent报告: followupStage.answer,
  }, null, 2)
  const final = await askAgentJson({
    complete, signal, system: MAIN_FINAL, user: finalUser,
    validate: normalizeFinal,
    invalidNote: '上一版不是合法的 JSON。只输出一个 JSON：{"action":"ask","question":"...","reason":"..."} 或 {"action":"none","reason":"..."}；不要再输出别的文字。',
  })
  const stages = {
    experience, chooser: { ...chooser.value, raw: chooser.raw },
    followup: followupStage, final: final ? { ...final.value, raw: final.raw } : { invalid: true },
  }
  const workerCalls = experience.trace.length + followupStage.trace.length
  const rounds = experience.rounds + followupStage.rounds
  if (!final) return { asked: false, question: null, reason: '主 agent 没有给出可用的最终判断，这次不向读者提问。', followup, stages, workerCalls, rounds }
  if (final.value.action === 'none') return { asked: false, question: null, reason: final.value.reason || '两链合起来没有值得向读者追问的断点。', followup, stages, workerCalls, rounds }
  return { asked: true, question: final.value.question, reason: final.value.reason || '', followup, stages, workerCalls, rounds }
}
