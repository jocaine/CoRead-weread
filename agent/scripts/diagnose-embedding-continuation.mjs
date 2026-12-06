/** 只读诊断：复用留出标签检查共同起点和已保存中间权重，不训练、不调用 LLM。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import { trainingQueryOf } from '../lib/embedding-training-recipe.js'

const root = path.resolve('test/scratch/full-baseline-comparison')
const bytes = fs.readFileSync(path.join(root, 'dataset.json')), rows = JSON.parse(bytes).test
const file = path.join(root, 'continuation-diagnostic.json')
const sha = b => createHash('sha256').update(b).digest('hex')
const config = {
  datasetHash: sha(bytes), scope: 'post-hoc fixed archived-pool ranking diagnostic, not a new top8 judgment or checkpoint selection; reused historical holdout',
  checkpoints: [
    ['common-parent', path.resolve('test/scratch/llm-feedback-pilot/append-run/trained')],
    ['new-after-64', path.join(root, 'round-1/versions/model/model')],
    ['new-after-192', path.join(root, 'round-3/versions/model/model')],
    ['new-after-640', path.join(root, 'round-10/versions/model/model')],
  ].map(([name, dir]) => ({ name, dir, onnxHash: sha(fs.readFileSync(path.join(dir, 'onnx/model_quantized.onnx'))) })),
}
const report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { config, results: [] }
if (JSON.stringify(report.config) !== JSON.stringify(config)) throw Error('诊断输入已变')
const texts = [...new Set(rows.flatMap(r => [trainingQueryOf(r), ...r.points.map(p => p.matchedText)]))]
for (const checkpoint of config.checkpoints) {
  if (report.results.some(r => r.name === checkpoint.name)) continue
  const embedding = createLocalGraphEmbedding({ baseDir: checkpoint.dir, checkpointDir: checkpoint.dir, trainingDir: path.join(root, 'diagnostic-no-active', checkpoint.name) })
  const vectors = new Map()
  try {
    for (let i = 0; i < texts.length; i += 10) {
      const batch = texts.slice(i, i + 10), values = await embedding.embed(batch)
      batch.forEach((text, j) => vectors.set(text, values[j]))
    }
    const perQuestion = []
    for (const row of rows) {
      const q = vectors.get(trainingQueryOf(row))
      const scores = row.points.map(p => ({ related: p.related, score: vectors.get(p.matchedText).reduce((s, x, i) => s + x * q[i], 0) }))
      const positive = scores.filter(p => p.related), negative = scores.filter(p => !p.related)
      if (!positive.length || !negative.length) continue
      let correct = 0
      for (const p of positive) for (const n of negative) correct += p.score > n.score ? 1 : p.score === n.score ? .5 : 0
      perQuestion.push({ source: row.source, nodeId: row.nodeId, accuracy: correct / (positive.length * negative.length) })
    }
    const result = { name: checkpoint.name, questions: perQuestion.length, mean: perQuestion.reduce((s, r) => s + r.accuracy, 0) / perQuestion.length, perQuestion }
    report.results.push(result)
    fs.writeFileSync(file, JSON.stringify(report, null, 2))
    console.log(JSON.stringify({ name: result.name, questions: result.questions, mean: result.mean }))
  } finally { embedding.dispose() }
}
for (const [name, source] of [['legacy-after-646', 'legacy-full.json'], ['new-after-646', 'new-baseline-full.json']]) {
  if (!report.results.some(r => r.name === name)) report.results.push({ name, ...JSON.parse(fs.readFileSync(path.join(root, source))).ranking, reused: source })
}
fs.writeFileSync(file, JSON.stringify(report, null, 2))
