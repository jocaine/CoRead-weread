/** 开发用真实进程分批回放；不修改用户数据、正式参数或发行包。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runTrainingWorker } from '../lib/embedding-training.js'
import { createLocalGraphEmbedding } from '../lib/local-embedding.js'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'
import { EMBEDDING_TRAINING_RECIPE } from '../lib/embedding-training-recipe.js'

const root = path.resolve('test/scratch/embedding-online-replay')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const phase = process.argv[process.argv.indexOf('--phase') + 1]
const seedPosition = process.argv.indexOf('--seed')
const selectedSeed = seedPosition < 0 ? null : Number(process.argv[seedPosition + 1])
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const sha = x => createHash('sha256').update(x).digest('hex')
const hashFile = f => sha(fs.readFileSync(f))
const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2))
const freeze = (f, x) => {
  if (fs.existsSync(f) && JSON.stringify(read(f)) !== JSON.stringify(x)) throw Error('Frozen input changed: ' + f)
  if (!fs.existsSync(f)) write(f, x)
}
fs.mkdirSync(root, { recursive: true })
const original = read(path.join(previous, 'dataset.json'))
const contexts = read('test/scratch/llm-feedback-pilot/full-supervised-run/contexts.json')
const norm = t => t.replace(/\s+/gu, '')
const trainIds = [...new Set(original.train.map(r => r.nodeId))]
const heldIds = new Set(trainIds.sort((a, b) => sha('online-replay-v1:' + a).localeCompare(sha('online-replay-v1:' + b))).slice(0, Math.floor(trainIds.length / 5)))
const questions = contexts.filter(r => r.split === 'train' && heldIds.has(r.nodeId)).map(({ source, nodeId, question }) => ({ source, nodeId, question, trainingQuery: question }))
const heldTexts = new Set(questions.map(q => norm(q.question)))
const available = original.train.filter(r => !heldIds.has(r.nodeId) && !heldTexts.has(norm(r.question)))
const rounds = Math.floor(available.length / 64)
// Secondary fixed-pool ranking needs historical points. Zero-candidate questions keep an empty array.
const historicalRows = new Map(original.train.map(r => [r.source, r]))
const checkRows = questions.map(q => ({ ...q, points: historicalRows.get(q.source)?.points || [] }))
const dataset = { train: available.slice(0, rounds * 64), validation: [], test: checkRows, pending: available.slice(rounds * 64) }
const parent = path.join(LOCAL_TRAINING_DIR, 'model')
const arms = [
  { name: 'current', recipe: { ...EMBEDDING_TRAINING_RECIPE } },
  { name: 'constant-low', recipe: { ...EMBEDDING_TRAINING_RECIPE, id: 'study-constant-low', learningRate: 5e-6, scheduler: 'constant', warmupRatio: 0 } },
  { name: 'legacy-online', recipe: { ...EMBEDDING_TRAINING_RECIPE, id: 'study-legacy-online', loss: 'legacy-cosine', learningRate: 5e-6, questionBatchSize: 2, scheduler: 'constant', warmupRatio: 0, weightDecay: .01 } },
]
const seeds = [42, 2026]
const plan = {
  datasetHash: sha(JSON.stringify(dataset)), parent, parentHash: hashFile(path.join(parent, 'model.safetensors')),
  graphHash: hashFile('data/profile/knowledge-graph.json'), archivedGraphHash: hashFile('test/scratch/llm-feedback-pilot/full-supervised-run/graph.json'),
  codeHashes: Object.fromEntries(['embedding-train.py', 'embedding-train-loss.py', 'embedding-training.js', 'local-embedding.js', 'embedding-training-recipe.json'].map(f => [f, hashFile(path.resolve('agent/lib', f))])),
  orchestratorHash: hashFile(fileURLToPath(import.meta.url)),
  arms, seeds, batchQuestions: 64, rounds, trainedQuestions: dataset.train.length, pendingQuestions: dataset.pending.length,
  checkQuestions: questions.length, checkNodes: heldIds.size,
  contrasts: ['constant-low minus current', 'legacy-online minus current'],
  primary: 'mean across both predeclared seeds of paired top8 native direct-relevance rate; Bonferroni 95% family across two contrasts, node bootstrap 20000 draws seed541',
  sensitivity: 'one label per question/node; priority current-42,current-2026,constant-low-42,constant-low-2026,legacy-online-42,legacy-online-2026',
  decision: 'replacement supported only if both seeds improve natively and native plus frozen seed-average corrected intervals exceed zero; this historical repartition is not fresh external validation',
  scope: 'fixed historical feedback replay, not closed-loop candidate regeneration; generic parent, disjoint source nodes and query texts, new node partition from former training nodes; corpus and recipe choices already studied; two seeds measure sensitivity, not population of seeds',
  runtime: 'each full64 round uses actual bundled CPU worker in a new process; activation/load check in scratch, dispose and recreate embedding before next round; fresh optimizer; tail waits; all final models retained; no production changes',
}
freeze(path.join(root, 'plan.json'), plan)
freeze(path.join(root, 'dataset.json'), dataset)
freeze(path.join(root, 'heldout-questions.json'), questions)
if (dataset.train.some(r => heldIds.has(r.nodeId) || heldTexts.has(norm(r.question)))) throw Error('Leakage')
if (!rounds || !questions.length) throw Error('Empty partition')
if (phase === 'prepare') console.log(JSON.stringify({ rounds, train: dataset.train.length, pending: dataset.pending.length, test: questions.length, testNodes: heldIds.size, seeds, arms: arms.map(a => a.name) }))
else if (phase === 'train') {
  // Each seed is sequential; two seed coordinators may run together. Timings are descriptive.
  if (selectedSeed !== null && !seeds.includes(selectedSeed)) throw Error('Seed was not predeclared')
  for (const seed of seeds.filter(s => selectedSeed === null || selectedSeed === s)) for (const arm of arms) {
    const name = arm.name + '-' + seed, dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    const reportFile = path.join(dir, 'training-report.json')
    const report = fs.existsSync(reportFile) ? read(reportFile) : { name, seed, rounds: [] }
    let expectedParent = parent
    for (let round = 1; round <= rounds; round++) {
      const version = 'round-' + round, jobDir = path.join(dir, 'versions', version)
      fs.mkdirSync(jobDir, { recursive: true })
      const embedding = createLocalGraphEmbedding({ trainingDir: dir, checkpointDir: parent })
      const alreadyActive = embedding.trainedThrough >= round * 64
      if (!alreadyActive && path.resolve(embedding.checkpointDir) !== path.resolve(expectedParent)) throw Error('Restart loaded wrong checkpoint')
      const job = { ...arm.recipe, seed, parent: expectedParent, parentFloatWeightHash: hashFile(path.join(expectedParent, 'model.safetensors')),
        records: dataset.train.slice((round - 1) * 64, round * 64), trainedThrough: round * 64, output: path.join(jobDir, 'model') }
      freeze(path.join(jobDir, 'job.json'), job)
      if (!fs.existsSync(path.join(jobDir, 'result.json'))) await runTrainingWorker(path.join(jobDir, 'job.json'))
      if (!alreadyActive) await embedding.activate({ version, trainedThrough: round * 64, recipeId: job.id, recipeHash: sha(JSON.stringify(arm.recipe)) })
      embedding.dispose()
      const restarted = createLocalGraphEmbedding({ trainingDir: dir, checkpointDir: parent })
      if (restarted.trainedThrough < round * 64 || (!alreadyActive && path.resolve(restarted.checkpointDir) !== path.resolve(job.output))) throw Error('Checkpoint not preserved after restart')
      restarted.dispose()
      const result = read(path.join(jobDir, 'result.json'))
      if (result.questions !== 64 || result.updates !== 64 / job.questionBatchSize) throw Error('Incorrect round input/update count')
      const entry = { round, parent: expectedParent, output: job.output, parentHash: job.parentFloatWeightHash, floatHash: hashFile(path.join(job.output, 'model.safetensors')), onnxHash: hashFile(path.join(job.output, 'onnx/model_quantized.onnx')), worker: result }
      if (!report.rounds.some(r => r.round === round)) report.rounds.push(entry)
      write(reportFile, report)
      expectedParent = job.output
      console.log(JSON.stringify({ name, round, rounds, updates: result.updates, processSeconds: result.timings.process }))
    }
    report.finalModel = expectedParent
    report.completedAt ??= new Date().toISOString()
    write(reportFile, report)
  }
} else if (phase === 'prepare-evaluation') {
  const config = read(path.join(previous, 'evaluation-config.json'))
  const models = seeds.flatMap(seed => arms.map(a => {
    const name = a.name + '-' + seed, r = read(path.join(root, name, 'training-report.json'))
    if (r.rounds.length !== rounds || !r.completedAt) throw Error('Incomplete model: ' + name)
    return { name, dir: r.finalModel, dimensions: 512 }
  }))
  freeze(path.join(root, 'evaluation-config.json'), { ...config, models, questionsFile: path.join(root, 'heldout-questions.json'), datasetFile: path.join(root, 'dataset.json'),
    priorCaches: [...config.priorCaches, { dir: path.resolve('test/scratch/embedding-recipe-ablation/cache'), model: config.judgeModel, judgmentCodeHash: hashFile('agent/lib/embedding-feedback.js') }], scope: plan.scope })
  console.log(JSON.stringify({ models: models.length, questions: questions.length }))
} else throw Error('--phase prepare|train|prepare-evaluation')
