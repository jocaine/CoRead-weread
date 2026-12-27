// 自由聊天口吻回归：用户说完一件事，AI 会不会先把原话换个说法复述一遍再回答。
// 读当前 FREE_CHAT_TASK；用 OpenCode 的 deepseek-v4.1-flash，不读 CoRead 自己的 key。
// 仓库根运行：
// $env:PROMPTFOO_DISABLE_TELEMETRY='1'; $env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/pf-free-chat-parrot"
// node test/tools/promptfoo/node_modules/promptfoo/dist/src/entrypoint.js eval -c agent/test/free-chat-parrot-promptfooconfig.mjs --no-cache --no-share --no-write -j 2 --repeat 3 -o test/scratch/free-chat-parrot-promptfoo-result.json

import { FREE_CHAT_TASK } from '../lib/ask-reader.js'
import { investigateReader } from '../lib/reader-investigation.js'
import { createOpenCodeComplete } from './opencode-eval-model.mjs'

const CASES = {
  catdog: { question: '今天看到一只小猫和小狗在打架。小猫先伸爪子，小狗就一直叫，最后居然一起趴下晒太阳了。' },
  elevator: { question: '刚才在电梯里，有个小孩一直按关门键，他妈妈还在旁边笑，我差点迟到。' },
  durian: { question: '我觉得榴莲挺好吃的，闻着臭吃着香，尤其是冻过的。' },
  catdoor: { question: '早上跑步的时候，看到一只橘猫蹲在便利店门口，好像在等老板开门。' },
}

function norm(s) { return String(s || '').replace(/[\s，,。.!！?？~～…：:；;、“”"'「」]/g, '') }
function lcsLen(a, b) {
  if (!a || !b) return 0
  let prev = new Array(b.length + 1).fill(0), best = 0
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j] }
    }
    prev = cur
  }
  return best
}
function metrics(answer, question) {
  const text = String(answer || '')
  const q = norm(question)
  const prefix = norm(text.slice(0, 70))
  const lines = text.split(/\r?\n/).filter(s => s.trim())
  return {
    chars: [...text].length,
    lines: lines.length,
    boldMarks: (text.match(/\*\*/g) || []).length,
    lcsPrefix: lcsLen(prefix, q),
    lcsAll: lcsLen(norm(text), q),
    startsRestating: /^(?:哎呀|啊|嗯|哦|诶|唉|哎)?[，,。.!！?？\s]*(?:你说的|你刚才说的|你刚说的|你提到|你刚提到|看到|听到|关于|对于|这件事|这种情况|这确实|这真是|这听起来)/.test(text.trim()),
    first60: text.replace(/\n/g, ' / ').slice(0, 100),
  }
}

export default {
  description: '自由聊天：复述/转述对方刚说完的话再回答的毛病',
  sharing: false,
  prompts: [{ label: '当前 FREE_CHAT_TASK', raw: 'CUR::{{case}}' }],
  providers: [async (prompt, context, options) => {
    const matched = /^CUR::(.+)$/.exec(prompt)
    if (!matched) throw Error('unexpected prompt ' + prompt)
    const name = matched[1]
    const test = CASES[name]
    if (!test) throw Error('unknown case ' + name)
    const calls = []
    const complete = createOpenCodeComplete({ onUsage: info => calls.push(info) })
    const started = Date.now()
    const result = await investigateReader({
      task: FREE_CHAT_TASK, input: test.question,
      allowDirect: true, conversational: true, history: [], complete, signal: options?.abortSignal,
      overview: async () => [], search: async () => [], questionAt: () => '',
    })
    const m = metrics(result.answer, test.question)
    return {
      output: JSON.stringify({ case: name, answer: result.answer, metrics: m }),
      metadata: { case: name, ms: Date.now() - started, calls: calls.length },
    }
  }],
  tests: Object.entries(CASES).map(([name]) => ({
    description: name,
    vars: { case: name },
    assert: [
      { type: 'javascript', label: '开头不是把原话换词重讲一遍（前 70 字与用户原话最长相同子串 ≤ 6 字）', value: (o) => JSON.parse(o).metrics.lcsPrefix <= 6 },
      { type: 'javascript', label: '不用 Markdown 加粗', value: (o) => JSON.parse(o).metrics.boldMarks === 0 },
      { type: 'javascript', label: '不超过 150 字', value: (o) => JSON.parse(o).metrics.chars <= 150 },
    ],
  })),
}