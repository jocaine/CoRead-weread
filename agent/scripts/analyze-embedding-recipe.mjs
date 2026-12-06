/** 固定配方对照的主效应和交互，不用事后挑选的单组高分代替因果对照。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
const root = path.resolve('test/scratch/embedding-recipe-ablation')
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
const sha = b => createHash('sha256').update(b).digest('hex')
const study = read('study-plan.json').manifest
const names = ['legacy-reference', ...study.arms.map(a => a.name)]
const priority = ['legacy-reference', 'hrr', ...study.arms.map(a => a.name).filter(n => n !== 'hrr').sort()]
const plan = {
  studyPlanHash: sha(fs.readFileSync(path.join(root, 'study-plan.json'))), codeHash: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  primary: 'fourteen predeclared controlled contrasts on native top8 direct relevance, not the maximum single-arm score',
  labelPriority: priority, sensitivity: 'one label per question/node from first arm containing it; not independent human ground truth',
  bootstrapDraws: study.protocol.bootstrapDraws, bootstrapSeed: study.protocol.bootstrapSeed,
  correction: 'Bonferroni percentile intervals at family alpha 0.05 across fourteen native contrasts; ordinary 95% descriptive intervals also reported',
  scope: study.protocol.limitations,
}
const phase = process.argv[process.argv.indexOf('--phase') + 1], file = path.join(root, 'analysis-plan.json')
if (phase === 'plan') {
  if (fs.existsSync(file) && JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('分析规则改变')
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ frozenAt: new Date().toISOString(), plan }, null, 2))
  console.log('Recipe analysis plan frozen before treatment outcomes')
} else if (phase === 'report') {
  if (JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('分析计划/代码改变')
  const questions = JSON.parse(fs.readFileSync('test/scratch/full-baseline-comparison/heldout-questions.json'))
  const results = Object.fromEntries(names.map(n => [n, read(n + '-judgments.json')]))
  for (const name of names) if (results[name].length !== questions.length || results[name].some(r => r.status !== 'valid' || r.decisions.length !== 8)) throw Error('组别判断未完成：' + name)
  const contrasts = study.contrasts
  const dot = (weights, values) => Object.entries(weights).reduce((s, [key, weight]) => s + weight * values[key], 0)
  const rows = questions.map(q => {
    const answers = Object.fromEntries(names.map(n => [n, results[n].find(r => r.source === q.source)]))
    if (Object.values(answers).some(r => !r || r.nodeId !== q.nodeId)) throw Error('配对源问题不一致')
    const frozen = new Map()
    for (const name of priority) for (const d of answers[name].decisions) if (!frozen.has(d.id)) frozen.set(d.id, d.related)
    const native = Object.fromEntries(names.map(n => [n, answers[n].decisions.filter(d => d.related).length / 8]))
    const shared = Object.fromEntries(names.map(n => [n, answers[n].decisions.filter(d => frozen.get(d.id)).length / 8]))
    return { source: q.source, nodeId: q.nodeId, native, frozen: shared,
      nativeContrasts: contrasts.map(c => dot(c.weights, native)), frozenContrasts: contrasts.map(c => dot(c.weights, shared)) }
  })
  const nodeIds = [...new Set(rows.map(r => r.nodeId))]
  const groups = nodeIds.map(id => {
    const subset = rows.filter(r => r.nodeId === id)
    return { count: subset.length, native: contrasts.map((_, i) => subset.reduce((s, r) => s + r.nativeContrasts[i], 0)), frozen: contrasts.map((_, i) => subset.reduce((s, r) => s + r.frozenContrasts[i], 0)) }
  })
  const samples = { native: contrasts.map(() => []), frozen: contrasts.map(() => []) }
  let rng = plan.bootstrapSeed
  const random = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng / 4294967296 }
  for (let b = 0; b < plan.bootstrapDraws; b++) {
    let count = 0
    const total = { native: contrasts.map(() => 0), frozen: contrasts.map(() => 0) }
    for (const _ of groups) {
      const group = groups[Math.floor(random() * groups.length)]
      count += group.count
      for (const type of ['native', 'frozen']) for (let i = 0; i < contrasts.length; i++) total[type][i] += group[type][i]
    }
    for (const type of ['native', 'frozen']) for (let i = 0; i < contrasts.length; i++) samples[type][i].push(total[type][i] / count)
  }
  const alpha = .05 / contrasts.length
  const effects = contrasts.map((contrast, i) => {
    const summaries = {}
    for (const type of ['native', 'frozen']) {
      const values = samples[type][i].sort((a, b) => a - b)
      const interval = [values[Math.floor(values.length * alpha / 2)], values[Math.floor(values.length * (1-alpha/2))]]
      summaries[type] = { mean: rows.reduce((s, r) => s + r[type + 'Contrasts'][i], 0) / rows.length,
        interval95: [values[Math.floor(values.length * .025)], values[Math.floor(values.length * .975)]], adjustedInterval: interval,
        adjustedExcludesZero: interval[0] > 0 || interval[1] < 0 }
    }
    return { ...contrast, ...summaries }
  })
  const armSummaries = Object.fromEntries(names.map(name => {
    const model = read(name + '.json')
    const n = rows.reduce((s, r) => s + Math.round(r.native[name]*8), 0)
    return [name, { related: n, candidates: rows.length*8, rate: n/(rows.length*8), globallyFrozenRate: rows.reduce((s, r) => s+r.frozen[name], 0)/rows.length,
      questionsWithRelated: results[name].filter(r => r.decisions.some(d => d.related)).length, fixedPoolRanking: model.ranking.mean }]
  }))
  const training = Object.fromEntries(study.arms.map(arm => {
    const result = read(arm.name === 'hrr' ? 'parity-control/result.json' : arm.name + '/result.json')
    const model = read(arm.name + '.json')
    if (model.artifacts['onnx/model_quantized.onnx'].sha256 !== result.onnxSHA256) throw Error('推理权重与训练产物不一致：' + arm.name)
    const rates = result.segments.flatMap(r => r.usedLearningRates)
    return [arm.name, { updates: result.updates, learningRateSum: rates.reduce((s, x) => s+x, 0), clippedUpdates: result.segments.reduce((s, r) => s+r.clippedUpdates, 0),
      seconds: result.seconds, peakMemoryBytes: result.peakMemoryBytes, floatSHA256: result.floatSHA256, onnxSHA256: result.onnxSHA256 }]
  }))
  const report = { at: new Date().toISOString(), plan: read('analysis-plan.json'), questions: rows.length, nodes: nodeIds.length, arms: armSummaries, effects, training,
    cautions: ['single seed, historical reused holdout and LLM weak labels', 'single-factor effects apply only at their specified other settings', 'no observed effect is not proof of no effect', 'batch change includes a change in update count', 'constant schedule at the same peak doubles LR sum versus triangular schedule; it does not isolate warmup alone', 'optimizer carry in production would require separately persisting Adam state'], paired: rows }
  fs.writeFileSync(path.join(root, 'recipe-ablation-results.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ arms: armSummaries, effects }, null, 2))
} else throw Error('--phase plan|report')
