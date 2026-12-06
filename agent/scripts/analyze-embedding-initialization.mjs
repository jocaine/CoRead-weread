/** 起点×训练方法：预先记录分析规则，再对相同问题做配对交互统计。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
const root = path.resolve('test/scratch/embedding-initialization-study')
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
const sha = b => createHash('sha256').update(b).digest('hex')
const plan = {
  trainingManifestHash: sha(fs.readFileSync(path.join(root, 'training-manifest.json'))),
  analysisCodeHash: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  primary: 'difference in new-minus-old top8 direct relevance gains: generic-start gain minus intermediate-start gain',
  frozenPriority: ['mid-old', 'generic-old', 'mid-new', 'generic-new'],
  frozenRule: 'For each question and node id, freeze one label from the first model in priority containing that id; apply it consistently to all four model selections. Sensitivity check, not human ground truth.',
  bootstrap: { draws: 10000, seed: 541, cluster: 'source node', interval: 'exploratory unadjusted paired percentile 95%' },
  scope: 'single fixed training seed; historical reused holdout and LLM weak labels; no checkpoint or recipe selection',
}
const phase = process.argv[process.argv.indexOf('--phase') + 1]
const planFile = path.join(root, 'analysis-plan.json')
if (phase === 'plan') {
  if (fs.existsSync(planFile) && JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('分析计划改变')
  if (!fs.existsSync(planFile)) fs.writeFileSync(planFile, JSON.stringify({ frozenAt: new Date().toISOString(), plan }, null, 2))
  console.log('Initialization interaction analysis plan frozen')
} else if (phase === 'report') {
  if (JSON.stringify(read('analysis-plan.json').plan) !== JSON.stringify(plan)) throw Error('分析规则或训练清单已变')
  const names = plan.frozenPriority
  const results = Object.fromEntries(names.map(name => [name, read(name + '-judgments.json')]))
  const questions = read('heldout-questions.json')
  for (const name of names) if (results[name].length !== questions.length || results[name].some(r => r.status !== 'valid' || r.decisions.length !== 8)) throw Error('四组均须完整有效：' + name)
  const paired = questions.map(q => {
    const rows = Object.fromEntries(names.map(name => [name, results[name].find(r => r.source === q.source)]))
    if (Object.values(rows).some(r => !r || r.nodeId !== q.nodeId)) throw Error('配对问题缺失')
    const frozen = new Map()
    for (const name of names) for (const d of rows[name].decisions) if (!frozen.has(d.id)) frozen.set(d.id, d.related)
    const native = Object.fromEntries(names.map(name => [name, rows[name].decisions.filter(d => d.related).length / 8]))
    const shared = Object.fromEntries(names.map(name => [name, rows[name].decisions.filter(d => frozen.get(d.id)).length / 8]))
    const contrast = values => ({ genericGain: values['generic-new'] - values['generic-old'], midGain: values['mid-new'] - values['mid-old'],
      interaction: values['generic-new'] - values['generic-old'] - values['mid-new'] + values['mid-old'] })
    return { source: q.source, nodeId: q.nodeId, native, frozen: shared, nativeContrast: contrast(native), frozenContrast: contrast(shared) }
  })
  function ci(rows, value) {
    const clusters = [...new Set(rows.map(r => r.nodeId))], samples = []
    const grouped = clusters.map(id => rows.filter(r => r.nodeId === id))
    let state = plan.bootstrap.seed
    const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
    for (let b = 0; b < plan.bootstrap.draws; b++) {
      let sum = 0, count = 0
      for (const _ of clusters) for (const row of grouped[Math.floor(random() * grouped.length)]) { sum += value(row); count++ }
      samples.push(sum / count)
    }
    samples.sort((a, b) => a - b)
    return { mean: rows.reduce((s, r) => s + value(r), 0) / rows.length, interval95: [samples[250], samples[9749]], nodes: clusters.length, questions: rows.length }
  }
  const effects = {}
  for (const labels of ['native', 'frozen']) effects[labels] = Object.fromEntries(['genericGain', 'midGain', 'interaction'].map(key => [key, ci(paired, row => row[labels + 'Contrast'][key])]))
  const summaries = Object.fromEntries(names.map(name => [name, { related: paired.reduce((s, r) => s + Math.round(r.native[name] * 8), 0), candidates: paired.length * 8,
    rate: paired.reduce((s, r) => s + r.native[name], 0) / paired.length, globallyFrozenRate: paired.reduce((s, r) => s + r.frozen[name], 0) / paired.length,
    questionsWithRelated: results[name].filter(r => r.decisions.some(d => d.related)).length }]))
  const ranked = Object.fromEntries(names.map(name => [name, read(name + '.json').ranking]))
  const rankPairs = ranked['mid-old'].perQuestion.map(q => {
    const values = Object.fromEntries(names.map(name => [name, ranked[name].perQuestion.find(r => r.source === q.source)?.accuracy]))
    if (Object.values(values).some(v => !Number.isFinite(v))) throw Error('排序问题不匹配')
    return { nodeId: q.nodeId, interaction: values['generic-new'] - values['generic-old'] - values['mid-new'] + values['mid-old'] }
  })
  const report = { at: new Date().toISOString(), plan: read('analysis-plan.json'), summaries, effects,
    fixedPool: { means: Object.fromEntries(names.map(name => [name, ranked[name].mean])), interaction: ci(rankPairs, row => row.interaction) }, paired,
    interpretationRule: 'An interval including zero is insufficient evidence of an initialization-by-method interaction, not proof of no effect. A nonzero interaction does not identify which recipe parameter causes it.' }
  fs.writeFileSync(path.join(root, 'initialization-comparison.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ summaries, effects, fixedPool: report.fixedPool }, null, 2))
} else throw Error('--phase plan|report')
