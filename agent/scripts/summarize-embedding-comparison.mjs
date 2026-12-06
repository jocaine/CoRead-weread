/** 将开发对照写成可审计摘要；缺少完整 LLM 判断时不生成相关率。 */
import fs from 'node:fs'
import path from 'node:path'
const i = process.argv.indexOf('--out')
const root = path.resolve(i < 0 ? 'test/scratch/model-size-comparison' : process.argv[i + 1])
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'))
const models = read('offline-summary.json')
const manifest = read('manifest.json')
const expectedQuestions = manifest.protocol.questions
const referenceNames = manifest.protocol.configurationHash ? models.map(m => m.name) : ['small-original', 'small-trained-42', 'small-trained-2026']
function interval(pairs, field) {
  const ids = [...new Set(pairs.map(p => p.nodeId))], samples = []
  let state = 541
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
  for (let sample = 0; sample < 10000; sample++) {
    let sum = 0, count = 0
    for (const _ of ids) {
      const id = ids[Math.floor(random() * ids.length)]
      for (const p of pairs.filter(p => p.nodeId === id)) { sum += p[field]; count++ }
    }
    samples.push(sum / count)
  }
  samples.sort((a, b) => a - b)
  return [samples[250], samples[9749]]
}
const rankingComparisons = [], relevanceComparisons = []
for (const after of models) for (const before of models.filter(m => referenceNames.includes(m.name) && m.name !== after.name)) {
  const a = read(after.name + '.json').ranking.perQuestion, b = read(before.name + '.json').ranking.perQuestion
  const pairs = a.map(row => ({ source: row.source, nodeId: row.nodeId, gain: row.accuracy - b.find(p => p.source === row.source).accuracy }))
  rankingComparisons.push({ after: after.name, before: before.name, questions: pairs.length, nodes: new Set(pairs.map(p => p.nodeId)).size,
    meanGain: pairs.reduce((s, p) => s + p.gain, 0) / pairs.length, gain95: interval(pairs, 'gain') })
  const af = path.join(root, after.name + '-judgments.json'), bf = path.join(root, before.name + '-judgments.json')
  if (!fs.existsSync(af) || !fs.existsSync(bf)) continue
  const aj = read(after.name + '-judgments.json'), bj = read(before.name + '-judgments.json')
  if (aj.some(j => j.status !== 'valid') || bj.some(j => j.status !== 'valid') || aj.length !== expectedQuestions || bj.length !== expectedQuestions) continue
  const changes = aj.map(row => {
    const old = bj.find(p => p.source === row.source), count = list => list.filter(d => d.related).length
    const common = row.decisions.filter(d => old.decisions.some(o => o.id === d.id))
    const frozenCount = row.decisions.filter(d => { const o = old.decisions.find(o => o.id === d.id); return o ? o.related : d.related }).length
    return { source: row.source, nodeId: row.nodeId, gain: (count(row.decisions) - count(old.decisions)) / 8,
      frozenGain: (frozenCount - count(old.decisions)) / 8, common: common.length,
      changedLabels: common.filter(d => d.related !== old.decisions.find(o => o.id === d.id).related).length }
  })
  relevanceComparisons.push({ after: after.name, before: before.name, meanGain: changes.reduce((s, p) => s + p.gain, 0) / changes.length,
    gain95: interval(changes, 'gain'), frozenGain: changes.reduce((s, p) => s + p.frozenGain, 0) / changes.length,
    frozenGain95: interval(changes, 'frozenGain'), common: changes.reduce((s, p) => s + p.common, 0), changedLabels: changes.reduce((s, p) => s + p.changedLabels, 0) })
}
const summary = { at: new Date().toISOString(), models: models.map(m => ({ name: m.name, modelMB: m.modelBytes / 1e6, ranking: m.ranking,
  latencyMedianMs: m.performance.medianMs, latencyP95Ms: m.performance.p95Ms, peakRSSMB: m.performance.retrievalPeakRSSBytes / 1e6,
  loadSeconds: m.performance.loadMs / 1000, indexSeconds: m.performance.indexMs / 1000 })),
  judgment: fs.existsSync(path.join(root, 'judgment-summary.json')) ? read('judgment-summary.json') : { status: 'not-run' },
  rankingComparisons, relevanceComparisons, intervalScope: 'exploratory unadjusted 95% node-cluster paired bootstrap, 10000 draws; not independent external testing or a model-selection guarantee' }
fs.writeFileSync(path.join(root, 'comparison-summary.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify(summary.models, null, 2))
