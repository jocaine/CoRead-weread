/** 独立核对学习率搜索产物与先选参、后检查的时间顺序。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
const root = path.resolve('test/scratch/embedding-constant-lr')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const hash = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
const check = (ok, why) => { if (!ok) throw Error(why) }
const plan = read(path.join(root, 'plan.json')), result = read(path.join(root, 'results.json')), selection = read(path.join(root, 'selection.json'))
check(plan.scriptHash === hash('agent/scripts/study-embedding-constant-lr.mjs') && plan.workerHash === hash('agent/scripts/embedding-constant-lr-worker.py'), 'Code changed')
check(result.planHash === hash(path.join(root, 'plan.json')), 'Result uses different plan')
for (const [file, digest] of Object.entries(plan.coreHashes)) check(hash(path.join('agent/lib', file)) === digest, 'Core changed: ' + file)
check(plan.parentHash === hash(path.join(plan.parent, 'model.safetensors')) && plan.graphHash === hash(plan.graphFile), 'Parent or graph changed')
const dataset = read(path.join(root, 'dataset.json'))
check(createHash('sha256').update(JSON.stringify(dataset)).digest('hex') === plan.datasetHash, 'Dataset changed')
const nameOf = (rate, seed) => 'lr' + rate.toExponential().replace('+', '') + '-s' + seed
let validationBatches = 0, testBatches = 0
for (const rate of plan.rates) for (const seed of plan.seeds) {
  const name = nameOf(rate, seed), dir = path.join(root, name), job = read(path.join(dir, 'job.json')), trained = read(path.join(dir, 'result.json'))
  check(trained.questions === 512 && trained.updates === 512 && trained.candidateLabels === 3450 && trained.segments.length === 8, 'Training scope mismatch')
  check(JSON.stringify(job.records) === JSON.stringify(dataset.train) && job.seed === seed && job.learningRate === rate && job.parent === plan.parent, 'Training input mismatch')
  check(trained.segments.every(r => r.questions === 64 && r.updates === 64 && r.usedLearningRates.length === 64 && r.usedLearningRates.every(x => x === rate)), 'Schedule is not constant')
  if (rate === 5e-6) check(trained.segments.every(r => r.parityVerified) && trained.onnxSHA256 === job.parityOnnxHash, 'Parity failed')
  check(trained.floatSHA256 === hash(path.join(dir, 'model/model.safetensors')) && trained.onnxSHA256 === hash(path.join(dir, 'model/onnx/model_quantized.onnx')), 'Model changed')
  const output = read(path.join(root, 'validation', name, name + '.json')), js = read(path.join(root, 'validation', name, name + '-judgments.json'))
  check(output.artifacts['onnx/model_quantized.onnx'].sha256 === trained.onnxSHA256, 'Evaluated wrong validation model')
  check(js.length === 140 && js.every(r => r.status === 'valid' && r.decisions.length === 8), 'Incomplete validation')
  const actual = js.reduce((s, r) => s + r.decisions.filter(d => d.related).length, 0) / 1120
  check(Math.abs(actual - selection.scores.find(r => r.rate === rate).seeds[seed]) < 1e-12, 'Validation rate mismatch')
  validationBatches += js.length
}
for (const s of selection.scores) check(Math.abs(s.native - plan.seeds.reduce((n, seed) => n + s.seeds[seed], 0) / plan.seeds.length) < 1e-12, 'Seed averaging mismatch')
check([...selection.scores].sort((a, b) => b.native - a.native || a.rate - b.rate)[0].rate === selection.selected, 'Selection violated frozen rule')
const selectedAt = fs.statSync(path.join(root, 'selection.json')).birthtimeMs
const names = [...new Set(plan.seeds.flatMap(seed => [nameOf(5e-6, seed), nameOf(selection.selected, seed), 'current-' + seed]))]
for (const name of names) {
  const dir = path.join(root, 'test', name), manifest = read(path.join(dir, 'manifest.json')), config = read(path.join(dir, 'config.json'))
  check(Date.parse(manifest.startedAt) >= selectedAt, 'Test retrieval started before selection freeze')
  const output = read(path.join(dir, name + '.json')), js = read(path.join(dir, name + '-judgments.json'))
  check(output.artifacts['onnx/model_quantized.onnx'].sha256 === hash(path.join(config.models[0].dir, 'onnx/model_quantized.onnx')), 'Evaluated wrong test model')
  check(js.length === 176 && js.every(r => r.status === 'valid' && r.decisions.length === 8), 'Incomplete test')
  testBatches += js.length
}
const preserve = read('test/scratch/embedding-baseline-preservation.json')
check(hash('test/scratch/llm-feedback-pilot/full-supervised-run/trained/model.safetensors') === preserve.files['model.safetensors'].sha256, 'Personal model changed')
const verified = { at: new Date().toISOString(), status: 'complete', models: 12, trainedRounds: 96, validationBatches, testBatches,
  exactParityBothSeeds: true, constantRatesAndModelHashesVerified: true, selectionBeforeTest: true, selected: selection.selected, formalRecipeAndPersonalModelPreserved: true }
fs.writeFileSync(path.join(root, 'verification.json'), JSON.stringify(verified, null, 2))
console.log(JSON.stringify(verified))
