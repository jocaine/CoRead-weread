/** 开发专用：资源测量 → 验证集选参 → 连续多轮及最终留出检查。用户端不调用。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import os from 'node:os'
import { runTrainingWorker } from '../lib/embedding-training.js'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import recipe from './embedding-study-baseline.json' with { type: 'json' }
import { trainingQueryOf } from '../lib/embedding-training-recipe.js'

const args = process.argv.slice(2)
const input = args[args.indexOf('--dataset') + 1]
const root = path.resolve(args[args.indexOf('--out') + 1] || '')
const phase = args[args.indexOf('--phase') + 1]
if (!args.includes('--dataset') || !args.includes('--out') || !['profile', 'tune', 'refine', 'check', 'control'].includes(phase)) {
  throw Error('用法：--dataset <冻结数据集.json> --out <实验目录> --phase profile|tune|refine|check|control')
}
const bytes = fs.readFileSync(input)
const dataset = JSON.parse(bytes)
const querySplits = new Map(), nodeSplits = new Map()
for (const split of ['train', 'validation', 'test']) {
  if (!Array.isArray(dataset[split]) || !dataset[split].length) throw Error('缺少冻结的数据分区：' + split)
  for (const row of dataset[split]) {
    const key = trainingQueryOf(row).replace(/\s+/gu, ' ')
    if (!key || !row.nodeId || !row.source || !row.points?.length || row.points.length > 8
      || row.points.some(p => typeof p.related !== 'boolean' || !p.matchedText)) throw Error('开发数据格式无效')
    for (const [map, id] of [[querySplits, key], [nodeSplits, row.nodeId]]) {
      if (map.has(id) && map.get(id) !== split) throw Error('开发数据分区泄漏：' + id)
      map.set(id, split)
    }
  }
}
const hash = createHash('sha256').update(bytes).digest('hex')
fs.mkdirSync(root, { recursive: true })
const reportFile = path.join(root, 'report.json')
let report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile)) : {
  datasetHash: hash, recipe, hardware: { cpu: os.cpus()[0].model, memoryBytes: os.totalmem() },
  protocol: { seeds: [42, 2026], learningRates: [5e-6, 1e-5, 2e-5],
    firstRoundQuestions: 64, continuousRounds: 3, resourceBatches: [1, 2, 4, 8],
    selection: 'highest mean validation pair ordering across both seeds; lower learning rate breaks exact ties',
    metricScope: 'ordering within archived judged candidates, not full-library top8 precision',
    resources: 'choose batch with highest measured throughput; when throughput gain is within measurement variation choose smaller batch',
  }, profiles: [], trials: [], checks: [],
}
if (report.datasetHash !== hash) throw Error('数据集已变化，必须新建实验目录')
const implementationHashes = Object.fromEntries(['embedding-train.py', 'embedding-train-loss.py'].map(name => [name,
  createHash('sha256').update(fs.readFileSync(new URL('../lib/' + name, import.meta.url))).digest('hex')]))
if (report.implementationHashes && JSON.stringify(report.implementationHashes) !== JSON.stringify(implementationHashes)) {
  throw Error('训练实现已改变，必须新建实验目录')
}
report.implementationHashes ??= implementationHashes
const save = () => fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
save()
const baseline = createLocalGraphEmbedding({ trainingDir: path.join(root, 'baseline') })
const stateById = new Map()
function shuffle(values, seed) {
  const out = [...values]
  let state = seed >>> 0
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = Math.floor(state / 4294967296 * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
async function run(name, records, settings, parent = baseline.checkpointDir) {
  const dir = path.join(root, name)
  const jobDir = path.join(dir, 'versions', 'model')
  const resultFile = path.join(jobDir, 'result.json')
  fs.mkdirSync(jobDir, { recursive: true })
  const job = { ...report.recipe, ...settings, parent, output: path.join(jobDir, 'model'),
    records, trainedThrough: records.length }
  const jobFile = path.join(jobDir, 'job.json')
  if (fs.existsSync(jobFile) && fs.readFileSync(jobFile, 'utf8') !== JSON.stringify(job)) throw Error('实验任务改变，拒绝覆盖：' + name)
  fs.writeFileSync(jobFile, JSON.stringify(job))
  let wallSeconds = null
  if (!fs.existsSync(resultFile)) {
    const started = performance.now()
    await runTrainingWorker(jobFile)
    wallSeconds = (performance.now() - started) / 1000
  }
  const result = { name, wallSeconds, ...JSON.parse(fs.readFileSync(resultFile)) }
  if (settings.profileOnly) return result
  const embedding = createLocalGraphEmbedding({ trainingDir: dir })
  await embedding.activate({ version: 'model', trainedThrough: records.length })
  stateById.set(name, embedding)
  return { ...result, checkpoint: job.output }
}
async function ranking(embedding, rows) {
  const texts = [...new Set(rows.flatMap(r => [trainingQueryOf(r), ...r.points.map(p => p.matchedText)]))]
  const vectors = new Map()
  for (let i = 0; i < texts.length; i += 10) {
    const batch = texts.slice(i, i + 10), values = await embedding.embed(batch)
    batch.forEach((text, j) => vectors.set(text, values[j]))
  }
  const perQuestion = []
  for (const row of rows) {
    const q = vectors.get(trainingQueryOf(row))
    const scored = row.points.map(p => ({ related: p.related,
      score: vectors.get(p.matchedText).reduce((s, value, i) => s + value * q[i], 0) }))
    const pos = scored.filter(p => p.related), neg = scored.filter(p => !p.related)
    if (!pos.length || !neg.length) continue
    let correct = 0
    for (const p of pos) for (const n of neg) correct += p.score > n.score ? 1 : p.score === n.score ? .5 : 0
    perQuestion.push({ source: row.source, nodeId: row.nodeId, accuracy: correct / (pos.length * neg.length) })
  }
  return { questions: perQuestion.length,
    mean: perQuestion.reduce((sum, q) => sum + q.accuracy, 0) / perQuestion.length, perQuestion }
}
function selectLearningRate() {
  const scores = report.protocol.learningRates.map(lr => ({ learningRate: lr,
    mean: report.trials.filter(t => t.learningRate === lr).reduce((s, t) => s + t.validation.mean, 0) / report.protocol.seeds.length }))
  report.chosenLearningRate = scores.sort((a, b) => b.mean - a.mean || a.learningRate - b.learningRate)[0].learningRate
}
if (phase === 'profile') {
  const rows = shuffle(dataset.train.filter(r => r.points.length === 8), 42).slice(0, 32)
  for (const batch of report.protocol.resourceBatches) for (const repeat of [1, 2]) {
    if (report.profiles.filter(p => p.batch === batch).length >= repeat) continue
    const previous = report.profiles.at(-1)
    const estimate = report.profiles.find(p => p.batch === batch)?.peakMemoryBytes ?? (previous?.peakMemoryBytes || 0) * 2
    if (estimate > os.freemem()) {
      report.resourceStop = 'available memory does not permit doubling the previous measured working set'; save(); break
    }
    const result = await run('profile-' + batch + (repeat === 1 ? '' : '-repeat-2'), rows, { questionBatchSize: batch, profileOnly: true })
    report.profiles.push({ batch, repeat, ...result }); save()
    console.log(JSON.stringify({ stage: 'profile', batch, ...result }))
  }
  // 吞吐量优先，同时记录各批量内存；最终数值在复测后固定，不由用户端临时调参。
  const batches = report.protocol.resourceBatches.map(batch => {
    const rows = report.profiles.filter(p => p.batch === batch)
    return { batch, repeats: rows.length, mean: rows.reduce((s, r) => s + r.questionsPerSecond, 0) / rows.length,
      min: Math.min(...rows.map(r => r.questionsPerSecond)), max: Math.max(...rows.map(r => r.questionsPerSecond)) }
  }).filter(b => b.repeats === 2)
  if (!batches.length) throw Error('没有完成两次测量的批量配置，请检查可用内存')
  const best = [...batches].sort((a, b) => b.mean - a.mean)[0]
  report.chosenBatch = batches.filter(b => b.max >= best.min && b.min <= best.max).sort((a, b) => a.batch - b.batch)[0].batch
  report.profileSummary = batches
  save()
}
if (phase === 'tune') {
  if (!report.chosenBatch) throw Error('先完成资源测量')
  report.validationBaseline ??= await ranking(baseline, dataset.validation)
  save()
  for (const seed of report.protocol.seeds) for (const learningRate of report.protocol.learningRates) {
    const name = `tune-${seed}-${learningRate}`
    if (report.trials.some(t => t.name === name)) continue
    const rows = shuffle(dataset.train, seed).slice(0, 64)
    const result = await run(name, rows, { seed, learningRate, questionBatchSize: report.chosenBatch })
    const validation = await ranking(stateById.get(name), dataset.validation)
    stateById.get(name).dispose()
    stateById.delete(name)
    report.trials.push({ seed, learningRate, ...result, validation }); save()
    console.log(JSON.stringify({ stage: 'tune', seed, learningRate, seconds: result.wallSeconds,
      peakMemoryBytes: result.peakMemoryBytes, validation: validation.mean }))
  }
  selectLearningRate()
  report.selectionFrozenAt = new Date().toISOString(); save()
}
if (phase === 'refine') {
  if (!report.chosenLearningRate) throw Error('先完成初步学习率搜索')
  // 最优点在边界时扩大范围；这里只访问验证集。上限是本轮试验预算边界，不是理论安全界限。
  report.protocol.extensionUpperBound ??= 1.6e-4
  while (report.chosenLearningRate === Math.max(...report.protocol.learningRates)
    && report.chosenLearningRate < report.protocol.extensionUpperBound) {
    const learningRate = report.chosenLearningRate * 2
    report.protocol.learningRates.push(learningRate); save()
    for (const seed of report.protocol.seeds) {
      const name = `tune-${seed}-${learningRate}`
      const result = await run(name, shuffle(dataset.train, seed).slice(0, 64),
        { seed, learningRate, questionBatchSize: report.chosenBatch })
      const validation = await ranking(stateById.get(name), dataset.validation)
      stateById.get(name).dispose(); stateById.delete(name)
      report.trials.push({ seed, learningRate, ...result, validation }); save()
      console.log(JSON.stringify({ stage: 'extend-learning-rate', seed, learningRate, validation: validation.mean }))
    }
    selectLearningRate(); save()
  }
  report.bestRateStillAtBoundary = report.chosenLearningRate === Math.max(...report.protocol.learningRates)
  report.epochTrials ??= []
  for (const seed of report.protocol.seeds) {
    const name = `epochs-2-${seed}`
    if (report.epochTrials.some(t => t.name === name)) continue
    const result = await run(name, shuffle(dataset.train, seed).slice(0, 64), {
      seed, learningRate: report.chosenLearningRate, questionBatchSize: report.chosenBatch, epochs: 2,
    })
    const validation = await ranking(stateById.get(name), dataset.validation)
    stateById.get(name).dispose(); stateById.delete(name)
    report.epochTrials.push({ seed, epochs: 2, ...result, validation }); save()
    console.log(JSON.stringify({ stage: 'epochs', seed, epochs: 2, validation: validation.mean }))
  }
  const one = report.trials.filter(t => t.learningRate === report.chosenLearningRate).reduce((s, t) => s + t.validation.mean, 0) / 2
  const two = report.epochTrials.reduce((s, t) => s + t.validation.mean, 0) / 2
  const gains = report.protocol.seeds.map(seed => {
    const first = report.trials.find(t => t.learningRate === report.chosenLearningRate && t.seed === seed)
    const second = report.epochTrials.find(t => t.seed === seed)
    return { seed, gain: second.validation.mean - first.validation.mean }
  })
  // 在最终检查前按收益稳定性与计算成本作决定；保留每个种子的结果，不能只报平均微小提升。
  report.epochDecision = { oneMean: one, twoMean: two, gains,
    policy: 'extra pass must improve both repeated validation runs; otherwise prefer one pass and its lower cost',
    decidedBeforeFinalTest: !report.testBaseline }
  report.chosenEpochs = two > one && gains.every(g => g.gain > 0) ? 2 : 1
  report.selectionFrozenAt = new Date().toISOString(); save()
}
if (phase === 'check') {
  if (!report.selectionFrozenAt) throw Error('先冻结验证集选参结果')
  // 到这一阶段才编码最终检查的问题；它们不参与学习率选择。
  report.testBaseline ??= await ranking(baseline, dataset.test)
  save()
  for (const seed of report.protocol.seeds) {
    const rows = shuffle(dataset.train, seed).slice(0, 192)
    let parent = baseline.checkpointDir
    for (let round = 1; round <= 3; round++) {
      const name = `check-${seed}-round-${round}`
      const result = await run(name, rows.slice((round - 1) * 64, round * 64), {
        seed, learningRate: report.chosenLearningRate, questionBatchSize: report.chosenBatch, epochs: report.chosenEpochs || 1,
      }, parent)
      parent = result.checkpoint
      if (report.checks.some(c => c.name === name)) continue
      const test = await ranking(stateById.get(name), dataset.test)
      stateById.get(name).dispose()
      stateById.delete(name)
      report.checks.push({ seed, round, ...result, test }); save()
      console.log(JSON.stringify({ stage: 'check', seed, round, test: test.mean, seconds: result.wallSeconds }))
    }
  }
}
if (phase === 'control') {
  if (report.checks.length !== 6) throw Error('先完成冻结方案的三轮检查')
  const name = 'untrained-export-control'
  const result = await run(name, dataset.train.slice(0, 1), { epochs: 0, questionBatchSize: report.chosenBatch })
  const test = await ranking(stateById.get(name), dataset.test)
  stateById.get(name).dispose(); stateById.delete(name)
  report.exportControl = { ...result, test,
    purpose: 'zero parameter updates; isolate export/quantization differences from learning' }
  save()
  console.log(JSON.stringify({ stage: 'control', updates: result.updates, test: test.mean }))
}
console.log(JSON.stringify({ done: phase, report: reportFile, chosenBatch: report.chosenBatch,
  chosenLearningRate: report.chosenLearningRate }))
