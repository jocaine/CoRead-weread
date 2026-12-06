/** 开发对照：相同 q8 CPU 运行时、真实 top8、固定候选排序；不启用研究模型。 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { createGraphVectorSearch, graphSearchTexts } from '../lib/graph-vector-search.js'
import { relevanceRequest, parseRelevance } from '../lib/embedding-feedback.js'
import { trainingQueryOf } from '../lib/embedding-training-recipe.js'
import { resolveApiConfig } from '../lib/api-config.js'
import { LOCAL_EMBEDDING_RUNTIME } from '../lib/local-embedding.js'
import { LOCAL_EMBEDDING_DIR } from '../lib/paths.js'

const args = process.argv.slice(2)
const value = flag => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1] }
const root = path.resolve(value('--out') || 'test/scratch/model-size-comparison')
const phase = value('--phase')
const configurationFile = value('--config') ? path.resolve(value('--config')) : null
const custom = configurationFile ? JSON.parse(fs.readFileSync(configurationFile, 'utf8')) : null
const sourceRoot = path.resolve('test/scratch/training-recipe-study')
const referenceRoot = path.join(sourceRoot, 'results')
const graphFile = custom?.graphFile || path.resolve('test/scratch/llm-feedback-pilot/full-range-run/graph.json')
const questionsFile = custom?.questionsFile || path.join(sourceRoot, 'full-retrieval-questions.json')
const datasetFile = custom?.datasetFile || path.join(sourceRoot, 'dataset.json')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const write = (file, object) => fs.writeFileSync(file, JSON.stringify(object, null, 2))
fs.mkdirSync(root, { recursive: true })
const models = custom?.models || [
  { name: 'small-original', dir: path.join(LOCAL_EMBEDDING_DIR, 'bge-small-zh-v1.5'), dimensions: 512 },
  ...[42, 2026].map(seed => ({ name: 'small-trained-' + seed, dir: path.join(referenceRoot, `check-${seed}-round-3/versions/model/model`), dimensions: 512 })),
  { name: 'base-original', dir: path.join(root, 'models/bge-base-zh-v1.5'), dimensions: 768 },
  { name: 'large-original', dir: path.join(root, 'models/bge-large-zh-v1.5'), dimensions: 1024 },
]
const questions = read(questionsFile)
const graph = read(graphFile), nodes = graph.nodes || graph.graph.nodes
const referenceManifest = custom ? { model: custom.judgeModel } : read(path.join(referenceRoot, 'full-retrieval/manifest.json'))
const protocol = {
  graphHash: sha(fs.readFileSync(graphFile)), questionsHash: sha(fs.readFileSync(questionsFile)), datasetHash: sha(fs.readFileSync(datasetFile)),
  retrievalCodeHash: sha(fs.readFileSync(new URL('../lib/graph-vector-search.js', import.meta.url))),
  judgmentCodeHash: sha(fs.readFileSync(new URL('../lib/embedding-feedback.js', import.meta.url))),
  evaluatorHash: sha(fs.readFileSync(fileURLToPath(import.meta.url))),
  questions: questions.length, nodes: nodes.length, dtype: 'q8', device: 'cpu', pooling: 'cls', normalize: true,
  maxTokens: 512, intraOpNumThreads: 4, interOpNumThreads: 1, queryPasses: 2,
  rule: 'same graph, exclude source node, top8 without threshold, graph order; no instruction for all arms as in current product',
  scope: custom?.scope || 'development regression on existing local holdout, LLM weak labels; not a new independent external benchmark; models selected before evaluating',
  ...(custom ? { configurationHash: sha(fs.readFileSync(configurationFile)) } : {}),
}
for (const key of (custom ? [] : ['graphHash', 'questionsHash', 'retrievalCodeHash', 'judgmentCodeHash'])) {
  if (referenceManifest[key] !== protocol[key]) throw Error('原研究输入或实现已变化：' + key)
}
const manifestFile = path.join(root, 'manifest.json')
if (fs.existsSync(manifestFile)) {
  const saved = read(manifestFile)
  if (JSON.stringify(saved.protocol) !== JSON.stringify(protocol)) throw Error('研究输入或实现变化，拒绝混用')
} else write(manifestFile, { startedAt: new Date().toISOString(), protocol, models })

if (phase === 'worker') {
  const model = models.find(m => m.name === value('--model'))
  if (!model) throw Error('未知模型')
  const artifactFiles = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
  const artifacts = Object.fromEntries(artifactFiles.map(f => { const bytes = fs.readFileSync(path.join(model.dir, f)); return [f, { bytes: bytes.length, sha256: sha(bytes) }] }))
  const { env, pipeline } = await import(pathToFileURL(path.join(LOCAL_EMBEDDING_DIR, LOCAL_EMBEDDING_RUNTIME)).href)
  env.allowRemoteModels = false
  const before = performance.now()
  const encoder = await pipeline('feature-extraction', model.dir + path.sep, {
    device: 'cpu', dtype: 'q8', session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  })
  // FeatureExtractionPipeline 不转发调用选项里的 max_length；显式限制 tokenizer。
  if (encoder.model.config.max_position_embeddings !== 512) throw Error('模型长度约束与研究协议不同')
  encoder.tokenizer.model_max_length = 512
  const lengthProbe = encoder.tokenizer('这是长度检查。'.repeat(200), { truncation: true, padding: true })
  if (lengthProbe.input_ids.dims[1] !== 512) throw Error('512 tokens 截断未生效')
  const loadMs = performance.now() - before
  const embedding = { id: model.name, async embed(texts) {
    const vectors = (await encoder(texts, { pooling: 'cls', normalize: true })).tolist()
    if (vectors.length !== texts.length || vectors.some(v => v.length !== model.dimensions || !v.every(Number.isFinite))) throw Error('无效向量')
    return vectors
  } }
  await embedding.embed(['本地向量模型性能预热'])
  const index = createGraphVectorSearch({ localEmbedding: embedding })
  const indexStart = performance.now()
  await index.ready(nodes)
  const indexMs = performance.now() - indexStart
  const times = [], retrieval = []
  for (let pass = 0; pass < protocol.queryPasses; pass++) {
    for (const row of questions) {
      const started = performance.now()
      const prepared = await index.ready(nodes.map(n => n.id === row.nodeId ? { ...n, descriptions: [] } : n))
      const points = await index.search(trainingQueryOf(row), prepared)
      times.push(performance.now() - started)
      if (points.length !== 8 || points.some(p => p.id === row.nodeId)) throw Error('前八或排除自身不正确')
      if (pass === 0) retrieval.push({ source: row.source, nodeId: row.nodeId, question: row.question, query: trainingQueryOf(row), points: points.map(p => {
        const n = nodes.find(n => n.id === p.id)
        return { ...p, point: n.point, aliases: n.aliases || [], descriptions: graphSearchTexts(n) }
      }) })
    }
  }
  const retrievalPeakRSSBytes = process.resourceUsage().maxRSS * 1024
  const rows = read(datasetFile).test
  const texts = [...new Set(rows.flatMap(r => [trainingQueryOf(r), ...r.points.map(p => p.matchedText)]))], vectors = new Map()
  for (let i = 0; i < texts.length; i += 10) {
    const batch = texts.slice(i, i + 10), results = await embedding.embed(batch)
    batch.forEach((text, j) => vectors.set(text, results[j]))
  }
  const ranking = []
  for (const row of rows) {
    const q = vectors.get(trainingQueryOf(row)), score = p => vectors.get(p.matchedText).reduce((s, x, i) => s + x * q[i], 0)
    const positive = row.points.filter(p => p.related).map(score), negative = row.points.filter(p => !p.related).map(score)
    if (!positive.length || !negative.length) continue
    let correct = 0
    for (const p of positive) for (const n of negative) correct += p > n ? 1 : p === n ? .5 : 0
    ranking.push({ source: row.source, nodeId: row.nodeId, accuracy: correct / (positive.length * negative.length) })
  }
  const sorted = [...times].sort((a, b) => a - b)
  const result = { name: model.name, dimensions: model.dimensions, artifacts,
    performance: { loadMs, indexMs, indexedDescriptions: nodes.reduce((s, n) => s + graphSearchTexts(n).length, 0), queries: times.length,
      meanMs: times.reduce((s, x) => s + x, 0) / times.length, medianMs: sorted[Math.floor(sorted.length * .5)], p95Ms: sorted[Math.floor(sorted.length * .95)],
      retrievalPeakRSSBytes, memoryScope: 'isolated Node process maximum RSS from launch through load, warmup, indexing and two query passes; before fixed-pool ranking', queryMs: times },
    ranking: { questions: ranking.length, mean: ranking.reduce((s, r) => s + r.accuracy, 0) / ranking.length, perQuestion: ranking }, retrieval }
  write(path.join(root, model.name + '.json'), result)
  await encoder.dispose()
  console.log(JSON.stringify({ done: model.name, ranking: result.ranking.mean, medianMs: result.performance.medianMs, peakMB: retrievalPeakRSSBytes / 1e6 }))
} else if (phase === 'offline') {
  for (const model of models) {
    const output = path.join(root, model.name + '.json')
    if (fs.existsSync(output)) continue
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--out', root, '--phase', 'worker', '--model', model.name,
      ...(configurationFile ? ['--config', configurationFile] : [])], { stdio: 'inherit', windowsHide: true })
    if (child.status !== 0) throw Error('对照子进程失败：' + model.name)
  }
  write(path.join(root, 'offline-summary.json'), models.map(m => { const r = read(path.join(root, m.name + '.json')); return { name: m.name, dimensions: r.dimensions, modelBytes: r.artifacts['onnx/model_quantized.onnx'].bytes, ranking: { questions: r.ranking.questions, mean: r.ranking.mean }, performance: r.performance } }))
} else if (phase === 'judge') {
  const cfg = resolveApiConfig()
  if (!cfg.apiBase || !cfg.apiKey || cfg.model !== referenceManifest.model) throw Error('需使用与原研究一致的 LLM 判断模型和有效配置')
  const cacheDir = path.join(root, 'cache')
  fs.mkdirSync(cacheDir, { recursive: true })
  const priorCaches = custom ? custom.priorCaches.map(cache => {
    if (cache.model !== cfg.model || cache.judgmentCodeHash !== protocol.judgmentCodeHash) throw Error('旧缓存判断模型或提示实现不一致')
    return cache.dir
  }) : [path.join(referenceRoot, 'full-retrieval/cache')]
  const audit = event => fs.appendFileSync(path.join(root, 'judgment-diagnostics.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }).replaceAll(cfg.apiKey, '[REDACTED]') + '\n')
  let stopped = false, reason = null, calls = 0, reused = 0
  const summaries = {}
  for (const model of models) {
    const rows = read(path.join(root, model.name + '.json')).retrieval, judgments = []
    for (const row of rows) {
      const request = relevanceRequest(row.question, row.points, row.query), hash = sha(request.system + '\n' + request.prompt)
      const cached = [cacheDir, ...priorCaches].map(d => path.join(d, hash + '.json')).find(f => fs.existsSync(f))
      try {
        let text
        if (cached) { text = fs.readFileSync(cached, 'utf8'); reused++ }
        else {
          if (stopped) { judgments.push({ source: row.source, nodeId: row.nodeId, status: 'pending' }); continue }
          audit({ stage: 'request', model: model.name, source: row.source, hash, ...request }); calls++
          const response = await fetch(cfg.apiBase + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cfg.apiKey },
            body: JSON.stringify({ model: cfg.model, messages: [{ role: 'system', content: request.system }, { role: 'user', content: request.prompt }], temperature: 0, max_tokens: 1800, thinking: { type: 'disabled' }, response_format: { type: 'json_object' }, tool_choice: 'none' }), signal: AbortSignal.timeout(60_000) })
          const raw = await response.text()
          audit({ stage: 'response', model: model.name, source: row.source, hash, status: response.status, raw })
          if (!response.ok) throw Object.assign(Error('LLM HTTP ' + response.status), { status: response.status })
          const choice = JSON.parse(raw).choices?.[0]
          if (choice?.finish_reason !== 'stop') throw Error('判断未完整结束：' + choice?.finish_reason)
          text = choice.message?.content
          parseRelevance(text, row.points)
          fs.writeFileSync(path.join(cacheDir, hash + '.json'), text)
        }
        judgments.push({ source: row.source, nodeId: row.nodeId, status: 'valid', decisions: parseRelevance(text, row.points) })
      } catch (error) {
        audit({ stage: 'error', model: model.name, source: row.source, hash, error: error.message, details: error.details, points: row.points })
        judgments.push({ source: row.source, nodeId: row.nodeId, status: 'error', error: error.message })
        if ([401, 402, 403].includes(error.status)) { stopped = true; reason = error.message }
      }
      write(path.join(root, model.name + '-judgments.json'), judgments)
    }
    write(path.join(root, model.name + '-judgments.json'), judgments)
    const valid = judgments.filter(j => j.status === 'valid'), related = valid.reduce((s, j) => s + j.decisions.filter(d => d.related).length, 0)
    summaries[model.name] = { validQuestions: valid.length, pendingQuestions: judgments.filter(j => j.status === 'pending').length, failures: judgments.filter(j => j.status === 'error').length,
      related, candidates: valid.length * 8, complete: valid.length === questions.length, rate: valid.length === questions.length ? related / (valid.length * 8) : null,
      questionsWithRelated: valid.filter(j => j.decisions.some(d => d.related)).length }
    console.log(JSON.stringify({ model: model.name, ...summaries[model.name], calls, reused }))
  }
  write(path.join(root, 'judgment-summary.json'), { at: new Date().toISOString(), model: cfg.model, stopped, reason, calls, reused, summaries })
} else throw Error('phase 必须为 offline、worker 或 judge')
