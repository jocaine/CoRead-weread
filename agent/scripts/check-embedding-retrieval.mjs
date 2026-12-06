/** 开发最终检查：全库取前八 → 单次批量相关性判断。用户端不执行模型比较。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { resolveApiConfig } from '../lib/api-config.js'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import { createGraphVectorSearch, graphSearchTexts } from '../lib/graph-vector-search.js'
import { relevanceRequest, parseRelevance } from '../lib/embedding-feedback.js'
import { trainingQueryOf } from '../lib/embedding-training-recipe.js'

const args = process.argv.slice(2)
const get = flag => { const i = args.indexOf(flag); if (i < 0 || !args[i + 1]) throw Error('缺少 ' + flag); return args[i + 1] }
const root = path.resolve(get('--study'))
const graphFile = path.resolve(get('--graph'))
const questionsFile = path.resolve(get('--questions'))
const study = JSON.parse(fs.readFileSync(path.join(root, 'report.json')))
if (!study.selectionFrozenAt || study.checks.length !== 6 || !study.exportControl) throw Error('必须先完成选参、连续三轮检查和零更新导出对照')
const graphData = JSON.parse(fs.readFileSync(graphFile))
const nodes = graphData.nodes || graphData.graph.nodes
const questions = JSON.parse(fs.readFileSync(questionsFile))
const dir = path.join(root, 'full-retrieval')
fs.mkdirSync(path.join(dir, 'cache'), { recursive: true })
const cfg = resolveApiConfig()
if (!cfg.apiBase || !cfg.apiKey) throw Error('缺少 LLM 评估配置')
const clean = value => cfg.apiKey ? value.replaceAll(cfg.apiKey, '[REDACTED]') : value
const audit = event => fs.appendFileSync(path.join(dir, 'diagnostics.jsonl'), clean(JSON.stringify({ at: new Date().toISOString(), ...event })) + '\n')
const sha = value => createHash('sha256').update(value).digest('hex')
const manifest = { selectionFrozenAt: study.selectionFrozenAt, graphHash: sha(fs.readFileSync(graphFile)),
  questionsHash: sha(fs.readFileSync(questionsFile)), model: cfg.model,
  judgmentCodeHash: sha(fs.readFileSync(new URL('../lib/embedding-feedback.js', import.meta.url))),
  retrievalCodeHash: sha(fs.readFileSync(new URL('../lib/graph-vector-search.js', import.meta.url))),
  ...(study.modelOverrides ? { modelOverrides: study.modelOverrides, additionalModels: study.additionalModels,
    pairedReferences: study.pairedReferences, investigatedMargin: study.bestAlternative, selectedMargin: study.selectedMargin } : {}),
  protocol: 'all-library top8 excluding the question source node; no threshold; graph order; one relevance judgment per distinct actual batch; no repeated voting',
  questions: questions.length }
const manifestFile = path.join(dir, 'manifest.json')
if (fs.existsSync(manifestFile) && fs.readFileSync(manifestFile, 'utf8') !== JSON.stringify(manifest)) throw Error('最终检查输入已变化，拒绝混用历史结果')
fs.writeFileSync(manifestFile, JSON.stringify(manifest))
if (study.judgmentCache) {
  const previous = JSON.parse(fs.readFileSync(path.join(path.dirname(study.judgmentCache), 'manifest.json')))
  if (previous.model !== cfg.model || previous.judgmentCodeHash !== manifest.judgmentCodeHash) throw Error('历史判断模型或提示实现不同，不能复用')
}
let newCalls = 0, reused = 0
async function judge(row, points) {
  if (!points.length) return []
  const request = relevanceRequest(row.question, points, trainingQueryOf(row))
  const hash = sha(request.system + '\n' + request.prompt)
  const cacheFile = path.join(dir, 'cache', hash + '.json')
  if (!fs.existsSync(cacheFile) && study.judgmentCache && fs.existsSync(path.join(study.judgmentCache, hash + '.json'))) {
    fs.copyFileSync(path.join(study.judgmentCache, hash + '.json'), cacheFile)
    audit({ stage: 'reuse-prior-study', source: row.source, hash })
  }
  if (fs.existsSync(cacheFile)) {
    reused++
    return parseRelevance(fs.readFileSync(cacheFile, 'utf8'), points)
  }
  audit({ stage: 'request', source: row.source, hash, ...request })
  newCalls++
  const response = await fetch(cfg.apiBase + '/chat/completions', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: 'system', content: request.system }, { role: 'user', content: request.prompt }],
      temperature: 0, max_tokens: 1800, thinking: { type: 'disabled' }, response_format: { type: 'json_object' }, tool_choice: 'none' }),
    signal: AbortSignal.timeout(60_000) })
  const raw = await response.text()
  audit({ stage: 'response', source: row.source, hash, status: response.status, raw })
  if (!response.ok) throw Object.assign(Error('LLM HTTP ' + response.status), { status: response.status })
  const result = JSON.parse(raw), choice = result.choices?.[0]
  if (choice?.finish_reason !== 'stop') throw Error('判断未完整结束：' + choice?.finish_reason)
  const text = choice.message?.content
  const decisions = parseRelevance(text, points)
  fs.writeFileSync(cacheFile, text)
  return decisions
}
const models = [['baseline', null], ['untrained-export', path.join(root, 'untrained-export-control')],
  ...[42, 2026].map(seed => ['trained-' + seed, path.join(root, `check-${seed}-round-3`)])]
  .map(([name, dir]) => [name, study.modelOverrides?.[name] || dir])
models.push(...Object.entries(study.additionalModels || {}))
const results = {}
for (const [name, trainingDir] of models) {
  const outputFile = path.join(dir, name + '.json')
  if (fs.existsSync(outputFile)) { results[name] = JSON.parse(fs.readFileSync(outputFile)); continue }
  const embedding = createLocalGraphEmbedding({ trainingDir: trainingDir || path.join(dir, 'untrained') })
  if (trainingDir && !embedding.trainedThrough) throw Error('训练检查点不可用：' + name)
  const index = createGraphVectorSearch({ localEmbedding: embedding })
  await index.ready(nodes)
  const rows = []
  for (let offset = 0; offset < questions.length; offset += 2) {
    const part = await Promise.all(questions.slice(offset, offset + 2).map(async row => {
      let points = []
      try {
        const prepared = await index.ready(nodes.map(n => n.id === row.nodeId ? { ...n, descriptions: [] } : n))
        const matches = await index.search(trainingQueryOf(row), prepared)
        points = matches.map(match => {
          const node = nodes.find(n => n.id === match.id)
          return { ...match, point: node.point, aliases: node.aliases || [], descriptions: graphSearchTexts(node) }
        })
        return { source: row.source, nodeId: row.nodeId, valid: true, decisions: await judge(row, points) }
      } catch (error) {
        audit({ stage: 'judgment-error', source: row.source, points, code: error.code, error: error.message, details: error.details })
        if ([401, 402, 403].includes(error.status)) throw error
        return { source: row.source, nodeId: row.nodeId, valid: false, code: error.code, error: error.message }
      }
    }))
    rows.push(...part)
    fs.writeFileSync(outputFile + '.progress', JSON.stringify(rows))
    console.log(JSON.stringify({ stage: 'full-retrieval', model: name, done: rows.length, total: questions.length, newCalls, reused }))
  }
  results[name] = rows
  fs.writeFileSync(outputFile, JSON.stringify(rows))
}
const summaries = {}
for (const [name, rows] of Object.entries(results)) {
  const valid = rows.filter(r => r.valid), related = valid.reduce((n, r) => n + r.decisions.filter(d => d.related).length, 0)
  const candidates = valid.reduce((n, r) => n + r.decisions.length, 0)
  summaries[name] = { validQuestions: valid.length, failures: rows.length - valid.length, candidates, related,
    directRelevanceRate: candidates ? related / candidates : null,
    questionsWithRelated: valid.filter(r => r.decisions.some(d => d.related)).length }
}
const comparisons = {}
const comparisonTargets = [...Object.keys(results).filter(name => name !== 'baseline').map(name => [name, 'baseline']),
  ...Object.entries(study.pairedReferences || {})]
for (const [name, reference] of comparisonTargets) {
  const pairs = results[name].flatMap(after => {
    const before = results[reference].find(b => b.source === after.source)
    if (!before?.valid || !after.valid) return []
    const common = after.decisions.filter(d => before.decisions.some(b => b.id === d.id))
    return [{ source: after.source, nodeId: after.nodeId,
      beforeRelated: before.decisions.filter(d => d.related).length,
      afterRelated: after.decisions.filter(d => d.related).length,
      frozenSharedAfterRelated: after.decisions.filter(d => {
        const previous = before.decisions.find(b => b.id === d.id)
        return previous ? previous.related : d.related
      }).length,
      difference: after.decisions.filter(d => d.related).length - before.decisions.filter(d => d.related).length,
      common: common.length, changedLabels: common.filter(d => before.decisions.find(b => b.id === d.id).related !== d.related).length }]
  })
  comparisons[reference === 'baseline' ? name : name + '-vs-' + reference] = { reference, pairedQuestions: pairs.length,
    meanRelatedCountDifference: pairs.reduce((s, p) => s + p.difference, 0) / pairs.length,
    sharedCandidates: pairs.reduce((s, p) => s + p.common, 0),
    sharedLabelChanges: pairs.reduce((s, p) => s + p.changedLabels, 0), pairs }
}
const pairedSummary = {}
for (const [name, comparison] of Object.entries(comparisons)) {
  const pairs = comparison.pairs, ids = [...new Set(pairs.map(p => p.nodeId))]
  if (!pairs.length) { pairedSummary[name] = { questions: 0, error: 'no valid paired questions' }; continue }
  let state = 541
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
  function interval(key) {
    const samples = []
    for (let i = 0; i < 10000; i++) {
      let sum = 0, count = 0
      for (const _ of ids) {
        const id = ids[Math.floor(random() * ids.length)]
        for (const row of pairs.filter(p => p.nodeId === id)) { sum += row[key] - row.beforeRelated; count++ }
      }
      samples.push(sum / count / 8)
    }
    samples.sort((a, b) => a - b)
    return [samples[250], samples[9749]]
  }
  pairedSummary[name] = { questions: pairs.length, nodes: ids.length,
    baseline: pairs.reduce((s, p) => s + p.beforeRelated, 0) / (pairs.length * 8),
    after: pairs.reduce((s, p) => s + p.afterRelated, 0) / (pairs.length * 8),
    frozenSharedAfter: pairs.reduce((s, p) => s + p.frozenSharedAfterRelated, 0) / (pairs.length * 8),
    gain95: interval('afterRelated'), frozenGain95: interval('frozenSharedAfterRelated'),
    sharedCandidates: comparison.sharedCandidates, changedSharedLabels: comparison.sharedLabelChanges }
}
fs.writeFileSync(path.join(dir, 'paired-summary.json'), JSON.stringify(pairedSummary, null, 2))
const auditRows = fs.existsSync(path.join(dir, 'diagnostics.jsonl'))
  ? fs.readFileSync(path.join(dir, 'diagnostics.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const totalNetworkRequests = auditRows.filter(row => row.stage === 'request').length
const uniqueSuccessfulJudgments = fs.readdirSync(path.join(dir, 'cache')).filter(n => n.endsWith('.json')).length
const validBatchResults = Object.values(results).reduce((s, rows) => s + rows.filter(r => r.valid).length, 0)
const summary = { ...manifest, newCalls: totalNetworkRequests, reused: validBatchResults - uniqueSuccessfulJudgments,
  reusedFromPriorStudy: auditRows.filter(row => row.stage === 'reuse-prior-study').length,
  invocation: { newCalls, reused }, summaries, comparisons,
  limitations: 'LLM weak labels and batch effects; direct relevance is not necessity or final adoption; this checks only this user corpus and three rounds, not general long-term guarantees.' }
fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify({ done: true, summaries, report: path.join(dir, 'report.json') }))
