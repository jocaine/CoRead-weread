/** 每份最终模型完成后即评估，单一 LLM 进程复用成功缓存，不挑中间检查点。 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
const root = path.resolve('test/scratch/embedding-online-replay')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2))
const hash = f => createHash('sha256').update(fs.readFileSync(f)).digest('hex')
const plan = read(path.join(root, 'plan.json'))
const before = path.resolve('test/scratch/full-baseline-comparison')
const base = read(path.join(before, 'evaluation-config.json'))
const codeHash = hash('agent/lib/embedding-feedback.js')
const evaluator = fileURLToPath(new URL('./compare-embedding-models.mjs', import.meta.url))
const names = plan.seeds.flatMap(seed => plan.arms.map(a => a.name + '-' + seed))
const statusFile = path.join(root, 'evaluation-status.json')
const state = fs.existsSync(statusFile) ? read(statusFile) : { completed: [], error: null }
if (state.error) { (state.errors ??= []).push(state.error); state.error = null; write(statusFile, state) }
fs.mkdirSync(path.join(root, 'cache'), { recursive: true })
function run(args, file) {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(file, { flags: 'a' })
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(stream, { end: false }); child.stderr.pipe(stream, { end: false })
    stream.once('error', e => { child.kill(); reject(e) })
    child.once('error', e => { stream.end(); reject(e) })
    child.once('close', code => { stream.end(); code === 0 ? resolve() : reject(Error('Evaluation exited ' + code + ': ' + file)) })
  })
}
try {
  while (state.completed.length < names.length) {
    const name = names.find(n => {
      const report = path.join(root, n, 'training-report.json')
      return !state.completed.includes(n) && fs.existsSync(report) && Boolean(read(report).completedAt)
    })
    if (!name) { await new Promise(resolve => setTimeout(resolve, 10000)); continue }
    const report = read(path.join(root, name, 'training-report.json'))
    if (report.rounds.length !== plan.rounds) throw Error('Incorrect round count')
    const dir = path.join(root, 'evaluations', name, 'complete-input')
    fs.mkdirSync(dir, { recursive: true })
    const config = { ...base, models: [{ name, dir: report.finalModel, dimensions: 512 }],
      questionsFile: path.join(root, 'heldout-questions.json'), datasetFile: path.join(root, 'dataset.json'),
      priorCaches: [
        { dir: path.join(root, 'cache'), model: base.judgeModel, judgmentCodeHash: codeHash },
        { dir: path.resolve('test/scratch/embedding-recipe-ablation/cache'), model: base.judgeModel, judgmentCodeHash: codeHash },
        { dir: path.join(before, 'cache'), model: base.judgeModel, judgmentCodeHash: codeHash },
        ...base.priorCaches,
      ], scope: plan.scope + '; only final full-round models, incremental evaluation' }
    const configFile = path.join(dir, 'config.json')
    if (fs.existsSync(configFile) && JSON.stringify(read(configFile)) !== JSON.stringify(config)) throw Error('Evaluation input changed')
    write(configFile, config)
    console.log(JSON.stringify({ evaluating: name, completed: state.completed.length, total: names.length }))
    for (const phase of ['offline', 'judge']) await run([evaluator, '--out', dir, '--config', configFile, '--phase', phase], path.join(dir, phase + '.log'))
    const summary = read(path.join(dir, 'judgment-summary.json')), result = summary.summaries[name]
    if (!result.complete) throw Error('Judgment incomplete: ' + JSON.stringify({ name, reason: summary.reason, ...result }))
    const manifest = read(path.join(dir, 'manifest.json'))
    if (manifest.protocol.judgmentCodeHash !== codeHash || manifest.protocol.evaluatorHash !== hash(evaluator)) throw Error('Evaluation code changed')
    for (const file of fs.readdirSync(path.join(dir, 'cache')).filter(f => /^[a-f0-9]{64}\.json$/.test(f))) {
      const source = path.join(dir, 'cache', file), target = path.join(root, 'cache', file)
      if (fs.existsSync(target)) { if (hash(source) !== hash(target)) throw Error('Successful cache conflict') }
      else fs.copyFileSync(source, target)
    }
    for (const suffix of ['.json', '-judgments.json']) fs.copyFileSync(path.join(dir, name + suffix), path.join(root, name + suffix))
    state.completed.push(name)
    state.error = null
    state.last = { name, calls: summary.calls, reused: summary.reused, rate: result.rate }
    write(statusFile, state)
    console.log(JSON.stringify({ evaluated: name, ...state.last }))
  }
  state.finishedAt = new Date().toISOString()
  write(statusFile, state)
} catch (error) {
  state.error = { at: new Date().toISOString(), message: error.message }
  write(statusFile, state)
  throw error
}
