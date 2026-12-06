/** 恒定学习率独立选参；冻结验证/检查职责，不修改正式配方。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'
const root = path.resolve('test/scratch/embedding-constant-lr')
const replay = path.resolve('test/scratch/embedding-online-replay')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const sha = x => createHash('sha256').update(x).digest('hex')
const hash = f => sha(fs.readFileSync(f))
const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2))
const freeze = (f, x) => { if (fs.existsSync(f) && JSON.stringify(read(f)) !== JSON.stringify(x)) throw Error('Frozen input changed: ' + f); if (!fs.existsSync(f)) write(f, x) }
const wait = () => new Promise(r => setTimeout(r, 10000))
const phase = process.argv[process.argv.indexOf('--phase') + 1]
const seeds = [42, 2026], rates = [2.5e-6, 5e-6, 1e-5, 2e-5, 4e-5, 8e-5]
const nameOf = (rate, seed) => 'lr' + rate.toExponential().replace('+', '') + '-s' + seed
fs.mkdirSync(root, { recursive: true })
const previous = read(path.join(replay, 'plan.json')), original = read(path.join(replay, 'dataset.json'))
const held = read('test/scratch/full-baseline-comparison/dataset.json').test
const dataset = { train: original.train, validation: original.test, test: held, pending: original.pending }
const norm = s => s.replace(/\s+/gu, '')
const partitions = ['train', 'validation', 'test']
for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
  const ids = new Set(dataset[partitions[i]].map(r => r.nodeId)), texts = new Set(dataset[partitions[i]].map(r => norm(r.question)))
  if (dataset[partitions[j]].some(r => ids.has(r.nodeId) || texts.has(norm(r.question)))) throw Error('Split leakage')
}
const worker = path.resolve('agent/scripts/embedding-constant-lr-worker.py')
const base = { ...previous.arms.find(a => a.name === 'constant-low').recipe, optimizerPolicy: 'reset', schedulePolicy: 'constant' }
const plan = { seeds, rates, parent: previous.parent, parentHash: previous.parentHash, recipe: base,
  datasetHash: sha(JSON.stringify(dataset)), workerHash: hash(worker), scriptHash: hash(fileURLToPath(import.meta.url)),
  coreHashes: previous.codeHashes, graphFile: read(path.join(replay, 'evaluation-config.json')).graphFile,
  graphHash: hash(read(path.join(replay, 'evaluation-config.json')).graphFile),
  training: 'same512 questions, 8x64, generic parent, fresh Adam and seed per round, fixed feedback; final-only export after float parity against both previous seeds',
  rangeReason: 'geometric factor2 grid; previous constant5e-6 reference, half below, up to8e-5 covering earlier decayed peak4e-5 and its mean-scale counterpart; not universal optimal range',
  selection: 'highest mean validation native top8 across two seeds; exact tie lower rate; frozen labels sensitivity; no test inspection until choice frozen; boundary winner reported as range-limited',
  inference: 'node bootstrap20000 seed541 conditional on two seeds; five validation contrasts vs5e-6 Bonferroni; test two comparisons winner-vs5e-6 and winner-vs-current Bonferroni',
  limitations: 'historical reused corpus, validation140 from prior replay and test176 from prior studies; segregated for this search, not new external confirmation; no closed-loop regeneration',
}
freeze(path.join(root, 'plan.json'), plan)
freeze(path.join(root, 'dataset.json'), dataset)
for (const split of ['validation', 'test']) {
  freeze(path.join(root, split + '-questions.json'), dataset[split].map(({ source, nodeId, question, trainingQuery }) => ({ source, nodeId, question, trainingQuery })))
  freeze(path.join(root, split + '-dataset.json'), { train: dataset.train, validation: [], test: dataset[split] })
}
if (hash(path.join(plan.parent, 'model.safetensors')) !== plan.parentHash) throw Error('Generic parent changed')
for (const [f, digest] of Object.entries(plan.coreHashes)) if (hash(path.join('agent/lib', f)) !== digest) throw Error('Core changed: ' + f)
for (const seed of seeds) for (const rate of rates) {
  const dir = path.join(root, nameOf(rate, seed))
  fs.mkdirSync(dir, { recursive: true })
  const control = read(path.join(replay, 'constant-low-' + seed, 'training-report.json'))
  freeze(path.join(dir, 'job.json'), { ...base, name: nameOf(rate, seed), learningRate: rate, seed, records: dataset.train, parent: plan.parent, output: path.join(dir, 'model'),
    ...(rate === 5e-6 ? { parityHashes: Object.fromEntries(control.rounds.map(r => [r.round, r.floatHash])), parityOnnxHash: control.rounds.at(-1).onnxHash } : {}) })
}
function run(command, args, log) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(log, { flags: 'a' }), child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(out, { end: false }); child.stderr.pipe(out, { end: false })
    out.once('error', e => { child.kill(); reject(e) }); child.once('error', e => { out.end(); reject(e) })
    child.once('close', code => { out.end(); code === 0 ? resolve() : reject(Error('Process exited ' + code + ': ' + log)) })
  })
}
const evaluator = path.resolve('agent/scripts/compare-embedding-models.mjs')
const referenceConfig = read(path.join(replay, 'evaluation-config.json'))
const cache = path.join(root, 'cache'); fs.mkdirSync(cache, { recursive: true })
async function evaluate(split, models) {
  const dir = path.join(root, split, models[0].name)
  fs.mkdirSync(dir, { recursive: true })
  const config = { ...referenceConfig, models, questionsFile: path.join(root, split + '-questions.json'), datasetFile: path.join(root, split + '-dataset.json'),
    priorCaches: [{ dir: cache, model: referenceConfig.judgeModel, judgmentCodeHash: hash('agent/lib/embedding-feedback.js') }, { dir: path.join(replay, 'cache'), model: referenceConfig.judgeModel, judgmentCodeHash: hash('agent/lib/embedding-feedback.js') }, ...referenceConfig.priorCaches], scope: plan.limitations + '; ' + split }
  freeze(path.join(dir, 'config.json'), config)
  const summaryFile = path.join(dir, 'judgment-summary.json')
  if (!fs.existsSync(summaryFile) || !read(summaryFile).summaries[models[0].name]?.complete) {
    for (const stage of ['offline', 'judge']) await run(process.execPath, [evaluator, '--out', dir, '--config', path.join(dir, 'config.json'), '--phase', stage], path.join(dir, stage + '.log'))
  }
  const summary = read(summaryFile)
  if (!summary.summaries[models[0].name].complete) throw Error('Incomplete LLM judgments: ' + JSON.stringify(summary))
  for (const file of fs.readdirSync(path.join(dir, 'cache'))) {
    const from = path.join(dir, 'cache', file), to = path.join(cache, file)
    if (fs.existsSync(to)) { if (hash(from) !== hash(to)) throw Error('Cache conflict') } else fs.copyFileSync(from, to)
  }
  console.log(JSON.stringify({ evaluated: split, ...summary.summaries[models[0].name], model: models[0].name, calls: summary.calls, reused: summary.reused }))
  return read(path.join(dir, models[0].name + '-judgments.json'))
}
const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length
function summarize(rows, comparisons, family) {
  const groups = [...new Set(rows.map(r => r.nodeId))].map(id => rows.filter(r => r.nodeId === id))
  let rng = 541
  const random = () => { rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0; return rng / 4294967296 }
  const samples = comparisons.map(() => ({ native: [], frozen: [] }))
  const sums = groups.map(g => ({ count: g.length, native: comparisons.map(c => g.reduce((s, r) => s + r.native[c.after] - r.native[c.before], 0)), frozen: comparisons.map(c => g.reduce((s, r) => s + r.frozen[c.after] - r.frozen[c.before], 0)) }))
  for (let k = 0; k < 20000; k++) {
    let count = 0; const v = { native: comparisons.map(() => 0), frozen: comparisons.map(() => 0) }
    for (const _ of groups) { const g = sums[Math.floor(random() * sums.length)]; count += g.count; for (const t of ['native', 'frozen']) comparisons.forEach((_, i) => { v[t][i] += g[t][i] }) }
    for (const t of ['native', 'frozen']) comparisons.forEach((_, i) => samples[i][t].push(v[t][i] / count))
  }
  return comparisons.map((c, i) => ({ ...c, ...Object.fromEntries(['native', 'frozen'].map(t => {
    const a = samples[i][t].sort((a, b) => a - b), alpha = .05 / family
    return [t, { mean: mean(rows.map(r => r[t][c.after] - r[t][c.before])), interval95: [a[500], a[19499]], adjustedInterval: [a[Math.floor(20000 * alpha / 2)], a[Math.ceil(20000 * (1 - alpha / 2)) - 1]] }]
  })) }))
}
function paired(split, labels, priority, identities) {
  return dataset[split].map(q => {
    const answers = Object.fromEntries(priority.map(n => [n, labels[n].find(j => j.source === q.source)])), fixed = new Map()
    for (const n of priority) { const a = answers[n]; if (!a || a.status !== 'valid' || a.nodeId !== q.nodeId || a.decisions.length !== 8) throw Error('Invalid paired labels'); for (const d of a.decisions) if (!fixed.has(d.id)) fixed.set(d.id, d.related) }
    const score = (n, frozen) => answers[n].decisions.filter(d => frozen ? fixed.get(d.id) : d.related).length / 8
    return { source: q.source, nodeId: q.nodeId, native: Object.fromEntries(Object.entries(identities).map(([key, names]) => [key, mean(names.map(n => score(n, false)))])), frozen: Object.fromEntries(Object.entries(identities).map(([key, names]) => [key, mean(names.map(n => score(n, true)))])) }
  })
}
if (phase === 'prepare') console.log(JSON.stringify({ rates, seeds, train: dataset.train.length, validation: dataset.validation.length, test: dataset.test.length }))
else if (phase === 'train') {
  const selectedSeed = Number(process.argv[process.argv.indexOf('--seed') + 1]); if (!seeds.includes(selectedSeed)) throw Error('Use --seed42 or2026')
  for (const rate of [5e-6, ...rates.filter(r => r !== 5e-6)]) {
    const dir = path.join(root, nameOf(rate, selectedSeed))
    if (!fs.existsSync(path.join(dir, 'result.json'))) await run(path.join(LOCAL_TRAINING_DIR, 'python/python.exe'), ['-I', '-B', worker, path.join(dir, 'job.json')], path.join(dir, 'worker.log'))
    const result = read(path.join(dir, 'result.json'))
    if (result.questions !== 512 || result.updates !== 512 || result.segments.length !== 8) throw Error('Incorrect training result')
    if (rate === 5e-6 && result.segments.some(r => !r.parityVerified)) throw Error('Parity not verified')
    console.log(JSON.stringify({ trained: nameOf(rate, selectedSeed), seconds: result.seconds }))
  }
} else if (phase === 'evaluate') {
  const labels = {}, completed = new Set(), order = [5e-6, ...rates.filter(r => r !== 5e-6)]
  while (completed.size < rates.length * seeds.length) {
    let progressed = false
    for (const rate of order) for (const seed of seeds) {
      const name = nameOf(rate, seed), dir = path.join(root, name), resultFile = path.join(dir, 'result.json')
      if (completed.has(name) || !fs.existsSync(resultFile)) continue
      const result = read(resultFile)
      if (hash(path.join(dir, 'model/onnx/model_quantized.onnx')) !== result.onnxSHA256) throw Error('Inference model changed')
      labels[name] = await evaluate('validation', [{ name, dir: path.join(dir, 'model'), dimensions: 512 }])
      completed.add(name); progressed = true
      write(path.join(root, 'evaluation-status.json'), { completed: [...completed] })
    }
    if (!progressed) await wait()
  }
  const identities = Object.fromEntries(rates.map(rate => [String(rate), seeds.map(s => nameOf(rate, s))]))
  const priority = order.flatMap(rate => seeds.map(seed => nameOf(rate, seed)))
  const rows = paired('validation', labels, priority, identities)
  const scores = rates.map(rate => ({ rate, native: mean(rows.map(r => r.native[rate])), frozen: mean(rows.map(r => r.frozen[rate])), seeds: Object.fromEntries(seeds.map(seed => [seed, mean(labels[nameOf(rate, seed)].map(r => r.decisions.filter(d => d.related).length / 8))])) }))
  const selected = [...scores].sort((a, b) => b.native - a.native || a.rate - b.rate)[0].rate
  const selection = { selected, boundary: selected === rates[0] || selected === rates.at(-1), scores, rule: plan.selection,
    comparisons: summarize(rows, rates.filter(r => r !== 5e-6).map(rate => ({ after: String(rate), before: String(5e-6) })), 5) }
  freeze(path.join(root, 'selection.json'), selection)
  console.log(JSON.stringify({ selection }))
  // Only after selection is frozen do we access test retrieval/judgments.
  const testLabels = {}, testIdentities = {}, testPriority = []
  for (const kind of ['baseline', 'winner', 'current']) {
    testIdentities[kind] = []
    for (const seed of seeds) {
      const rate = kind === 'baseline' ? 5e-6 : selected
      const name = kind === 'current' ? 'current-' + seed : nameOf(rate, seed)
      const dir = kind === 'current' ? read(path.join(replay, name, 'training-report.json')).finalModel : path.join(root, name, 'model')
      testIdentities[kind].push(name)
      if (!testLabels[name]) { testLabels[name] = await evaluate('test', [{ name, dir, dimensions: 512 }]); testPriority.push(name) }
    }
  }
  const testRows = paired('test', testLabels, testPriority, testIdentities)
  const results = { at: new Date().toISOString(), planHash: hash(path.join(root, 'plan.json')), selection,
    testScores: Object.fromEntries(Object.keys(testIdentities).map(k => [k, { native: mean(testRows.map(r => r.native[k])), frozen: mean(testRows.map(r => r.frozen[k])) }])),
    testComparisons: summarize(testRows, ['baseline', 'current'].map(before => ({ after: 'winner', before })), 2),
    validationRows: rows, testRows, limitations: plan.limitations }
  write(path.join(root, 'results.json'), results)
  for (const seed of seeds) for (const rate of rates) {
    const dir = path.join(root, nameOf(rate, seed)), result = read(path.join(dir, 'result.json'))
    if (result.floatSHA256 !== hash(path.join(dir, 'model/model.safetensors')) || result.onnxSHA256 !== hash(path.join(dir, 'model/onnx/model_quantized.onnx'))) throw Error('Final weight changed')
    const job = read(path.join(dir, 'job.json'))
    if (JSON.stringify(job.records) !== JSON.stringify(dataset.train) || result.candidateLabels !== 3450 || result.segments.some(r => r.questions !== 64 || r.usedLearningRates.some(lr => lr !== rate))) throw Error('Training control failed')
  }
  write(path.join(root, 'completion.json'), { at: new Date().toISOString(), status: 'complete', models: 12, paritySeeds: seeds, selected, productionChanged: false })
  console.log(JSON.stringify({ done: true, selected, testScores: results.testScores, testComparisons: results.testComparisons }))
} else throw Error('--phase prepare|train|evaluate')
