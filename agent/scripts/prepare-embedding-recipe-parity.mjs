/** 为配方消融准备逐段可校验的原基线复现任务。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
const root = path.resolve('test/scratch/embedding-recipe-ablation')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const manifest = read(path.join(previous, 'training-manifest.json'))
const dataset = read(path.join(previous, 'dataset.json'))
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const dir = path.join(root, 'parity-control')
fs.mkdirSync(dir, { recursive: true })
const hashes = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [String(i+1), sha(path.join(previous, `round-${i+1}/versions/model/model/model.safetensors`))]))
const job = { ...manifest.recipe, name: 'parity-control', records: dataset.train,
  parent: path.resolve('test/scratch/llm-feedback-pilot/append-run/trained'), output: path.join(dir, 'model'),
  optimizerPolicy: 'reset', schedulePolicy: 'restart', parityHashes: hashes,
  parityOnnxHash: sha(path.join(previous, 'round-11/versions/model/model/onnx/model_quantized.onnx')) }
const file = path.join(dir, 'job.json')
if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== JSON.stringify(job)) throw Error('已有复现任务与本次不同')
fs.writeFileSync(file, JSON.stringify(job))
console.log(JSON.stringify({ file, referenceSegments: 11 }))
