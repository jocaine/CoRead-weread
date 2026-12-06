/** 在查看相关率前冻结两项比较；保留逐题、逐种子结果。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
const root = path.resolve('test/scratch/embedding-online-replay')
const read = f => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'))
const sha = x => createHash('sha256').update(x).digest('hex')
const study = read('plan.json'), questions = read('heldout-questions.json')
const phase = process.argv[process.argv.indexOf('--phase') + 1]
const priority = study.arms.flatMap(a => study.seeds.map(s => a.name + '-' + s))
const plan = {
  studyHash: sha(fs.readFileSync(path.join(root, 'plan.json'))), analyzerHash: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  priority, candidates: ['constant-low', 'legacy-online'], bootstrapDraws: 20000, bootstrapSeed: 541,
  primary: study.primary, sensitivity: study.sensitivity, decision: study.decision,
  limitations: study.scope, seedInference: 'two fixed seeds averaged before node bootstrap; intervals describe question/node uncertainty conditional on these seeds, not random-seed population uncertainty',
}
const planFile = path.join(root, 'analysis-plan.json')
if (phase === 'plan') {
  if (fs.existsSync(planFile) && JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('Analysis plan changed')
  if (!fs.existsSync(planFile)) fs.writeFileSync(planFile, JSON.stringify({ frozenAt: new Date().toISOString(), plan }, null, 2))
  console.log('Online replay analysis plan frozen')
} else if (phase === 'report') {
  if (JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('Analysis plan/code changed')
  const judgments = Object.fromEntries(priority.map(n => [n, read(n + '-judgments.json')]))
  const outputs = Object.fromEntries(priority.map(n => [n, read(n + '.json')]))
  for (const name of priority) {
    const js = judgments[name]
    if (js.length !== questions.length || new Set(js.map(j => j.source)).size !== questions.length || js.some(j => j.status !== 'valid' || j.decisions.length !== 8)) throw Error('Incomplete or invalid judgments: ' + name)
  }
  const rows = questions.map(q => {
    const answers = Object.fromEntries(priority.map(n => [n, judgments[n].find(j => j.source === q.source)]))
    const fixed = new Map()
    for (const n of priority) {
      const a = answers[n], retrieval = outputs[n].retrieval.find(r => r.source === q.source)
      if (!a || a.nodeId !== q.nodeId || !retrieval || retrieval.points.length !== 8 || a.decisions.some((d, i) => d.id !== retrieval.points[i].id || d.id === q.nodeId || typeof d.related !== 'boolean')) throw Error('Question/candidate mismatch: ' + n)
      for (const d of a.decisions) if (!fixed.has(d.id)) fixed.set(d.id, d.related)
    }
    const native = Object.fromEntries(priority.map(n => [n, answers[n].decisions.filter(d => d.related).length / 8]))
    const frozen = Object.fromEntries(priority.map(n => [n, answers[n].decisions.filter(d => fixed.get(d.id)).length / 8]))
    const gain = type => Object.fromEntries(plan.candidates.map(c => [c, study.seeds.reduce((s, seed) => s + type[c + '-' + seed] - type['current-' + seed], 0) / study.seeds.length]))
    return { source: q.source, nodeId: q.nodeId, native, frozen, nativeGain: gain(native), frozenGain: gain(frozen) }
  })
  const ids = [...new Set(rows.map(r => r.nodeId))]
  const groups = ids.map(id => rows.filter(r => r.nodeId === id))
  const values = Object.fromEntries(plan.candidates.map(c => [c, { native: [], frozen: [] }]))
  let rng = plan.bootstrapSeed
  const random = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng / 4294967296 }
  const totals = groups.map(g => ({ count: g.length, native: plan.candidates.map(c => g.reduce((s, r) => s + r.nativeGain[c], 0)), frozen: plan.candidates.map(c => g.reduce((s, r) => s + r.frozenGain[c], 0)) }))
  for (let b = 0; b < plan.bootstrapDraws; b++) {
    let count = 0
    const sums = { native: [0, 0], frozen: [0, 0] }
    for (const _ of ids) {
      const g = totals[Math.floor(random() * totals.length)]
      count += g.count
      for (const t of ['native', 'frozen']) for (let i = 0; i < plan.candidates.length; i++) sums[t][i] += g[t][i]
    }
    for (const t of ['native', 'frozen']) for (let i = 0; i < plan.candidates.length; i++) values[plan.candidates[i]][t].push(sums[t][i] / count)
  }
  const comparisons = plan.candidates.map(c => {
    const types = Object.fromEntries(['native', 'frozen'].map(t => {
      const samples = values[c][t].sort((a, b) => a - b)
      const mean = rows.reduce((s, r) => s + r[t + 'Gain'][c], 0) / rows.length
      const seedGains = Object.fromEntries(study.seeds.map(seed => [seed, rows.reduce((s, r) => s + r[t][c + '-' + seed] - r[t]['current-' + seed], 0) / rows.length]))
      return [t, { mean, seedGains, interval95: [samples[500], samples[19499]], adjustedInterval: [samples[250], samples[19749]] }]
    }))
    return { candidate: c, ...types, meetsReplacementRule: Object.values(types.native.seedGains).every(g => g > 0) && types.native.adjustedInterval[0] > 0 && types.frozen.adjustedInterval[0] > 0 }
  })
  const arms = Object.fromEntries(priority.map(n => {
    const train = read(n + '/training-report.json'), output = outputs[n]
    return [n, { related: rows.reduce((s, r) => s + Math.round(r.native[n] * 8), 0), candidates: rows.length * 8,
      rate: rows.reduce((s, r) => s + r.native[n], 0) / rows.length, frozenRate: rows.reduce((s, r) => s + r.frozen[n], 0) / rows.length,
      questionsWithRelated: rows.filter(r => r.native[n] > 0).length,
      updates: train.rounds.reduce((s, r) => s + r.worker.updates, 0), processSeconds: train.rounds.reduce((s, r) => s + r.worker.timings.process, 0),
      peakMemoryBytes: Math.max(...train.rounds.map(r => r.worker.peakMemoryBytes)), onnxBytes: output.artifacts['onnx/model_quantized.onnx'].bytes,
      floatHash: train.rounds.at(-1).floatHash, onnxHash: train.rounds.at(-1).onnxHash }]
  }))
  const result = { at: new Date().toISOString(), plan: read('analysis-plan.json'), questions: rows.length, nodes: ids.length, arms, comparisons, paired: rows }
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ questions: rows.length, nodes: ids.length, arms, comparisons }, null, 2))
} else throw Error('--phase plan|report')
