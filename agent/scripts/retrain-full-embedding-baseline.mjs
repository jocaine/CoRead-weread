/** 在旧全范围实验的固定数据、共同父权重上，执行当前基线的一遍分轮训练。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { runTrainingWorker } from '../lib/embedding-training.js'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import { EMBEDDING_TRAINING_RECIPE as recipe } from '../lib/embedding-training-recipe.js'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'
import { resolveApiConfig } from '../lib/api-config.js'

const args = process.argv.slice(2), position = args.indexOf('--out')
const root = path.resolve(position < 0 ? 'test/scratch/full-baseline-comparison' : args[position + 1])
const old = path.resolve('test/scratch/llm-feedback-pilot/full-supervised-run')
const parentPosition = args.indexOf('--parent')
const customParent = parentPosition >= 0
const commonParent = path.resolve(customParent ? args[parentPosition + 1] : 'test/scratch/llm-feedback-pilot/append-run/trained')
const trainOnly = args.includes('--train-only')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
fs.mkdirSync(root, { recursive: true })
const contextsFile = path.join(old, 'contexts.json'), labelsFile = path.join(old, 'judgments.json')
const contexts = read(contextsFile), labels = new Map(read(labelsFile).map(r => [r.source, r]))
const rows = contexts.map(c => ({ source: c.source, nodeId: c.nodeId, question: c.question, trainingQuery: c.question, split: c.split,
  points: c.points.map(p => {
    const label = labels.get(c.source)?.decisions.find(d => d.id === p.id)
    if (typeof label?.accepted !== 'boolean' || !p.matchedText) throw Error('历史候选标签或文本不完整')
    return { id: p.id, matchedText: p.matchedText, related: label.accepted }
  }) }))
const train = rows.filter(r => r.split === 'train' && r.points.length), test = rows.filter(r => r.split === 'evaluation')
if (train.length !== 646 || test.length !== 176 || train.reduce((s, r) => s + r.points.length, 0) !== 4305) throw Error('历史训练范围与存档不一致')
const norm = text => text.replace(/\s+/gu, '')
const trainNodes = new Set(train.map(r => r.nodeId)), trainQueries = new Set(train.map(r => norm(r.question)))
if (test.some(r => trainNodes.has(r.nodeId) || trainQueries.has(norm(r.question)))) throw Error('训练/留出泄漏')
const oldSummary = read(path.join(old, 'dataset-summary.json'))
if (oldSummary.parentModel !== 'append-run/trained') throw Error('旧模型共同父权重不明确')
const streamResult = spawnSync(path.join(LOCAL_TRAINING_DIR, 'python/python.exe'), ['-I', '-B', '-c',
  'import random,json,sys; a=list(range(int(sys.argv[1]))); random.Random(42).shuffle(a); print(json.dumps(a))', String(train.length)], { encoding: 'utf8', windowsHide: true })
if (streamResult.status !== 0) throw Error(streamResult.stderr || '顺序生成失败')
const stream = JSON.parse(streamResult.stdout).map(i => train[i])
const oldWeights = path.join(old, 'trained/model.safetensors'), parentWeights = path.join(commonParent, 'model.safetensors')
const preservation = read(path.resolve('test/scratch/embedding-baseline-preservation.json'))
if (sha(fs.readFileSync(oldWeights)) !== preservation.files['model.safetensors'].sha256) throw Error('旧模型权重已变化')
const dataset = { train: stream, validation: [], test }
const manifest = {
  recipe, contextsHash: sha(fs.readFileSync(contextsFile)), labelsHash: sha(fs.readFileSync(labelsFile)),
  graphHash: sha(fs.readFileSync(path.join(old, 'graph.json'))), datasetHash: sha(JSON.stringify(dataset)),
  parentWeightsHash: sha(fs.readFileSync(parentWeights)), legacyWeightsHash: sha(fs.readFileSync(oldWeights)),
  implementationHashes: Object.fromEntries(['embedding-train.py', 'embedding-train-loss.py', 'embedding-training-recipe.json'].map(name => [name, sha(fs.readFileSync(new URL('../lib/' + name, import.meta.url)))])),
  trainQuestions: train.length, trainingCandidateLabels: 4305, heldoutQuestions: test.length, heldoutNodes: new Set(test.map(r => r.nodeId)).size,
  noCandidateTrainingQuestions: rows.filter(r => r.split === 'train' && !r.points.length).length,
  batchQuestions: 64, streamShuffleSeed: 42, rounds: Math.ceil(stream.length / 64),
  tailPolicy: 'Final six records explicitly flushed for this full-pass developer experiment; normal client still waits for 64 distinct new inputs.',
  comparison: customParent ? 'initialization study with explicitly specified parent; same 646 questions and 4305 labels, same stream and current recipe; evaluation configured by the initialization experiment' : 'same append-run floating parent and same 646 question/4305 candidate labels; legacy existing final model retained; current recipe fresh optimizer/scheduler per batch; all-library top8 no threshold on both arms',
  limitations: customParent ? 'historical regression, weak labels and previously studied holdout; fixed training seed; parent selected before results' : 'historical regression, existing weak labels and previously studied holdout; not fresh external data; single fixed training seed; only final full pass is replaced, shared parent already has legacy training history',
}
const manifestFile = path.join(root, 'training-manifest.json')
if (fs.existsSync(manifestFile) && JSON.stringify(read(manifestFile)) !== JSON.stringify(manifest)) throw Error('实验输入或配方改变')
write(manifestFile, manifest)
write(path.join(root, 'dataset.json'), dataset)
write(path.join(root, 'heldout-questions.json'), test.map(({ source, nodeId, question, trainingQuery }) => ({ source, nodeId, question, trainingQuery })))
const reportFile = path.join(root, 'training-report.json')
const report = fs.existsSync(reportFile) ? read(reportFile) : { startedAt: new Date().toISOString(), rounds: [] }
let parent = commonParent
for (let offset = 0, round = 1; offset < stream.length; offset += 64, round++) {
  const records = stream.slice(offset, offset + 64), dir = path.join(root, `round-${round}`), jobDir = path.join(dir, 'versions/model')
  fs.mkdirSync(jobDir, { recursive: true })
  const job = { ...recipe, records, parent, output: path.join(jobDir, 'model'), trainedThrough: offset + records.length,
    parentFloatWeightHash: sha(fs.readFileSync(path.join(parent, 'model.safetensors'))) }
  const jobFile = path.join(jobDir, 'job.json')
  if (fs.existsSync(jobFile) && fs.readFileSync(jobFile, 'utf8') !== JSON.stringify(job)) throw Error('任务发生变化：' + round)
  fs.writeFileSync(jobFile, JSON.stringify(job))
  const started = performance.now()
  if (!fs.existsSync(path.join(jobDir, 'result.json'))) await runTrainingWorker(jobFile)
  const model = createLocalGraphEmbedding({ trainingDir: dir })
  await model.activate({ version: 'model', trainedThrough: job.trainedThrough, recipeId: recipe.id })
  model.dispose()
  const result = read(path.join(jobDir, 'result.json'))
  if (!report.rounds.some(r => r.round === round)) report.rounds.push({ round, questions: records.length, trainedThrough: job.trainedThrough, parent: job.parent,
    output: job.output, worker: result, wallSeconds: (performance.now() - started) / 1000 })
  write(reportFile, report)
  parent = job.output
  console.log(JSON.stringify({ round, rounds: manifest.rounds, questions: records.length, trainedThrough: job.trainedThrough, seconds: result.timings.process }))
}
report.completedAt = new Date().toISOString()
report.finalModel = parent
report.totalUpdates = report.rounds.reduce((s, r) => s + r.worker.updates, 0)
if (trainOnly) {
  write(reportFile, report)
  console.log(JSON.stringify({ done: true, finalModel: parent, totalUpdates: report.totalUpdates, parent: commonParent }))
  process.exit(0)
}
// 零次更新重导出旧模型，排查新旧导出工具差异；若 ONNX 相同无需额外对照模型。
const controlDir = path.join(root, 'legacy-reexport'), jobDir = path.join(controlDir, 'versions/model')
fs.mkdirSync(jobDir, { recursive: true })
const controlJob = { ...recipe, epochs: 0, records: [], parent: path.join(old, 'trained'), output: path.join(jobDir, 'model'), trainedThrough: 646 }
const controlFile = path.join(jobDir, 'job.json')
if (fs.existsSync(controlFile) && fs.readFileSync(controlFile, 'utf8') !== JSON.stringify(controlJob)) throw Error('导出对照任务改变')
fs.writeFileSync(controlFile, JSON.stringify(controlJob))
if (!fs.existsSync(path.join(jobDir, 'result.json'))) await runTrainingWorker(controlFile)
report.exportControl = { oldOnnxHash: sha(fs.readFileSync(path.join(old, 'trained/onnx/model_quantized.onnx'))),
  reexportedOnnxHash: sha(fs.readFileSync(path.join(controlJob.output, 'onnx/model_quantized.onnx'))) }
report.exportControl.identical = report.exportControl.oldOnnxHash === report.exportControl.reexportedOnnxHash
const cfg = resolveApiConfig()
const cacheSources = ['test/scratch/training-recipe-study/results/full-retrieval', 'test/scratch/model-size-comparison']
const priorCaches = cacheSources.map(dir => {
  const m = read(path.join(dir, 'manifest.json'))
  return { dir: path.resolve(dir, 'cache'), model: m.model || read(path.join(dir, 'judgment-summary.json')).model,
    judgmentCodeHash: m.judgmentCodeHash || m.protocol.judgmentCodeHash }
})
const models = [{ name: 'legacy-full', dir: path.join(old, 'trained'), dimensions: 512 }, { name: 'new-baseline-full', dir: parent, dimensions: 512 }]
if (!report.exportControl.identical) models.push({ name: 'legacy-reexport', dir: controlJob.output, dimensions: 512 })
write(path.join(root, 'evaluation-config.json'), { graphFile: path.join(old, 'graph.json'), questionsFile: path.join(root, 'heldout-questions.json'),
  datasetFile: path.join(root, 'dataset.json'), models, judgeModel: cfg.model, priorCaches,
  scope: manifest.limitations + '; no checkpoint selection based on evaluation; compare final completed full-pass models',
})
write(reportFile, report)
console.log(JSON.stringify({ done: true, finalModel: parent, totalUpdates: report.totalUpdates, exportControl: report.exportControl }))
