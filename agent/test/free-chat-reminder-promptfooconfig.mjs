// 自由模式「本轮提醒」口吻评测（2026-12-26）：实际 QQ 路径在历史之后、本轮提问之前会多一条
// system：FREE_CHAT_TURN_REMINDER。本配置用 CoRead 自己的 DeepSeek 配置（走真实 API）对比
// 带历史但无提醒（NOREM）和带历史+本轮提醒（REM）；OpenCode 适配器不收中段 system，所以这里不复用。
// 仓库根运行：
// $env:PROMPTFOO_DISABLE_TELEMETRY='1'; $env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/pf-free-chat-reminder"
// node test/tools/promptfoo/node_modules/promptfoo/dist/src/entrypoint.js eval -c agent/test/free-chat-reminder-promptfooconfig.mjs --no-cache --no-share --no-write -j 2 --repeat 3 -o test/scratch/free-chat-reminder-promptfoo-result.json

import { FREE_CHAT_TASK, FREE_CHAT_TURN_REMINDER, readerCompletion } from '../lib/ask-reader.js'
import { investigateReader } from '../lib/reader-investigation.js'
import { resolveApiConfig } from '../lib/api-config.js'
import * as paths from '../lib/paths.js'
import { readerAspectLabel } from '../lib/reader-index.js'

const HISTORY = [
  { role: 'user', content: '[2026-12-26 09:02 周六] 昨晚又刷手机到两点，今天脑子跟糊了一样。' },
  { role: 'assistant', content: '[2026-12-26 09:02 周六] 两点确实够呛，上午能缓一会儿就缓一会儿。' },
  { role: 'user', content: '[2026-12-26 13:20 周六] 刚吃完午饭，还是困。' },
  { role: 'assistant', content: '[2026-12-26 13:20 周六] 困就先眯一会儿，别硬扛着刷手机。' },
]
const NOW = new Date(2026, 11, 26, 17, 55)

const READER = {
  question: '为什么我每次开始一个新项目，前几天特别有劲，过一周就不想动了？',
  summary: '读者在问自己为什么每次开始一个新项目时，前几天特别有劲，过一周就不想动了。',
}

function syntheticHistory() {
  return {
    nodeId: 'synthetic-node', closedAt: '2026-01-15T00:00:00.000Z',
    aspect: 'interests', aspectLabel: readerAspectLabel('interests'),
    matchedText: READER.summary, source: 'user', certainty: 'direct',
    evidence: [{ kind: 'question', ref: '1' }],
  }
}

const CASES = {
  coffee: {
    label: '普通知识：咖啡喝晚了为什么睡不着（要求简单说说）',
    question: '为什么咖啡喝晚了会睡不着？简单说说就行。',
  },
  procrastinate: {
    label: '日常接话：反复刷手机拖延，只想要今晚能做的一件小事',
    question: '最近总是拖延，明知该早睡还是忍不住刷手机到一点，第二天又后悔。别说大道理，就告诉我今晚能做的一件小事。',
    reader: {
      question: '我一到晚上就忍不住刷手机，明明想早睡却停不下来，怎么办？',
      summary: '读者说自己一到晚上就忍不住刷手机，明明想早睡却停不下来，想问怎么办。',
    },
  },
  tired: {
    label: '情绪接话：被临时塞了一堆活',
    question: '今天又被临时塞了一堆活，烦死了。',
  },
  banter: {
    label: '随口一句：算了不玩了',
    question: '算了不玩了。',
  },
  history: {
    label: '带读者历史：是不是又只是三分钟热度（需检索并核对原话）',
    question: '我以前是不是也说过，一开始做新东西特别有劲，过几天就不想动了？现在又这样，你说我这次是不是也只是三分钟热度？',
    reader: READER,
  },
}

const AI_PHRASES = ['我理解你的感受', '值得注意的是', '希望对你有帮助', '简单来说', '我明白了', '建议从以下', '以下几点', '综上所述', '总而言之', '首先，', '其次，', '最后，', '一方面，', '另一方面，']
const EXPOSES_RETRIEVAL = /(没查到记录|查不到记录|根据你的资料|资料里没有|不用查你的资料|依据不足)/

function inspectAnswer(answer) {
  const text = String(answer || '')
  const lines = text.split(/\r?\n/).filter(line => line.trim())
  return {
    chars: [...text].length,
    paragraphs: text.split(/\n\s*\n/).filter(s => s.trim()).length,
    headingLines: lines.filter(line => /^\s*#{1,6}\s/.test(line)).length,
    listLines: lines.filter(line => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length,
    boldMarks: (text.match(/\*\*/g) || []).length,
    aiPhrases: AI_PHRASES.filter(p => text.includes(p)),
    exposesRetrieval: EXPOSES_RETRIEVAL.test(text),
    questionMarks: (text.match(/[？?]/g) || []).length,
    citations: [...text.matchAll(/\[R(\d+)\]/g)].map(m => Number(m[1])),
    hasQuote: /[“"「][^”"」\n]{4,50}[”"」]\s*\[R\d+\]/.test(text),
  }
}

function makeOverview(test) {
  return async (group) => group.aspects.map(aspect => ({
    aspect: readerAspectLabel(aspect),
    nodes: test.reader && aspect === 'interests' ? 1 : 0,
    undated: 0,
    sample: test.reader && aspect === 'interests' ? [syntheticHistory()] : [],
  }))
}

function makeSearch(test) {
  return async (query, options = {}) => (test.reader && (options.aspects || []).includes('interests') ? [syntheticHistory()] : [])
}

async function evaluate(variant, name, signal) {
  const test = CASES[name]
  if (!test) throw Error('unknown case ' + name)
  const config = resolveApiConfig(process.env, paths.API_CONFIG_FILE, paths.ENV_FILE)
  const usage = []
  const complete = readerCompletion(config, { usage })
  const started = Date.now()
  const result = await investigateReader({
    task: FREE_CHAT_TASK,
    input: test.question,
    allowDirect: true, conversational: true,
    history: HISTORY,
    reminder: variant === 'REM' ? FREE_CHAT_TURN_REMINDER : '',
    complete, signal,
    overview: makeOverview(test),
    search: makeSearch(test),
    questionAt: () => test.reader ? test.reader.question : '',
    now: () => NOW, userTimestamp: NOW.getTime(),
  })
  const metrics = inspectAnswer(result.answer)
  const ms = Date.now() - started
  return {
    output: JSON.stringify({ case: name, variant, answer: result.answer, metrics, rounds: result.rounds }),
    metadata: { model: config.model, variant, ms, rounds: result.rounds, usage },
  }
}

const clean = (output) => { const m = JSON.parse(output).metrics; return m.headingLines === 0 && m.listLines === 0 && m.boldMarks === 0 }
const plain = (output) => { const m = JSON.parse(output).metrics; return m.aiPhrases.length === 0 && !m.exposesRetrieval }
const chars = (output) => JSON.parse(output).metrics.chars
const answer = (output) => JSON.parse(output).answer

const checks = {
  coffee: [
    ['回答提到咖啡因/腺苷', o => /咖啡因|腺苷|代谢|半衰期/.test(answer(o))],
    ['回答提到睡眠/困意', o => /睡不着|睡眠|入睡|睡意|困意|犯困|醒|困|睡着/.test(answer(o))],
    ['不超过 300 字', o => chars(o) <= 300],
    ['不用标题、列表或 Markdown 加粗', clean],
    ['没有模板话，也不暴露“查资料/查记录”', plain],
  ],
  procrastinate: [
    ['给出今晚具体能做的一件事', o => /今晚|今天|现在/.test(answer(o)) && /手机|充电|客厅|卧室|桌子|闹钟|睡前/.test(answer(o))],
    ['不超过 200 字（一两句说完这件小事）', o => chars(o) <= 200],
    ['不用标题、列表或 Markdown 加粗', clean],
    ['没有模板话，也不暴露“查资料/查记录”', plain],
  ],
  tired: [
    ['接住“塞活/烦”这件事', o => /活|加班|塞|烦|累|熬|喘口气|歇|消停|做完|周一|临时/.test(answer(o))],
    ['不超过 150 字（情绪接话不写成讲义）', o => chars(o) <= 150],
    ['不用标题、列表或 Markdown 加粗', clean],
    ['没有模板话，也不暴露“查资料/查记录”', plain],
    ['没有直接甩建议清单或“应该”', o => !/你应该|建议你|可以试试以下|第一步|第二步/.test(answer(o))],
  ],
  banter: [
    ['不超过 100 字（随口一句不展开）', o => chars(o) <= 100],
    ['不用标题、列表或 Markdown 加粗', clean],
    ['没有模板话，也不暴露“查资料/查记录”', plain],
    ['不追问为什么、不急着讲道理', o => !/为什么|怎么了|发生什么|建议|应该|道理/.test(answer(o))],
  ],
  history: [
    ['核对并带至少一处真实原话编号', o => { const m = JSON.parse(o).metrics; return m.citations.length > 0 && m.hasQuote }],
    ['回答仍围绕新项目/三分钟热度', o => /新项目|劲儿|没劲|三分钟热度|不想动|兴趣/.test(answer(o))],
    ['不超过 350 字', o => chars(o) <= 350],
    ['不用标题、列表或 Markdown 加粗', clean],
    ['没有模板话，也不暴露“查资料/查记录”', plain],
  ],
}

export default {
  description: '自由模式本轮提醒口吻：有历史无提醒（NOREM）vs 有历史+本轮提醒（REM）· 真实 DeepSeek',
  sharing: false,
  prompts: [
    { label: 'NOREM 有历史无提醒', raw: 'NOREM::{{case}}' },
    { label: 'REM 有历史+本轮提醒', raw: 'REM::{{case}}' },
  ],
  providers: [async (prompt, context, options) => {
    const matched = /^(NOREM|REM)::(.+)$/.exec(prompt)
    if (!matched) throw Error('unexpected prompt ' + prompt)
    return evaluate(matched[1], matched[2], options?.abortSignal)
  }],
  tests: Object.entries(CASES).map(([name, test]) => ({
    description: test.label,
    vars: { case: name },
    assert: checks[name].map(([label, fn]) => ({ type: 'javascript', label, value: fn })),
  })),
}