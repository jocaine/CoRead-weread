/** 校验完成后的训练控制变量、状态延续对照、推理产物与配对统计。 */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const root = path.resolve('test/scratch/embedding-recipe-ablation')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
async function sha(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
const study = read(path.join(root, 'study-plan.json')).manifest
const original = read(path.join(previous, 'training-manifest.json'))
for (const [name, expected] of Object.entries(original.implementationHashes)) {
  assert.equal(await sha(path.resolve('agent/lib', name)), expected)
}
assert.equal(await sha(path.resolve('agent/scripts/embedding-recipe-ablation-worker.py')), study.workerHash)
assert.equal(await sha(path.resolve('agent/scripts/study-embedding-recipe.mjs')), study.orchestratorHash)
assert.equal(await sha(path.join(previous, 'dataset.json')), study.datasetHash)
assert.equal(await sha(path.join(study.parent, 'model.safetensors')), study.parentWeightsHash)
const dataset = read(path.join(previous, 'dataset.json')), allResults = {}
for (const arm of study.arms) {
  const dir = path.join(root, arm.name === 'hrr' ? 'parity-control' : arm.name)
  const job = read(path.join(dir, 'job.json')), result = read(path.join(dir, 'result.json'))
  for (const [key, value] of Object.entries(arm)) if (key !== 'name') assert.deepEqual(job[key], value)
  assert.deepEqual(job.records, dataset.train)
  assert.equal(job.parent, study.parent)
  assert.equal(result.questions, 646); assert.equal(result.candidateLabels, 4305)
  assert.equal(result.updates, arm.questionBatchSize === 2 ? 323 : 646)
  assert.equal(result.segments.length, 11)
  for (const [i, segment] of result.segments.entries()) {
    assert.equal(segment.questions, i === 10 ? 6 : 64)
    assert.equal(segment.updates, Math.ceil(segment.questions / arm.questionBatchSize))
    assert.equal(segment.usedLearningRates.length, segment.updates)
  }
  assert.equal(await sha(path.join(job.output, 'model.safetensors')), result.floatSHA256)
  assert.equal(await sha(path.join(job.output, 'onnx/model_quantized.onnx')), result.onnxSHA256)
  const model = read(path.join(root, arm.name + '.json'))
  assert.equal(model.artifacts['onnx/model_quantized.onnx'].sha256, result.onnxSHA256)
  allResults[arm.name] = result
}
for (const [carry, reset] of [['hcr','hrr'],['hcg','hrg'],['lcr','lrr'],['lcg','lrg']]) {
  assert.equal(allResults[carry].segments[0].floatSHA256, allResults[reset].segments[0].floatSHA256)
  assert.notEqual(allResults[carry].segments[1].floatSHA256, allResults[reset].segments[1].floatSHA256)
  assert.deepEqual(allResults[carry].segments.map(r => r.usedLearningRates), allResults[reset].segments.map(r => r.usedLearningRates))
}
const lrSum = result => result.segments.flatMap(s => s.usedLearningRates).reduce((s, x) => s+x, 0)
for (const name of ['hrg','hcr','hcg']) assert.ok(Math.abs(lrSum(allResults[name])-lrSum(allResults.hrr)) < 1e-14)
assert.ok(Math.abs(lrSum(allResults.constant_low) - 2*lrSum(allResults.lrr)) < 1e-14)
assert.equal(allResults.hrr.segments.every(r => r.parityVerified), true)
assert.equal(allResults.hrr.onnxSHA256, read(path.join(previous, 'training-verification.json')).newOnnxSHA256)
const report = read(path.join(root, 'recipe-ablation-results.json'))
const names = ['legacy-reference', ...study.arms.map(a => a.name)]
for (const name of names) {
  const model = read(path.join(root, name + '.json')), labels = read(path.join(root, name + '-judgments.json'))
  assert.equal(model.retrieval.length, 176)
  assert.equal(model.retrieval.every(r => r.points.length === 8 && !r.points.some(p => p.id === r.nodeId)), true)
  assert.equal(labels.length, 176)
  assert.equal(labels.every(r => r.status === 'valid' && r.decisions.length === 8), true)
  const count = labels.reduce((s, r) => s+r.decisions.filter(d => d.related).length, 0)
  assert.equal(count, report.arms[name].related)
}
for (const contrast of report.effects) {
  const direct = Object.entries(contrast.weights).reduce((s, [name, weight]) => s+weight*report.arms[name].rate, 0)
  assert.ok(Math.abs(direct-contrast.native.mean) < 1e-12)
  assert.ok(contrast.native.adjustedInterval[0] <= contrast.native.interval95[0])
  assert.ok(contrast.native.adjustedInterval[1] >= contrast.native.interval95[1])
}
const preserved = read(path.resolve('test/scratch/embedding-baseline-preservation.json'))
assert.equal(await sha(path.join(preserved.modelDir, 'model.safetensors')), preserved.files['model.safetensors'].sha256)
const completion = { at: new Date().toISOString(), status: 'complete', recipeArms: 13, referenceModels: 1, completeEvaluationBatches: names.length*176,
  plannedContrasts: study.contrasts.length, allTrainingInputsMatched: true, optimizerFirstSegmentControlsMatched: true,
  learningRateSumChecksPassed: true, allModelHashesMatched: true, legacyWeightsUnchanged: true, formalRecipeChanged: false }
fs.writeFileSync(path.join(root, 'completion.json'), JSON.stringify(completion, null, 2))
console.log(JSON.stringify(completion))
