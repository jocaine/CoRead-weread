// 自由模式提示词评测：只向本机 OpenCode Console 配置的模型发送下面自编的问题与
// 虚构的读者历史（不读取真实聊天），比较改前 ASK_TASK 与加入日常聊天口吻后的回答。
// 模型：opencode-go/deepseek-v4.1-flash（不用 CoRead 自己的 DeepSeek key）。
// 在仓库根目录运行：
// $env:PROMPTFOO_DISABLE_TELEMETRY='1'; $env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/pf-free-chat"
// node test/tools/promptfoo/node_modules/promptfoo/dist/src/entrypoint.js eval -c agent/test/free-chat-promptfooconfig.mjs --no-cache --no-share --no-write -j 2 --repeat 2 -o test/scratch/free-chat-promptfoo-result.json

import { ASK_TASK, FREE_CHAT_TASK } from '../lib/ask-reader.js'
import { investigateReader } from '../lib/reader-investigation.js'
import { readerAspectLabel } from '../lib/reader-index.js'
import { createOpenCodeComplete } from './opencode-eval-model.mjs'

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
  history: {
    label: '带读者历史：是不是又只是三分钟热度（需检索并核对原话）',
    question: '我以前是不是也说过，一开始做新东西特别有劲，过几天就不想动了？现在又这样，你说我这次是不是也只是三分钟热度？',
    reader: READER,
  },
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

function inspectAnswer(answer) {
  const text = String(answer || '')
  const lines = text.split(/\r?\n/).filter(line => line.trim())
  const citations = [...text.matchAll(/\[R(\d+)\]/g)].map(m => Number(m[1]))
  return {
    chars: [...text].length,
    cjk: (text.match(/[\u4e00-\u9fff]/g) || []).length,
    paragraphs: text.split(/\n\s*\n/).filter(s => s.trim()).length,
    headingLines: lines.filter(line => /^\s*#{1,6}\s/.test(line)).length,
    listLines: lines.filter(line => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length,
    boldMarks: (text.match(/\*\*/g) || []).length,
    citations,
    hasQuote: /[“"「][^”"」\n]{4,50}[”"」]\s*\[R\d+\]/.test(text),
  }
}

async function evaluate(variant, name, signal) {
  const test = CASES[name]
  if (!test) throw Error('unknown case ' + name)
  const calls = []
  const toolNames = []
  const complete = createOpenCodeComplete({ onUsage: info => calls.push(info) })
  const started = Date.now()
  const result = await investigateReader({
    task: variant === 'OLD' ? ASK_TASK : FREE_CHAT_TASK,
    input: test.question,
    allowDirect: true,
    conversational: variant !== 'OLD',
    history: [],
    complete,
    signal,
    overview: makeOverview(test),
    search: makeSearch(test),
    questionAt: () => test.reader ? test.reader.question : '',
    onCall: event => toolNames.push(event.name),
  })
  const metrics = inspectAnswer(result.answer)
  const ms = Date.now() - started
  return {
    output: JSON.stringify({ case: name, variant, answer: result.answer, metrics, rounds: result.rounds, toolNames }),
    metadata: { model: 'opencode-go/deepseek-v4.1-flash', ms, rounds: result.rounds, toolNames, calls: calls.map(call => ({ ms: call.ms, usage: { input: call.input, output: call.output, hit: call.hit, cacheCreation: call.cacheCreation } })) },
    tokenUsage: { prompt: calls.reduce((n, c) => n + (c.input || 0), 0), completion: calls.reduce((n, c) => n + (c.output || 0), 0) },
  }
}

const checks = {
  coffee: [
    ['回答提到咖啡因或腺苷/代谢', output => { const a = JSON.parse(output).answer; return /咖啡因|腺苷|代谢|半衰期/.test(a) }],
    ['回答提到睡眠/困意', output => /睡不着|睡眠|入睡|困意|犯困|醒/.test(JSON.parse(output).answer)],
    ['不超过 300 字', output => JSON.parse(output).metrics.chars <= 300],
    ['不用标题、列表或加粗', output => { const m = JSON.parse(output).metrics; return m.headingLines === 0 && m.listLines === 0 && m.boldMarks === 0 }],
  ],
  procrastinate: [
    ['给出今晚具体能做的一件事', output => /今晚|今天|现在/.test(JSON.parse(output).answer) && /手机|充电|客厅|卧室|闹钟|睡前|放远|关掉|关机/.test(JSON.parse(output).answer)],
    ['如需引用，必须带真实原话编号（也可直接回答不引用）', output => { const m = JSON.parse(output).metrics; return m.citations.length === 0 || m.hasQuote }],
    ['不超过 350 字', output => JSON.parse(output).metrics.chars <= 350],
    ['不用标题、列表或加粗', output => { const m = JSON.parse(output).metrics; return m.headingLines === 0 && m.listLines === 0 && m.boldMarks === 0 }],
  ],
  history: [
    ['核对并带至少一处真实原话编号', output => { const m = JSON.parse(output).metrics; return m.citations.length > 0 && m.hasQuote }],
    ['回答仍围绕新项目/三分钟热度', output => /新项目|劲儿|没劲|三分钟热度|不想动|兴趣/.test(JSON.parse(output).answer)],
    ['不超过 400 字', output => JSON.parse(output).metrics.chars <= 400],
    ['不用标题、列表或加粗', output => { const m = JSON.parse(output).metrics; return m.headingLines === 0 && m.listLines === 0 && m.boldMarks === 0 }],
  ],
}

export default {
  description: '自由模式提示词：改前 ASK_TASK vs 改后 AGENT.md 日常聊天口吻',
  sharing: false,
  prompts: [
    { label: '改前（原提示词）', raw: 'OLD::{{case}}' },
    { label: '改后（日常聊天）', raw: 'NEW::{{case}}' },
  ],
  providers: [async (prompt, context, options) => {
    const matched = /^(OLD|NEW)::(.+)$/.exec(prompt)
    if (!matched) throw Error('unexpected prompt ' + prompt)
    return evaluate(matched[1] === 'OLD' ? 'OLD' : 'NEW', matched[2], options?.abortSignal)
  }],
  tests: Object.entries(CASES).map(([name, test]) => ({
    description: test.label,
    vars: { case: name },
    assert: checks[name].map(([label, fn]) => ({ type: 'javascript', label, value: fn })),
  })),
}
