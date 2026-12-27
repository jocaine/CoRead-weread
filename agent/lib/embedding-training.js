import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { EMBEDDING_TRAINING_DIR, LOCAL_TRAINING_DIR } from './paths.js'
import { writeFileAtomic } from './atomic-write.js'
import { EMBEDDING_TRAINING_RECIPE, trainingQueryOf } from './embedding-training-recipe.js'

function validFeedback(input) {
  return typeof input?.question === 'string' && Boolean(input.question.trim())
    && Array.isArray(input.points) && input.points.length > 0 && input.points.length <= 8
    && new Set(input.points.map(p => p?.id)).size === input.points.length
    && input.points.every(p => typeof p?.id === 'string' && Boolean(p.id.trim())
      && typeof p.matchedText === 'string' && Boolean(p.matchedText.trim()) && typeof p.related === 'boolean')
}

async function fileHash(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function runTrainingWorker(jobFile, { runtimeDir = LOCAL_TRAINING_DIR, onSpawn = () => {} } = {}) {
  const python = path.join(runtimeDir, 'python', 'python.exe')
  const worker = fileURLToPath(new URL('./embedding-train.py', import.meta.url))
  return new Promise((resolve, reject) => {
    // 不使用系统 Python，不启动可见窗口，不通过 shell 拼接用户内容。
    const child = spawn(python, ['-I', '-B', worker, jobFile], { windowsHide: true,
      env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'] })
    child.once('spawn', () => {
      try { onSpawn(child.pid) } catch (error) { child.kill(); reject(error) }
    })
    const output = fs.createWriteStream(path.join(path.dirname(jobFile), 'worker.log'), { flags: 'a' })
    output.on('error', error => { child.kill(); reject(error) })
    child.stdout.pipe(output, { end: false })
    child.stderr.pipe(output, { end: false })
    child.on('error', error => { output.end(); reject(error) })
    child.on('close', code => { output.end(); code === 0 ? resolve() : reject(Error(`本地训练进程退出：${code}，详见 ${output.path}`)) })
  })
}

/** 只负责积累 → 后台训练 → 自动启用。没有留出评估、比较或质量门槛。 */
export function createEmbeddingTraining({
  embedding, dir = EMBEDDING_TRAINING_DIR, runtimeDir = LOCAL_TRAINING_DIR,
  // 64 的开发实测依据见 docs/local-embedding-training.md「训练触发依据」。
  minQuestions = 64, delayMs = 0, retryMs = 600_000, canTrain = () => true,
  runWorker = (job, options) => runTrainingWorker(job, { runtimeDir, ...options }), log = () => {},
  onActivated = () => {},
} = {}) {
  if (!Number.isSafeInteger(minQuestions) || minQuestions < 1) throw Error('训练批量必须是正整数')
  const feedbackFile = path.join(dir, 'feedback.jsonl')
  let timer, running = null, closed = false, retryAt = 0
  function diagnostic(event) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, 'diagnostics.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
    } catch (error) { log(`训练诊断保存失败：${error.message}`) }
  }
  function readFeedback() {
    if (!fs.existsSync(feedbackFile)) return []
    const text = fs.readFileSync(feedbackFile, 'utf8')
    // 崩溃留下的半行不作为训练数据，保留诊断后才截去尾部。
    const end = text.lastIndexOf('\n') + 1
    if (end !== text.length) {
      diagnostic({ stage: 'feedback-read', code: 'INCOMPLETE_LAST_LINE', raw: text.slice(end) })
      fs.truncateSync(feedbackFile, Buffer.byteLength(text.slice(0, end)))
    }
    return text.slice(0, end).split('\n').filter(Boolean).map((line, i) => {
      const record = JSON.parse(line)
      if (record.seq !== i + 1) throw Error('训练反馈序号不连续')
      if (!validFeedback(record)) {
        throw Error(`第 ${i + 1} 条训练反馈的问题、候选或布尔标签无效`)
      }
      trainingQueryOf(record)
      return record
    })
  }
  let records
  try { records = readFeedback() } catch (error) {
    records = null
    diagnostic({ stage: 'feedback-read', code: 'FEEDBACK_CORRUPT', error: error.message })
    log(`训练反馈读取失败，已暂停本地训练：${error.message}`)
  }
  function pending() {
    // 实测按不同问题取样，正式触发也按同一口径计数。重复提问保留最新反馈，不能凑数量。
    const selected = new Map()
    for (const row of records || []) {
      if (row.seq <= embedding.trainedThrough) continue
      const key = trainingQueryOf(row).replace(/\s+/gu, ' ')
      selected.set(key, row)
      if (selected.size === minQuestions) break
    }
    return [...selected.values()].sort((a, b) => a.seq - b.seq)
  }
  function allowed() {
    try { return canTrain() === true } catch (error) {
      diagnostic({ stage: 'training-schedule', code: 'IDLE_CHECK_FAILED', error: error.message })
      return false
    }
  }
  function schedule() {
    if (closed || timer || running || !records || pending().length < minQuestions || !allowed()) return
    timer = setTimeout(() => {
      timer = null
      void trainNow().catch(() => {})
    }, Math.max(delayMs, retryAt - Date.now()))
    timer.unref?.()
  }
  function record(input) {
    try {
      if (!records) throw Error('反馈文件损坏，未追加记录')
      if (input.sourceKey && records.some(r => r.sourceKey === input.sourceKey)) return true
      if (!validFeedback(input)) {
        throw Error('训练反馈必须有原始问题、候选描述和布尔相关标签')
      }
      const row = { ...input, trainingQuery: trainingQueryOf(input), schemaVersion: 2,
        seq: records.length + 1, at: new Date().toISOString() }
      fs.mkdirSync(dir, { recursive: true })
      try { fs.appendFileSync(feedbackFile, JSON.stringify(row) + '\n') }
      catch (error) { records = null; throw error } // 可能留下半行，重启恢复前不再追加。
      records.push(row)
      schedule()
      return true
    } catch (error) {
      diagnostic({ stage: 'feedback-write', code: 'FEEDBACK_WRITE_FAILED', error: error.message })
      log(`训练反馈未保存：${error.message}`)
      return false
    }
  }
  async function trainBatch() {
    if (closed || !allowed()) return false
    const batch = pending().slice(0, minQuestions)
    if (batch.length < minQuestions) return false
    const python = path.join(runtimeDir, 'python', 'python.exe')
    if (!fs.existsSync(python) || !fs.existsSync(path.join(embedding.checkpointDir, 'model.safetensors'))) {
      throw Error('随包训练组件或通用浮点基础权重缺失，请重新准备训练包')
    }
    fs.mkdirSync(dir, { recursive: true })
    const lockFile = path.join(dir, 'training.lock')
    let locked = false
    try {
      try {
        const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
        for (const pid of [owner.pid, owner.workerPid].filter(Boolean)) {
          try { process.kill(pid, 0); throw Object.assign(Error('其他进程正在训练'), { code: 'TRAINING_BUSY' }) }
          catch (error) { if (error.code !== 'ESRCH') throw error }
        }
        fs.unlinkSync(lockFile)
      } catch (error) { if (error.code !== 'ENOENT') throw error }
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }), { flag: 'wx' })
      locked = true
      const version = randomUUID()
      const jobDir = path.join(dir, 'versions', version)
      fs.mkdirSync(jobDir, { recursive: true })
      const trainedThrough = batch.at(-1).seq
      const job = { parent: embedding.checkpointDir, parentId: embedding.id,
        output: path.join(jobDir, 'model'), records: batch, trainedThrough,
        ...EMBEDDING_TRAINING_RECIPE,
        recipeHash: createHash('sha256').update(JSON.stringify(EMBEDDING_TRAINING_RECIPE)).digest('hex'),
        parentFloatWeightHash: await fileHash(path.join(embedding.checkpointDir, 'model.safetensors')),
        parentRecipeId: embedding.recipeId || null }
      const jobFile = path.join(jobDir, 'job.json')
      if (!writeFileAtomic(jobFile, JSON.stringify(job))) throw Error('训练任务写入失败')
      if (closed || !allowed()) return false // 准备期间可能停机或收到消息，启动前重新检查。
      diagnostic({ stage: 'training-start', version, parentId: job.parentId, trainedThrough, questions: batch.length })
      log(`开始本地训练：${batch.length} 个问题的候选反馈`)
      await runWorker(jobFile, { onSpawn: workerPid => {
        if (!writeFileAtomic(lockFile, JSON.stringify({ pid: process.pid, workerPid }))) throw Error('训练进程锁保存失败')
      } })
      const previousModelId = embedding.id
      await embedding.activate({ version, trainedThrough, recipeId: job.id, recipeHash: job.recipeHash })
      diagnostic({ stage: 'training-active', version, modelId: embedding.id, trainedThrough })
      log('本地训练完成，已自动启用新模型；正在后台补建材料向量')
      // 新模型启用后立刻在后台补向量；不等它完成，也不拿补建失败推翻已经成功的训练。
      try {
        void Promise.resolve(onActivated({ previousModelId, modelId: embedding.id, trainedThrough }))
          .catch(error => log(`新模型启用后的后台任务失败：${error.message}`))
      } catch (error) { log(`新模型启用后的后台任务失败：${error.message}`) }
      return true
    } finally { if (locked) fs.unlinkSync(lockFile) }
  }
  function trainNow() {
    if (running) return running
    if (timer) { clearTimeout(timer); timer = null }
    running = trainBatch().catch(error => {
      retryAt = Date.now() + retryMs
      diagnostic({ stage: 'training', code: error.code || 'TRAINING_FAILED', error: error.message })
      log(`本地训练未完成，继续使用当前模型：${error.message}`)
      throw error
    }).finally(() => { running = null; schedule() })
    return running
  }
  // 离线补录先交到收件文件，由主进程独占追加，避免与用户使用时的记录争抢序号。
  const backfillFile = path.join(dir, 'reading-backfill.jsonl')
  if (records && fs.existsSync(backfillFile)) {
    for (const line of fs.readFileSync(backfillFile, 'utf8').split('\n').filter(Boolean)) {
      try { if (!record(JSON.parse(line))) break }
      catch (error) { diagnostic({ stage: 'reading-backfill', error: error.message }); break }
    }
  }
  schedule() // 重启后接着处理未训练的反馈。
  return { record, diagnostic, trainNow, notifyIdle: schedule, get pendingQuestions() { return pending().length },
    close() { closed = true; clearTimeout(timer); return running } }
}
