/** margin 专项消融。只改 margin；原有模型复用须通过实现和数据哈希检查。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { runTrainingWorker } from '../lib/embedding-training.js'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import { trainingQueryOf } from '../lib/embedding-training-recipe.js'

const args = process.argv.slice(2)
const get = flag => { const i = args.indexOf(flag); if (i < 0 || !args[i + 1]) throw Error('缺少 ' + flag); return args[i + 1] }
const referenceRoot = path.resolve(get('--reference-study')), root = path.resolve(get('--out'))
const datasetFile = path.resolve(get('--dataset')), phase = get('--phase')
if (!['sweep', 'check'].includes(phase)) throw Error('phase 必须是 sweep 或 check')
const source = JSON.parse(fs.readFileSync(path.join(referenceRoot, 'report.json')))
if (source.recipe.loss !== 'contrastive') throw Error('本研究要求标准余弦距离 ContrastiveLoss')
const dataBytes = fs.readFileSync(datasetFile), dataset = JSON.parse(dataBytes)
const sha = value => createHash('sha256').update(value).digest('hex')
if (source.datasetHash !== sha(dataBytes)) throw Error('数据与原配方试验不一致')
for (const [file, hash] of Object.entries(source.implementationHashes)) {
  if (sha(fs.readFileSync(new URL('../lib/' + file, import.meta.url))) !== hash) throw Error('训练实现已改变：' + file)
}
fs.mkdirSync(root, { recursive: true })
const file = path.join(root, 'report.json')
const report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {
  referenceRoot, datasetHash: sha(dataBytes), implementationHashes: source.implementationHashes,
  recipe: { ...source.recipe, learningRate: source.chosenLearningRate, questionBatchSize: source.chosenBatch, epochs: source.chosenEpochs },
  protocol: { margins: [0, .25, .5, .75, 1, 1.5], seeds: source.protocol.seeds,
    zeroMargin: 'positive-only ablation, not eligible as default because unrelated feedback then never trains',
    selection: 'validation only; replacement must improve both seeds and have positive node-paired bootstrap lower bound after Bonferroni correction across four eligible alternatives',
    finalAcceptance: 'a proposed replacement must also improve native and frozen-shared-label full top8 results versus margin 0.5 in both repetitions; otherwise retain incumbent without choosing a different margin on the final checks',
    bootstrapSamples: 10000, familyAlpha: .05,
    scope: 'conditional on the current learning rate and recipe; old final checks are regression checks, not a new independent external test' },
  trials: [], checks: [],
}
if (report.datasetHash !== sha(dataBytes) || report.referenceRoot !== referenceRoot) throw Error('研究输入改变')
report.protocol.finalAcceptance ??= 'replacement must pass validation selection and improve native and frozen-shared-label full top8 results versus margin 0.5 in both repetitions; otherwise retain incumbent without selecting another margin on final checks'
const save = () => fs.writeFileSync(file, JSON.stringify(report, null, 2))
save()
function original(seed, round = 1) {
  const name = `check-${seed}-round-${round}`
  const dir = path.join(referenceRoot, name)
  return { name, dir, job: JSON.parse(fs.readFileSync(path.join(dir, 'versions/model/job.json'))) }
}
async function train(name, template, margin, parent = template.job.parent) {
  const dir = path.join(root, name), jobDir = path.join(dir, 'versions/model')
  fs.mkdirSync(jobDir, { recursive: true })
  const job = { ...template.job, parent, output: path.join(jobDir, 'model'), negativeMargin: margin }
  const jobFile = path.join(jobDir, 'job.json')
  if (fs.existsSync(jobFile) && fs.readFileSync(jobFile, 'utf8') !== JSON.stringify(job)) throw Error('任务改变：' + name)
  fs.writeFileSync(jobFile, JSON.stringify(job))
  if (!fs.existsSync(path.join(jobDir, 'result.json'))) await runTrainingWorker(jobFile)
  const embedding = createLocalGraphEmbedding({ trainingDir: dir })
  await embedding.activate({ version: 'model', trainedThrough: job.records.length })
  return { embedding, checkpoint: job.output, modelDir: dir, result: JSON.parse(fs.readFileSync(path.join(jobDir, 'result.json'))) }
}
async function ranking(embedding, rows) {
  const texts = [...new Set(rows.flatMap(r => [trainingQueryOf(r), ...r.points.map(p => p.matchedText)]))]
  const vectors = new Map()
  for (let i = 0; i < texts.length; i += 10) {
    const batch = texts.slice(i, i + 10), values = await embedding.embed(batch)
    batch.forEach((t, j) => vectors.set(t, values[j]))
  }
  const perQuestion = []
  for (const row of rows) {
    const q = vectors.get(trainingQueryOf(row))
    const scores = row.points.map(p => ({ related: p.related,
      score: vectors.get(p.matchedText).reduce((sum, x, i) => sum + x * q[i], 0) }))
    const positive = scores.filter(s => s.related), negative = scores.filter(s => !s.related)
    if (!positive.length || !negative.length) continue
    let correct = 0
    for (const p of positive) for (const n of negative) correct += p.score > n.score ? 1 : p.score === n.score ? .5 : 0
    perQuestion.push({ source: row.source, nodeId: row.nodeId, accuracy: correct / (positive.length * negative.length) })
  }
  return { questions: perQuestion.length, mean: perQuestion.reduce((s, q) => s + q.accuracy, 0) / perQuestion.length, perQuestion }
}
function contrast(margin, alpha) {
  const base = report.trials.filter(t => t.margin === .5), alternative = report.trials.filter(t => t.margin === margin)
  const gains = report.protocol.seeds.map(seed => ({ seed,
    gain: alternative.find(t => t.seed === seed).validation.mean - base.find(t => t.seed === seed).validation.mean }))
  const pairs = base[0].validation.perQuestion.map(q => ({ nodeId: q.nodeId,
    delta: alternative.reduce((s, t) => s + t.validation.perQuestion.find(p => p.source === q.source).accuracy, 0) / alternative.length
      - base.reduce((s, t) => s + t.validation.perQuestion.find(p => p.source === q.source).accuracy, 0) / base.length }))
  const nodes = [...new Set(pairs.map(p => p.nodeId))], samples = []
  let state = 541
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
  for (let i = 0; i < report.protocol.bootstrapSamples; i++) {
    let sum = 0, count = 0
    for (const _ of nodes) {
      const node = nodes[Math.floor(random() * nodes.length)]
      for (const p of pairs.filter(p => p.nodeId === node)) { sum += p.delta; count++ }
    }
    samples.push(sum / count)
  }
  samples.sort((a, b) => a - b)
  return { margin, meanGain: gains.reduce((s, g) => s + g.gain, 0) / gains.length, seedGains: gains,
    interval: [samples[Math.floor(samples.length * alpha / 2)], samples[Math.floor(samples.length * (1-alpha/2))]], alpha }
}
if (phase === 'sweep') {
  for (const margin of report.protocol.margins) for (const seed of report.protocol.seeds) {
    if (report.trials.some(t => t.margin === margin && t.seed === seed)) continue
    const template = original(seed)
    let model, checkpoint, reused = false
    if (margin === .5) {
      model = createLocalGraphEmbedding({ trainingDir: template.dir })
      if (model.trainedThrough !== template.job.records.length || template.job.negativeMargin !== .5) throw Error('默认 margin 对照不可复用')
      checkpoint = template.job.output; reused = true
    } else {
      const result = await train(`margin-${margin}-seed-${seed}`, template, margin)
      model = result.embedding; checkpoint = result.checkpoint
    }
    const validation = await ranking(model, dataset.validation)
    model.dispose()
    report.trials.push({ margin, seed, checkpoint, reused, validation }); save()
    console.log(JSON.stringify({ stage: 'margin', margin, seed, reused, validation: validation.mean }))
  }
  const means = report.protocol.margins.map(margin => ({ margin,
    mean: report.trials.filter(t => t.margin === margin).reduce((s, t) => s + t.validation.mean, 0) / report.protocol.seeds.length }))
  const eligible = means.filter(m => m.margin !== 0 && m.margin !== .5)
  report.contrasts = eligible.map(m => contrast(m.margin, report.protocol.familyAlpha / eligible.length))
  report.positiveOnlyContrast = contrast(0, .05)
  const approved = report.contrasts.filter(c => c.seedGains.every(g => g.gain > 0) && c.interval[0] > 0)
  report.selectedMargin = approved.sort((a, b) => b.meanGain - a.meanGain || Math.abs(a.margin-.5) - Math.abs(b.margin-.5))[0]?.margin ?? .5
  report.bestAlternative = eligible.sort((a, b) => b.mean - a.mean || Math.abs(a.margin-.5) - Math.abs(b.margin-.5))[0].margin
  report.means = means
  report.selectionFrozenAt = new Date().toISOString(); save()
}
if (phase === 'check') {
  if (!report.selectionFrozenAt) throw Error('先完成验证选择')
  // 对最佳替代值作三轮复测；不能依据复测结果回头选择另一个 margin。
  const margin = report.bestAlternative
  for (const seed of report.protocol.seeds) {
    const first = report.trials.find(t => t.margin === margin && t.seed === seed)
    let parent = first.checkpoint
    for (let round = 1; round <= 3; round++) {
      const name = `check-${seed}-round-${round}`
      let model, result
      if (round === 1) {
        model = createLocalGraphEmbedding({ trainingDir: path.join(root, `margin-${margin}-seed-${seed}`) })
        result = { checkpoint: first.checkpoint, modelDir: path.join(root, `margin-${margin}-seed-${seed}`) }
      } else {
        result = await train(name, original(seed, round), margin, parent); model = result.embedding
      }
      parent = result.checkpoint
      if (report.checks.some(c => c.name === name)) { model.dispose(); continue }
      const test = await ranking(model, dataset.test); model.dispose()
      report.checks.push({ name, seed, round, margin, checkpoint: parent, modelDir: result.modelDir, test }); save()
      console.log(JSON.stringify({ stage: 'check-margin', margin, seed, round, test: test.mean }))
    }
  }
  report.exportControl = source.exportControl
  report.modelOverrides = { 'untrained-export': path.join(referenceRoot, 'untrained-export-control') }
  report.additionalModels = Object.fromEntries(report.protocol.seeds.map(seed => ['reference-' + seed, path.join(referenceRoot, `check-${seed}-round-3`)]))
  report.pairedReferences = { 'trained-42': 'reference-42', 'trained-2026': 'reference-2026' }
  report.judgmentCache = path.join(referenceRoot, 'full-retrieval/cache')
  save()
}
console.log(JSON.stringify({ done: phase, selectedMargin: report.selectedMargin, bestAlternative: report.bestAlternative, report: file }))
