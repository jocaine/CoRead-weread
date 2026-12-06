/** 开发用成对重放：只改变 R4 是否收到旧思考记录，不写用户数据或训练反馈。
 * node agent/scripts/compare-thinking-history.mjs --input <私有快照.json> --out <私有目录>
 * 快照：{ question, draft, reports, system?, before?, after?, scope? }。
 * before/after 为真实 R4 已保存的共同上下文；缺少时必须明确标注精简重放。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomInt } from 'node:crypto'
import { buildAggregateMessage } from '../lib/l3-tasks.js'
import { resolveApiConfig } from '../lib/api-config.js'

function argument(name) {
  const at = process.argv.indexOf(name)
  if (at < 0 || !process.argv[at + 1]) throw Error('Missing ' + name)
  return path.resolve(process.argv[at + 1])
}
const input = JSON.parse(fs.readFileSync(argument('--input'), 'utf8'))
const root = argument('--out')
if (!input.question || !input.draft || !input.reports?.some(r => !r.refused && r.body) || !input.scope) {
  throw Error('Need question, draft, usable reports, and explicit replay scope')
}
fs.mkdirSync(root, { recursive: true })
const cfg = resolveApiConfig()
if (!cfg.apiKey) throw Error('LLM API is not configured')
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const write = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value, null, 2))
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'))
const sourceHash = hash(fs.readFileSync(new URL('../lib/l3-tasks.js', import.meta.url), 'utf8'))
const runHash = hash({ input, sourceHash, model: cfg.model, endpoint: cfg.apiBase })
const manifestFile = path.join(root, 'manifest.json')
let manifest
if (fs.existsSync(manifestFile)) {
  manifest = read('manifest.json')
  if (manifest.runHash !== runHash) throw Error('Inputs changed; use a new output directory')
} else {
  manifest = { runHash, sourceHash, model: cfg.model, scope: input.scope, at: new Date().toISOString(),
    order: randomInt(2) ? ['without', 'with'] : ['with', 'without'],
    comparison: 'same question/draft/context/settings; only reports and their purposes differ',
    limitation: 'one output per condition; generation variation is not controlled; not a general quality conclusion' }
  write('manifest.json', manifest)
  write('input.json', input)
}
const usable = input.reports.filter(r => !r.refused && r.body)
for (const condition of manifest.order) {
  const request = { model: cfg.model, messages: [
    ...(input.system ? [{ role: 'system', content: input.system }] : []),
    ...(input.before || []),
    { role: 'user', content: buildAggregateMessage({ draft: { raw: input.draft }, reports: condition === 'with' ? usable : [], search: input.search || '' }) },
    ...(input.after || []),
    { role: 'user', content: input.question }
  ], temperature: 0, max_tokens: 6144, thinking: { type: 'enabled' } }
  const requestName = condition + '-request.json', responseName = condition + '-response.json'
  const responseFile = path.join(root, responseName)
  if (fs.existsSync(responseFile)) {
    if (hash(read(requestName)) !== hash(request)) throw Error('Saved request differs')
  } else {
    write(requestName, request)
    const response = await fetch(cfg.apiBase + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify(request), signal: AbortSignal.timeout(60000)
    })
    const raw = await response.text()
    fs.writeFileSync(responseFile, raw.replaceAll(cfg.apiKey, '[REDACTED]'))
    if (!response.ok) throw Error('HTTP ' + response.status + '; response saved; no automatic retry')
  }
  const choice = read(responseName).choices?.[0]
  if (choice?.finish_reason !== 'stop' || !choice.message?.content?.trim()) throw Error('Invalid or incomplete ' + responseName)
  fs.writeFileSync(path.join(root, condition + '.md'), choice.message.content)
  console.log(condition + ': saved complete answer')
}
const blindFile = path.join(root, 'blind-key.json')
const key = fs.existsSync(blindFile) ? read('blind-key.json') : (randomInt(2) ? { A: 'with', B: 'without' } : { A: 'without', B: 'with' })
write('blind-key.json', key)
const blind = ['# 回答比较', '', '只比较哪一份更能帮助你理解当前问题。两份一样、都不好、各有优缺点都可以。', '',
  '这是同一问题的开发重放；不是完整生产轮复现，也不是对正确性的保证。', '', '## 原问题', '', input.question, '',
  ...Object.entries(key).flatMap(([label, condition]) => ['## 回答 ' + label, '', fs.readFileSync(path.join(root, condition + '.md'), 'utf8'), '']),
  '## 你的判断', '', '哪份更容易理解：A / B / 一样 / 都不好 / 各有优缺点', '',
  '具体是哪句话或例子让你更明白？也可以指出哪里更绕、牵强或说得太满。', '']
fs.writeFileSync(path.join(root, 'blind-review.md'), blind.join('\n'))
if (!fs.existsSync(path.join(root, 'review.json'))) write('review.json', {
  status: 'awaiting-human-review', preference: null, helpfulPassages: [], confusingPassages: [],
  materialContributions: [], accuracyConcerns: [], scopeConcerns: [],
  rule: 'do not infer user understanding from material mention, model self-rating, or answer length'
})
console.log('Blind review: ' + path.join(root, 'blind-review.md'))
