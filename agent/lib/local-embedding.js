import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOCAL_EMBEDDING_DIR, EMBEDDING_TRAINING_DIR, LOCAL_TRAINING_DIR } from './paths.js'
import { writeFileAtomic } from './atomic-write.js'

export const LOCAL_EMBEDDING_MODEL = 'bge-small-zh-v1.5'
export const LOCAL_EMBEDDING_REVISION = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
export const LOCAL_EMBEDDING_RUNTIME = 'node_modules/@huggingface/transformers/dist/transformers.node.mjs'
export const LOCAL_EMBEDDING_FILES = {
  'config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
}
export const LOCAL_EMBEDDING_BINDING = path.join('node_modules', 'onnxruntime-node', 'bin', 'napi-v3', process.platform, process.arch, 'onnxruntime_binding.node')

export function localEmbeddingStatus(dir = LOCAL_EMBEDDING_DIR) {
  const fileSize = (file) => {
    try {
      const stat = fs.statSync(path.join(dir, file), { throwIfNoEntry: false })
      return stat?.isFile() ? stat.size : 0
    } catch { return 0 }
  }
  const sizes = Object.keys(LOCAL_EMBEDDING_FILES).map(file => fileSize(path.join(LOCAL_EMBEDDING_MODEL, file)))
  const modelFiles = sizes.every(Boolean)
  const runtimeFiles = Boolean(fileSize(LOCAL_EMBEDDING_RUNTIME) && fileSize(LOCAL_EMBEDDING_BINDING)
    && (process.platform !== 'win32' || fileSize(path.join(path.dirname(LOCAL_EMBEDDING_BINDING), 'onnxruntime.dll'))))
  return {
    model: LOCAL_EMBEDDING_MODEL,
    modelFiles,
    runtimeFiles,
    modelBytes: modelFiles ? sizes.reduce((sum, size) => sum + size, 0) : null,
    selection: 'top-k',
  }
}

async function loadModel(modelDir) {
  const runtime = pathToFileURL(path.join(LOCAL_EMBEDDING_DIR, LOCAL_EMBEDDING_RUNTIME))
  const { env, pipeline } = await import(runtime.href)
  env.allowRemoteModels = false
  env.localModelPath = LOCAL_EMBEDDING_DIR + path.sep
  return pipeline('feature-extraction', modelDir + path.sep, {
    device: 'cpu', dtype: 'q8', session_options: { intraOpNumThreads: 4, interOpNumThreads: 1 },
  })
}

export function createLocalGraphEmbedding({
  trainingDir = EMBEDDING_TRAINING_DIR,
  baseDir = path.join(LOCAL_EMBEDDING_DIR, LOCAL_EMBEDDING_MODEL),
  checkpointDir = path.join(LOCAL_TRAINING_DIR, 'model'),
  loader = loadModel,
} = {}) {
  const manifestFile = path.join(trainingDir, 'active.json')
  const builtinId = `${LOCAL_EMBEDDING_MODEL}:${LOCAL_EMBEDDING_REVISION}:q8-cls`
  function engine(id, dir) {
    let loading, references = 1
    return {
      id, dir,
      retain() { references++ },
      release() {
        if (--references === 0 && loading) void loading.then(m => m.dispose?.()).catch(() => {})
      },
      async embed(texts) {
        loading ??= loader(dir).catch(error => { loading = undefined; throw error })
        const model = await loading
        const rows = (await model(texts, { pooling: 'cls', normalize: true })).tolist()
        if (rows.length !== texts.length || rows.some(row => row.length !== 512 || !row.every(Number.isFinite)
          || !row.some(Boolean))) throw new Error('本地模型返回了无效的向量')
        return rows.map(row => Float32Array.from(row))
      },
    }
  }
  let active = engine(builtinId, baseDir)
  let closed = false
  let manifest = null
  function versionDir(version) {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(version)) throw Error('训练模型版本标识无效')
    return path.join(trainingDir, 'versions', version, 'model')
  }
  const hasSavedManifest = fs.existsSync(manifestFile)
  try {
    const saved = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    if (!Number.isSafeInteger(saved.trainedThrough) || saved.trainedThrough < 1) throw Error('当前模型反馈游标无效')
    const dir = versionDir(saved.version)
    if (!Object.keys(LOCAL_EMBEDDING_FILES).every(file => fs.statSync(path.join(dir, file)).isFile())) throw Error('训练模型文件不完整')
    active = engine(`${builtinId}:user-${saved.version}`, dir)
    manifest = saved
  } catch (error) {
    if (hasSavedManifest) console.warn(`[本地训练] 当前模型登记不可用，使用通用基础模型：${error.message}`)
  }
  return {
    get id() { return active.id },
    get checkpointDir() { return manifest ? active.dir : checkpointDir },
    get trainedThrough() { return manifest?.trainedThrough ?? 0 },
    get recipeId() { return manifest?.recipeId ?? null },
    snapshot() {
      if (closed) throw Error('本地向量模型已释放')
      const model = active
      model.retain()
      let released = false
      return { id: model.id, embed: texts => model.embed(texts), dispose() {
        if (!released) { released = true; model.release() }
      } }
    },
    async embed(texts) {
      const snapshot = this.snapshot()
      try { return await snapshot.embed(texts) } finally { snapshot.dispose() }
    },
    async activate({ version, trainedThrough, recipeId, recipeHash }) {
      if (closed) throw Error('本地向量模型已释放')
      if (!Number.isSafeInteger(trainedThrough) || trainedThrough < 1) throw Error('训练反馈游标无效')
      const dir = versionDir(version)
      for (const file of [...Object.keys(LOCAL_EMBEDDING_FILES), 'model.safetensors']) {
        if (!fs.statSync(path.join(dir, file)).isFile()) throw Error(`训练产物缺少 ${file}`)
      }
      const next = engine(`${builtinId}:user-${version}`, dir)
      try {
        // 只检查产物能否推理；不进行新旧模型效果比较。
        await next.embed(['本地训练模型加载检查'])
        const saved = { version, id: next.id, trainedThrough, recipeId, recipeHash, activatedAt: new Date().toISOString() }
        fs.mkdirSync(trainingDir, { recursive: true })
        if (!writeFileAtomic(manifestFile, JSON.stringify(saved))) throw Error('当前训练模型登记保存失败')
        const previous = active
        active = next
        manifest = saved
        previous.release()
      } catch (error) { next.release(); throw error }
    },
    dispose() { if (!closed) { closed = true; active.release() } },
  }
}

export const localGraphEmbedding = createLocalGraphEmbedding()
