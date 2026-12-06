/** 剩余配方的受控诊断。所有实验仅写入 scratch，不修改客户端参数。 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'

const root = path.resolve('test/scratch/embedding-recipe-ablation')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2))
const sha = b => createHash('sha256').update(b).digest('hex')
const original = read(path.join(previous, 'training-manifest.json')), dataset = read(path.join(previous, 'dataset.json'))
const worker = fileURLToPath(new URL('./embedding-recipe-ablation-worker.py', import.meta.url))
const arms = []
for (const rate of ['h', 'l']) for (const opt of ['r', 'c']) for (const sched of ['r', 'g']) arms.push({
  name: rate + opt + sched, learningRate: rate === 'h' ? 4e-5 : 5e-6, optimizerPolicy: opt === 'r' ? 'reset' : 'carry', schedulePolicy: sched === 'r' ? 'restart' : 'global',
})
arms.push(
  { name: 'linear_high', loss: 'legacy-cosine', learningRate: 4e-5 },
  { name: 'linear_low', loss: 'legacy-cosine', learningRate: 5e-6 },
  { name: 'batch2', questionBatchSize: 2 },
  { name: 'decay001', weightDecay: .01 },
  { name: 'constant_low', learningRate: 5e-6, schedulePolicy: 'constant' },
)
const defaults = { ...original.recipe, optimizerPolicy: 'reset', schedulePolicy: 'restart' }
const configurations = arms.map(arm => ({ ...defaults, ...arm }))
const contrasts = [
  { name: 'lr_high_minus_low', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, a.name[0] === 'h' ? .25 : -.25])) },
  { name: 'optimizer_carry_minus_reset', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, a.name[1] === 'c' ? .25 : -.25])) },
  { name: 'schedule_global_minus_restart', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, a.name[2] === 'g' ? .25 : -.25])) },
  { name: 'lr_x_optimizer', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, (a.name[0] === 'h' ? 1 : -1) * (a.name[1] === 'c' ? 1 : -1) / 2])) },
  { name: 'lr_x_schedule', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, (a.name[0] === 'h' ? 1 : -1) * (a.name[2] === 'g' ? 1 : -1) / 2])) },
  { name: 'optimizer_x_schedule', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, (a.name[1] === 'c' ? 1 : -1) * (a.name[2] === 'g' ? 1 : -1) / 2])) },
  { name: 'lr_x_optimizer_x_schedule', weights: Object.fromEntries(arms.slice(0, 8).map(a => [a.name, (a.name[0] === 'h' ? 1 : -1) * (a.name[1] === 'c' ? 1 : -1) * (a.name[2] === 'g' ? 1 : -1)])) },
  { name: 'linear_minus_squared_high', weights: { linear_high: 1, hrr: -1 } },
  { name: 'linear_minus_squared_low', weights: { linear_low: 1, lrr: -1 } },
  { name: 'loss_x_lr', weights: { linear_high: 1, hrr: -1, linear_low: -1, lrr: 1 } },
  { name: 'batch2_minus_batch1', weights: { batch2: 1, hrr: -1 } },
  { name: 'decay001_minus_zero', weights: { decay001: 1, hrr: -1 } },
  { name: 'constant_minus_restart_low', weights: { constant_low: 1, lrr: -1 } },
  { name: 'constant_minus_global_low', weights: { constant_low: 1, lrg: -1 } },
]
const manifest = {
  datasetHash: sha(fs.readFileSync(path.join(previous, 'dataset.json'))), trainingManifestHash: sha(fs.readFileSync(path.join(previous, 'training-manifest.json'))),
  parent: path.resolve('test/scratch/llm-feedback-pilot/append-run/trained'), parentWeightsHash: original.parentWeightsHash,
  workerHash: sha(fs.readFileSync(worker)), orchestratorHash: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  recipe: original.recipe, arms: configurations, contrasts,
  protocol: { trainQuestions: 646, labels: 4305, heldoutQuestions: 176, seed: 42, baseline: 'hrr',
    parity: 'all eleven floating checkpoints and final q8 ONNX must match existing baseline byte-for-byte before interpreting ablations',
    fixed: 'same trained intermediate parent, same inputs/labels/order, 10x64+6 segments, same seed resets and token limits; only named factors vary',
    primary: 'whole-library top8 relevance; fixed candidate ranking is secondary; no selection by intermediate checkpoint or training loss',
    contrasts: 'three-factor lr x optimizer-state x schedule factorial; LR x loss; batch and decay conditional single-factor changes; constant low-rate schedule controls',
    labels: 'native real-batch labels primary; globally frozen node labels sensitivity with legacy-reference then hrr then remaining names in sorted order',
    familyAlpha: .05, primaryFamily: contrasts.length, bootstrapDraws: 20000, bootstrapSeed: 541,
    intervals: 'paired source-node bootstrap, descriptive 95% plus Bonferroni-adjusted intervals for fourteen native contrasts; frozen labels are sensitivity, not independent confirmation',
    limitations: 'historical reused holdout, weak labels, one training seed, conditional parameter ranges; no global optimum or production change',
  },
}
fs.mkdirSync(root, { recursive: true })
const file = path.join(root, 'study-plan.json')
if (fs.existsSync(file) && JSON.stringify(read(file).manifest) !== JSON.stringify(manifest)) throw Error('研究方案改变')
if (!fs.existsSync(file)) write(file, { frozenAt: new Date().toISOString(), manifest })
if (sha(fs.readFileSync(path.join(manifest.parent, 'model.safetensors'))) !== manifest.parentWeightsHash) throw Error('共同父权重改变')
for (const arm of configurations.filter(a => a.name !== 'hrr')) {
  const dir = path.join(root, arm.name)
  fs.mkdirSync(dir, { recursive: true })
  const job = { ...arm, records: dataset.train, parent: manifest.parent, output: path.join(dir, 'model') }
  const jobFile = path.join(dir, 'job.json')
  if (fs.existsSync(jobFile) && fs.readFileSync(jobFile, 'utf8') !== JSON.stringify(job)) throw Error('任务改变：' + arm.name)
  fs.writeFileSync(jobFile, JSON.stringify(job))
}
const phase = process.argv[process.argv.indexOf('--phase') + 1]
if (phase === 'prepare') {
  console.log(JSON.stringify({ frozen: true, arms: arms.length, plannedContrasts: contrasts.length }))
} else if (phase === 'train') {
  const parity = read(path.join(root, 'parity-control/result.json'))
  if (parity.segments.length !== 11 || !parity.segments.every(r => r.parityVerified) || parity.onnxSHA256 !== read(path.join(previous, 'training-verification.json')).newOnnxSHA256) throw Error('基线复现未通过')
  const pending = configurations.filter(a => a.name !== 'hrr' && !fs.existsSync(path.join(root, a.name, 'result.json')))
  const active = new Map(), failures = []
  const python = path.join(LOCAL_TRAINING_DIR, 'python/python.exe')
  function start(arm) {
    const dir = path.join(root, arm.name), stream = fs.createWriteStream(path.join(dir, 'worker.log'), { flags: 'a' })
    const child = spawn(python, ['-I', '-B', worker, path.join(dir, 'job.json')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(stream, { end: false }); child.stderr.pipe(stream, { end: false })
    const promise = new Promise(resolve => {
      child.once('error', error => { failures.push({ arm: arm.name, error: error.message }); resolve() })
      child.once('close', code => { stream.end(); if (code !== 0) failures.push({ arm: arm.name, code }); console.log(JSON.stringify({ finished: arm.name, code })); resolve() })
      stream.once('error', error => { child.kill(); failures.push({ arm: arm.name, error: error.message }) })
    }).finally(() => active.delete(arm.name))
    active.set(arm.name, { arm, promise })
    console.log(JSON.stringify({ started: arm.name, active: active.size, freeGB: os.freemem() / 1e9 }))
  }
  while (pending.length || active.size) {
    let launched = false
    if (pending.length && active.size < 2 && ![...active.values()].some(v => v.arm.questionBatchSize === 2)) {
      const index = active.size ? pending.findIndex(a => a.questionBatchSize === 1) : 0
      if (index >= 0) {
        const arm = pending[index], required = arm.questionBatchSize === 2 ? 3.4e9 : 2.5e9
        if (os.freemem() >= required || active.size === 0) { pending.splice(index, 1); start(arm); launched = true }
      }
    }
    if (failures.length) break
    if (launched) await new Promise(resolve => setTimeout(resolve, 8000))
    else if (active.size) await Promise.race([...active.values()].map(v => v.promise).concat(new Promise(resolve => setTimeout(resolve, 10000))))
    else break
  }
  await Promise.all([...active.values()].map(v => v.promise))
  write(path.join(root, 'training-status.json'), { at: new Date().toISOString(), failures, pending: pending.map(a => a.name), completed: configurations.filter(a => a.name === 'hrr' || fs.existsSync(path.join(root, a.name, 'result.json'))).map(a => a.name) })
  if (failures.length || pending.length) throw Error('部分训练未完成，见 training-status.json')
} else if (phase === 'prepare-evaluation') {
  const config = read(path.join(previous, 'evaluation-config.json')), before = read(path.join(previous, 'manifest.json'))
  const models = [
    { name: 'legacy-reference', dir: config.models.find(m => m.name === 'legacy-full').dir, dimensions: 512 },
    ...configurations.map(arm => ({ name: arm.name, dimensions: 512, dir: arm.name === 'hrr' ? path.join(root, 'parity-control/model') : path.join(root, arm.name, 'model') })),
  ]
  for (const model of models) if (!fs.existsSync(path.join(model.dir, 'onnx/model_quantized.onnx'))) throw Error('模型未完成：' + model.name)
  fs.copyFileSync(path.join(previous, 'dataset.json'), path.join(root, 'dataset.json'))
  fs.copyFileSync(path.join(previous, 'heldout-questions.json'), path.join(root, 'heldout-questions.json'))
  const output = { ...config, models, questionsFile: path.join(root, 'heldout-questions.json'), datasetFile: path.join(root, 'dataset.json'),
    priorCaches: [{ dir: path.join(previous, 'cache'), model: config.judgeModel, judgmentCodeHash: before.protocol.judgmentCodeHash }, ...config.priorCaches],
    scope: manifest.protocol.limitations + '; thirteen predeclared ablation arms, no outcome-based arm selection' }
  write(path.join(root, 'evaluation-config.json'), output)
  for (const [target, source] of [['legacy-reference', 'legacy-full'], ['hrr', 'new-baseline-full']]) {
    const data = read(path.join(previous, source + '.json')); data.name = target; write(path.join(root, target + '.json'), data)
  }
  console.log(JSON.stringify({ evaluationModels: models.length }))
} else throw Error('--phase prepare|train|prepare-evaluation')
