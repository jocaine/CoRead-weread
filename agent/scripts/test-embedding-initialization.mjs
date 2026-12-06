/** 补足起点×方法二乘二实验。新建通用起点旧/新两组；复用已完成的中间起点两组。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'
import { EMBEDDING_TRAINING_RECIPE } from '../lib/embedding-training-recipe.js'
import { resolveApiConfig } from '../lib/api-config.js'

const root = path.resolve('test/scratch/embedding-initialization-study')
const previous = path.resolve('test/scratch/full-baseline-comparison')
const legacy = path.resolve('test/scratch/llm-feedback-pilot/full-supervised-run')
const generic = path.join(LOCAL_TRAINING_DIR, 'model')
const oldGeneric = path.join(root, 'old-generic'), newGeneric = path.join(root, 'new-generic')
const phase = process.argv[process.argv.indexOf('--phase') + 1]
if (!['train', 'prepare-evaluation'].includes(phase)) throw Error('--phase train|prepare-evaluation')
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2))
const sha = b => createHash('sha256').update(b).digest('hex')
fs.mkdirSync(oldGeneric, { recursive: true })
fs.mkdirSync(newGeneric, { recursive: true })
const genericHash = sha(fs.readFileSync(path.join(generic, 'model.safetensors')))
if (genericHash !== sha(fs.readFileSync('test/scratch/training-package-probe/package/model/model.safetensors'))) throw Error('最初通用权重与当前通用权重不一致')
const legacyTrainFile = path.resolve('test/scratch/llm-feedback-pilot/train-full-supervised.py')
const legacyExportFile = path.resolve('test/scratch/llm-feedback-pilot/export-full-supervised.py')
function replaceOnce(source, search, replacement) {
  if (source.split(search).length !== 2) throw Error('旧代码适配点数量不符：' + search)
  return source.replace(search, replacement)
}
const pyPath = p => JSON.stringify(p.replaceAll('\\', '/'))
let adapted = fs.readFileSync(legacyTrainFile, 'utf8')
adapted = replaceOnce(adapted, "ROOT=pathlib.Path(__file__).resolve().parent/'full-supervised-run'", 'ROOT=pathlib.Path(' + pyPath(oldGeneric) + ')')
adapted = replaceOnce(adapted, "str(ROOT.parent/'append-run/trained')", pyPath(generic))
adapted = replaceOnce(adapted, "'parent_model':'append-run/trained'", "'parent_model':" + pyPath(generic))
let exporter = fs.readFileSync(legacyExportFile, 'utf8')
exporter = replaceOnce(exporter, "ROOT=pathlib.Path(__file__).resolve().parent/'full-supervised-run'", 'ROOT=pathlib.Path(' + pyPath(oldGeneric) + ')')
const manifest = {
  genericParent: generic, genericWeightsHash: genericHash,
  previousTrainingManifestHash: sha(fs.readFileSync(path.join(previous, 'training-manifest.json'))),
  datasetHash: sha(fs.readFileSync(path.join(previous, 'dataset.json'))),
  questionsHash: sha(fs.readFileSync(path.join(previous, 'heldout-questions.json'))),
  graphHash: sha(fs.readFileSync(path.join(legacy, 'graph.json'))),
  recipe: EMBEDDING_TRAINING_RECIPE,
  code: { legacyOriginal: sha(fs.readFileSync(legacyTrainFile)), legacyAdapted: sha(adapted),
    legacyExportOriginal: sha(fs.readFileSync(legacyExportFile)), legacyExportAdapted: sha(exporter),
    newOrchestrator: sha(fs.readFileSync(new URL('./retrain-full-embedding-baseline.mjs', import.meta.url))),
    worker: sha(fs.readFileSync(new URL('../lib/embedding-train.py', import.meta.url))),
    loss: sha(fs.readFileSync(new URL('../lib/embedding-train-loss.py', import.meta.url))) },
  protocol: { trainingQuestions: 646, candidateLabels: 4305, heldoutQuestions: 176, seed: 42,
    oldRecipe: 'unaltered archived training code except ROOT, parent path, and parent metadata; 323 updates, batch2, linear cosine loss, lr5e-6, AdamW decay0.01; one optimizer',
    newRecipe: 'same current recipe and recorded stream as intermediate-start study, 10x64+6 developer tail, fresh optimizer/scheduler per batch',
    primary: 'top8 direct relevance on same library/questions; native labels plus common-node frozen-label sensitivity',
    interaction: '(new minus old at generic start) minus (new minus old at trained intermediate start); paired source-node bootstrap, not just whether one arm beats another',
    interpretation: 'changing relative advantage supports an initialization-by-recipe interaction; fixed seed and historical weak labels do not establish universal causality',
    resources: 'two independent training jobs, two torch intraop threads each; performance timings not standalone benchmarks',
    scope: 'historical regression; reused holdout; no selection of checkpoints or recipe values using these results; no production activation',
  },
}
const manifestFile = path.join(root, 'training-manifest.json')
if (fs.existsSync(manifestFile) && JSON.stringify(read(manifestFile)) !== JSON.stringify(manifest)) throw Error('实验参数或实现改变')
write(manifestFile, manifest)
for (const name of ['contexts.json', 'judgments.json']) fs.copyFileSync(path.join(legacy, name), path.join(oldGeneric, name))
fs.writeFileSync(path.join(oldGeneric, 'train-legacy.py'), adapted)
fs.writeFileSync(path.join(oldGeneric, 'export-legacy.py'), exporter)
function run(binary, args, logFile) {
  return new Promise((resolve, reject) => {
    const stream = fs.createWriteStream(logFile, { flags: 'a' })
    const child = spawn(binary, args, { windowsHide: true, env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(stream, { end: false }); child.stderr.pipe(stream, { end: false })
    stream.on('error', error => { child.kill(); reject(error) })
    child.once('error', error => { stream.end(); reject(error) })
    child.once('close', code => { stream.end(); code === 0 ? resolve() : reject(Error('实验进程失败：' + code + '，详见 ' + logFile)) })
  })
}
if (phase === 'train') {
  const python = path.join(LOCAL_TRAINING_DIR, 'python/python.exe')
  await Promise.all([
    (async () => {
      if (!fs.existsSync(path.join(oldGeneric, 'training-result.json'))) await run(python, ['-I', '-B', path.join(oldGeneric, 'train-legacy.py')], path.join(oldGeneric, 'train.log'))
      if (!fs.existsSync(path.join(oldGeneric, 'export-result.json'))) await run(python, ['-I', '-B', path.join(oldGeneric, 'export-legacy.py')], path.join(oldGeneric, 'export.log'))
      console.log(JSON.stringify({ done: 'old-generic', result: read(path.join(oldGeneric, 'training-result.json')) }))
    })(),
    (async () => {
      await run(process.execPath, [fileURLToPath(new URL('./retrain-full-embedding-baseline.mjs', import.meta.url)), '--out', newGeneric, '--parent', generic, '--train-only'], path.join(newGeneric, 'train.log'))
      console.log(JSON.stringify({ done: 'new-generic', result: read(path.join(newGeneric, 'training-report.json')).totalUpdates }))
    })(),
  ])
  write(path.join(root, 'training-complete.json'), { at: new Date().toISOString(), old: read(path.join(oldGeneric, 'training-result.json')), new: read(path.join(newGeneric, 'training-report.json')) })
} else {
  const completed = read(path.join(root, 'training-complete.json'))
  if (completed.old.training_questions !== 646 || completed.new.totalUpdates !== 646) throw Error('通用起点训练未完成')
  if (sha(fs.readFileSync(path.join(newGeneric, 'dataset.json'))) !== manifest.datasetHash) throw Error('新方案训练数据不匹配')
  fs.copyFileSync(path.join(previous, 'dataset.json'), path.join(root, 'dataset.json'))
  fs.copyFileSync(path.join(previous, 'heldout-questions.json'), path.join(root, 'heldout-questions.json'))
  const before = read(path.join(previous, 'manifest.json')), beforeConfig = read(path.join(previous, 'evaluation-config.json'))
  const cfg = resolveApiConfig()
  if (cfg.model !== beforeConfig.judgeModel) throw Error('判断模型改变')
  const priorCaches = [{ dir: path.join(previous, 'cache'), model: cfg.model, judgmentCodeHash: before.protocol.judgmentCodeHash }, ...beforeConfig.priorCaches]
  const models = [
    { name: 'mid-old', dir: path.join(legacy, 'trained'), dimensions: 512 },
    { name: 'mid-new', dir: read(path.join(previous, 'training-report.json')).finalModel, dimensions: 512 },
    { name: 'generic-old', dir: path.join(oldGeneric, 'trained'), dimensions: 512 },
    { name: 'generic-new', dir: completed.new.finalModel, dimensions: 512 },
  ]
  write(path.join(root, 'evaluation-config.json'), { graphFile: path.join(legacy, 'graph.json'), questionsFile: path.join(root, 'heldout-questions.json'), datasetFile: path.join(root, 'dataset.json'), models, judgeModel: cfg.model, priorCaches, scope: manifest.protocol.scope })
  // 复用已核对的中间起点推理结果；标签仍按完整提示哈希复用，绝不重新投票。
  for (const [target, source] of [['mid-old', 'legacy-full'], ['mid-new', 'new-baseline-full']]) {
    const r = read(path.join(previous, source + '.json'))
    r.name = target
    write(path.join(root, target + '.json'), r)
  }
  write(path.join(root, 'prior-evaluation-reuse.json'), { at: new Date().toISOString(), source: previous, protocol: before.protocol, copiedModels: ['mid-old', 'mid-new'] })
  console.log(JSON.stringify({ evaluationPrepared: true, models: models.map(m => m.name) }))
}
