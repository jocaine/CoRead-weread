/** 增量评估已完成的对照组。一次只运行一个判断进程，共用成功缓存，避免重复投票。 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = path.resolve('test/scratch/embedding-recipe-ablation')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const write = (f, value) => fs.writeFileSync(f, JSON.stringify(value, null, 2))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const plan = read(path.join(root, 'study-plan.json')).manifest
const originalConfig = read(path.join(previous, 'evaluation-config.json'))
const originalManifest = read(path.join(previous, 'manifest.json'))
const evaluator = fileURLToPath(new URL('./compare-embedding-models.mjs', import.meta.url))
fs.mkdirSync(path.join(root, 'cache'), { recursive: true })
const stateFile = path.join(root, 'evaluation-status.json')
const state = fs.existsSync(stateFile) ? read(stateFile) : { completed: [], error: null }
const sources = [{ target: 'legacy-reference', source: 'legacy-full' }, { target: 'hrr', source: 'new-baseline-full' }]
function run(args, log) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(log, { flags: 'a' })
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(output, { end: false }); child.stderr.pipe(output, { end: false })
    output.on('error', error => { child.kill(); reject(error) })
    child.once('error', error => { output.end(); reject(error) })
    child.once('close', code => { output.end(); code === 0 ? resolve() : reject(Error('评估进程退出：' + code + '，见 ' + log)) })
  })
}
while (!fs.existsSync(path.join(root, 'parity-control/result.json'))) await new Promise(resolve => setTimeout(resolve, 10000))
const parity = read(path.join(root, 'parity-control/result.json'))
if (!parity.segments.every(r => r.parityVerified) || parity.onnxSHA256 !== read(path.join(previous, 'training-verification.json')).newOnnxSHA256) throw Error('基线复现失败')
for (const { target, source } of sources) {
  const model = read(path.join(previous, source + '.json')); model.name = target
  write(path.join(root, target + '.json'), model)
  const judgments = read(path.join(previous, source + '-judgments.json'))
  if (judgments.length !== 176 || judgments.some(r => r.status !== 'valid')) throw Error('参考组判断不完整')
  write(path.join(root, target + '-judgments.json'), judgments)
  if (!state.completed.includes(target)) state.completed.push(target)
}
write(stateFile, state)
const arms = plan.arms.filter(a => a.name !== 'hrr')
try {
  while (state.completed.length < plan.arms.length + 1) {
    const arm = arms.find(a => !state.completed.includes(a.name) && fs.existsSync(path.join(root, a.name, 'result.json')))
    if (!arm) {
      const trainStatus = path.join(root, 'training-status.json')
      if (fs.existsSync(trainStatus) && read(trainStatus).failures.length) throw Error('训练组失败，暂停等待，见 training-status.json')
      await new Promise(resolve => setTimeout(resolve, 10000))
      continue
    }
    const dir = path.join(root, 'evaluations', arm.name)
    fs.mkdirSync(dir, { recursive: true })
    const config = { ...originalConfig, models: [{ name: arm.name, dimensions: 512, dir: path.join(root, arm.name, 'model') }],
      priorCaches: [
        { dir: path.join(root, 'cache'), model: originalConfig.judgeModel, judgmentCodeHash: originalManifest.protocol.judgmentCodeHash },
        { dir: path.join(previous, 'cache'), model: originalConfig.judgeModel, judgmentCodeHash: originalManifest.protocol.judgmentCodeHash },
        ...originalConfig.priorCaches,
      ], scope: plan.protocol.limitations + '; incremental single-arm evaluation, no repeated successful judgments' }
    const configFile = path.join(dir, 'config.json')
    if (fs.existsSync(configFile) && JSON.stringify(read(configFile)) !== JSON.stringify(config)) throw Error('评估配置改变')
    write(configFile, config)
    console.log(JSON.stringify({ evaluating: arm.name, completed: state.completed.length, total: plan.arms.length + 1 }))
    for (const phase of ['offline', 'judge']) await run([evaluator, '--out', dir, '--config', configFile, '--phase', phase], path.join(dir, phase + '.log'))
    const summary = read(path.join(dir, 'judgment-summary.json'))
    const result = summary.summaries[arm.name]
    if (!result?.complete) throw Error('判断不完整：' + arm.name + ' ' + JSON.stringify({ stopped: summary.stopped, reason: summary.reason, ...result }))
    const protocol = read(path.join(dir, 'manifest.json')).protocol
    if (protocol.evaluatorHash !== sha(fs.readFileSync(evaluator)) || protocol.judgmentCodeHash !== originalManifest.protocol.judgmentCodeHash) throw Error('评估实现改变')
    for (const file of fs.readdirSync(path.join(dir, 'cache')).filter(f => /^[a-f0-9]{64}\.json$/.test(f))) {
      const source = path.join(dir, 'cache', file), target = path.join(root, 'cache', file)
      if (fs.existsSync(target)) { if (sha(fs.readFileSync(source)) !== sha(fs.readFileSync(target))) throw Error('相同提示有不同成功缓存') }
      else fs.copyFileSync(source, target)
    }
    for (const suffix of ['.json', '-judgments.json']) fs.copyFileSync(path.join(dir, arm.name + suffix), path.join(root, arm.name + suffix))
    state.completed.push(arm.name)
    state.last = { name: arm.name, rate: result.rate, calls: summary.calls, reused: summary.reused }
    state.error = null
    write(stateFile, state)
    console.log(JSON.stringify({ evaluated: arm.name, ...state.last }))
  }
  state.finishedAt = new Date().toISOString()
  write(stateFile, state)
} catch (error) {
  state.error = { at: new Date().toISOString(), message: error.message }
  write(stateFile, state)
  throw error
}
