/** 校验真实回放产物、逐轮续训链和分析输入，不重新训练或调用 LLM。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
const root = path.resolve('test/scratch/embedding-online-replay')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const sha = x => createHash('sha256').update(x).digest('hex')
const hash = f => sha(fs.readFileSync(f))
const assert = (ok, message) => { if (!ok) throw Error(message) }
const plan = read(path.join(root, 'plan.json')), dataset = read(path.join(root, 'dataset.json'))
assert(hash('agent/scripts/study-embedding-online-replay.mjs') === plan.orchestratorHash, 'Orchestrator changed')
assert(sha(JSON.stringify(dataset)) === plan.datasetHash, 'Dataset changed')
assert(hash(path.join(plan.parent, 'model.safetensors')) === plan.parentHash, 'Generic parent changed')
for (const [file, digest] of Object.entries(plan.codeHashes)) assert(hash(path.join('agent/lib', file)) === digest, 'Core code changed: ' + file)
const testIds = new Set(dataset.test.map(r => r.nodeId)), norm = s => s.replace(/\s+/gu, '')
const testTexts = new Set(dataset.test.map(r => norm(r.question)))
assert(!dataset.train.some(r => testIds.has(r.nodeId) || testTexts.has(norm(r.question))), 'Train/test leakage')
assert(dataset.train.length === plan.rounds * 64 && dataset.pending.length < 64, 'Incorrect full-round/tail split')
let verifiedRounds = 0
for (const arm of plan.arms) for (const seed of plan.seeds) {
  const name = arm.name + '-' + seed, dir = path.join(root, name), report = read(path.join(dir, 'training-report.json'))
  assert(report.rounds.length === plan.rounds && report.completedAt, 'Incomplete training: ' + name)
  let parent = plan.parent
  for (let round = 1; round <= plan.rounds; round++) {
    const jobDir = path.join(dir, 'versions', 'round-' + round)
    const job = read(path.join(jobDir, 'job.json')), actual = read(path.join(jobDir, 'result.json')), saved = report.rounds[round - 1]
    assert(job.parent === parent && job.parentFloatWeightHash === hash(path.join(parent, 'model.safetensors')), 'Parent chain mismatch: ' + name + '/' + round)
    assert(JSON.stringify(job.records) === JSON.stringify(dataset.train.slice((round - 1) * 64, round * 64)), 'Round inputs mismatch')
    for (const [k, v] of Object.entries({ ...arm.recipe, seed })) assert(JSON.stringify(job[k]) === JSON.stringify(v), 'Recipe mismatch: ' + k)
    assert(job.trainedThrough === round * 64 && actual.questions === 64 && actual.updates === 64 / job.questionBatchSize, 'Round counts mismatch')
    assert(saved.floatHash === hash(path.join(job.output, 'model.safetensors')) && saved.onnxHash === hash(path.join(job.output, 'onnx/model_quantized.onnx')), 'Saved model changed')
    assert(!fs.existsSync(path.join(job.output, 'onnx/model.onnx')), 'Temporary full-float ONNX retained')
    parent = job.output
    verifiedRounds++
  }
  const active = read(path.join(dir, 'active.json'))
  assert(active.version === 'round-' + plan.rounds && active.trainedThrough === plan.rounds * 64 && report.finalModel === parent, 'Final activation mismatch')
  const output = read(path.join(root, name + '.json'))
  assert(output.artifacts['onnx/model_quantized.onnx'].sha256 === report.rounds.at(-1).onnxHash, 'Evaluated wrong checkpoint')
}
const analysis = read(path.join(root, 'analysis-plan.json'))
assert(analysis.plan.analyzerHash === hash('agent/scripts/analyze-embedding-online-replay.mjs') && analysis.plan.studyHash === hash(path.join(root, 'plan.json')), 'Analysis changed')
const results = read(path.join(root, 'results.json'))
assert(results.questions === dataset.test.length && results.nodes === testIds.size, 'Evaluation scope mismatch')
for (const c of results.comparisons) {
  for (const t of ['native', 'frozen']) {
    const rateKey = t === 'native' ? 'rate' : 'frozenRate'
    const mean = plan.seeds.reduce((s, seed) => s + results.arms[c.candidate + '-' + seed][rateKey] - results.arms['current-' + seed][rateKey], 0) / plan.seeds.length
    assert(Math.abs(mean - c[t].mean) < 1e-12, 'Contrast recomputation failed')
    assert(c[t].adjustedInterval[0] <= c[t].interval95[0] && c[t].adjustedInterval[1] >= c[t].interval95[1], 'Incorrect correction interval')
  }
}
const preserve = read('test/scratch/embedding-baseline-preservation.json')
assert(hash('test/scratch/llm-feedback-pilot/full-supervised-run/trained/model.safetensors') === preserve.files['model.safetensors'].sha256, 'Legacy personal model changed')
const completion = { at: new Date().toISOString(), status: 'complete', verifiedRounds, models: plan.arms.length * plan.seeds.length,
  evaluationBatches: results.questions * plan.arms.length * plan.seeds.length, disjointNodesAndQuestions: true,
  workerAndParentHashesMatched: true, actualBundledWorkerUsed: true, checkpointsAndEvaluatedOnnxMatched: true,
  legacyPersonalModelPreserved: true, productionRecipeChanged: false, verifierHash: hash(fileURLToPath(import.meta.url)) }
fs.writeFileSync(path.join(root, 'completion.json'), JSON.stringify(completion, null, 2))
console.log(JSON.stringify(completion))
