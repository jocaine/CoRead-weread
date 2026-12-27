import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddingTraining } from '../lib/embedding-training.js'
import { judgeEmbeddingCandidates, relevanceRequest } from '../lib/embedding-feedback.js'
import { createLocalGraphEmbedding, LOCAL_EMBEDDING_FILES } from '../lib/local-embedding.js'
import { createGraphVectorSearch } from '../lib/graph-vector-search.js'
import { trainingQueryOf, validateTrainingRecipe, EMBEDDING_TRAINING_RECIPE } from '../lib/embedding-training-recipe.js'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-training-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
const feedback = {
  question: '怎样解释这项制度？', modelId: 'base', retrievalQuery: '制度解释',
  points: [{ id: 'A', matchedText: '制度的运行机制', descriptions: ['制度的运行机制'], related: true },
    { id: 'B', matchedText: '菜谱的烹饪步骤', descriptions: ['菜谱的烹饪步骤'], related: false }],
}

test('相关判断只提供命中的说法，不带入同节点其他说法、标题或别名', () => {
  const points = [{ id: 'A', matchedText: '命中的制度说法', point: '节点标题',
    aliases: ['节点别名'], descriptions: ['命中的制度说法', '未命中的其他说法'] }]
  const request = relevanceRequest(feedback.question, points, feedback.retrievalQuery)
  const input = JSON.parse(request.prompt.split('\n')[0])
  assert.deepEqual(input, { question: feedback.question, retrievalQuery: feedback.retrievalQuery,
    candidates: [{ id: 'A', matchedText: '命中的制度说法' }] })
  assert.deepEqual(JSON.parse(relevanceRequest(feedback.question, points).prompt.split('\n')[0]), {
    question: feedback.question, candidates: input.candidates,
  })
})

test('真实批量相关判断先过滤，再记录；全否定也是训练反馈，不做复判', async () => {
  const rows = [], errors = []
  let calls = 0
  const training = { record: row => rows.push(row), diagnostic: e => errors.push(e) }
  const points = feedback.points.map(({ related, ...p }) => p)
  const selected = await judgeEmbeddingCandidates({ ...feedback, points, training, complete: async () => {
    calls++
    return JSON.stringify({ decisions: points.map(p => ({ id: p.id, related: false })) })
  } })
  assert.deepEqual(selected, [])
  assert.equal(calls, 1)
  assert.equal(rows[0].points.length, 2)
  assert.equal(rows[0].points.every(p => p.related === false), true)
  assert.equal(errors.length, 0)
})

test('非法判断保留原始输出及具体原因，不能生成负标签或阻断原流程', async () => {
  const errors = []
  const points = feedback.points
  const selected = await judgeEmbeddingCandidates({ ...feedback, training: {
    record: () => assert.fail('无效标签不得训练'), diagnostic: e => errors.push(e),
  }, complete: async () => '{"decisions":[]}' })
  assert.deepEqual(selected, points)
  assert.equal(errors[0].code, 'DECISION_COUNT')
  assert.equal(errors[0].raw, '{"decisions":[]}')
  assert.deepEqual(errors[0].details, { expected: 2, actual: 0 })
})

test('训练使用真实检索输入；相同原话指代不同对象时分别计数，配方必须完整有效', async t => {
  const dir = temp(t)
  const training = createEmbeddingTraining({ dir, embedding: { trainedThrough: 0 }, minQuestions: 2, canTrain: () => false })
  t.after(() => training.close())
  training.record({ ...feedback, question: '这是什么意思', retrievalQuery: '工资与养老的分担' })
  training.record({ ...feedback, question: '这是什么意思', retrievalQuery: '候选材料的训练方式' })
  assert.equal(training.pendingQuestions, 2)
  const rows = fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows[0].question, '这是什么意思')
  assert.equal(rows[0].trainingQuery, '工资与养老的分担')
  assert.equal(trainingQueryOf(rows[1]), '候选材料的训练方式')
  assert.equal(trainingQueryOf({ question: '旧格式原始问题' }), '旧格式原始问题')
  assert.throws(() => validateTrainingRecipe({ ...EMBEDDING_TRAINING_RECIPE, learningRate: NaN }), /配方无效/)
  assert.throws(() => validateTrainingRecipe({ ...EMBEDDING_TRAINING_RECIPE, loss: 'unknown' }), /配方无效/)
  assert.throws(() => validateTrainingRecipe({ ...EMBEDDING_TRAINING_RECIPE, output: 'unexpected-output-path' }), /配方无效/)
})

test('达到批量后仅训练一次并自动启用；失败保留反馈，重启后从当前检查点继续', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), '')
  const embedding = { id: 'base', checkpointDir, trainedThrough: 0, async activate({ version, trainedThrough }) {
    this.id = version; this.trainedThrough = trainedThrough
  } }
  let calls = 0, fail = true
  const options = { dir, runtimeDir, embedding, minQuestions: 2, delayMs: 100_000,
    runWorker: async jobFile => {
      calls++
      const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
      assert.equal(job.parent, checkpointDir)
      assert.equal(job.records.length, 2)
      assert.equal(job.records[0].points[1].related, false)
      if (fail) throw Error('模拟训练失败')
    } }
  let training = createEmbeddingTraining(options)
  training.record(feedback)
  assert.equal(await training.trainNow(), false)
  training.record({ ...feedback, question: '另一个问题', retrievalQuery: undefined })
  await assert.rejects(training.trainNow(), /模拟训练失败/)
  assert.equal(embedding.id, 'base')
  assert.equal(training.pendingQuestions, 2)
  await training.close()
  fail = false
  training = createEmbeddingTraining(options)
  t.after(() => training.close())
  await Promise.all([training.trainNow(), training.trainNow()])
  assert.equal(calls, 2)
  assert.equal(embedding.trainedThrough, 2)
  assert.equal(training.pendingQuestions, 0)
  assert.equal(fs.existsSync(path.join(dir, 'training.lock')), false)
})

test('停机 close 等待正在执行的训练提交和启用，不再安排后续训练', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), 'parent')
  let finishWorker, started, activated = false, stopped = false
  const workerStarted = new Promise(resolve => { started = resolve })
  const workerPending = new Promise(resolve => { finishWorker = resolve })
  const embedding = { id: 'personal-parent', checkpointDir, trainedThrough: 0,
    async activate({ trainedThrough }) { this.trainedThrough = trainedThrough; activated = true } }
  const training = createEmbeddingTraining({ dir, runtimeDir, embedding, minQuestions: 1, delayMs: 100_000,
    runWorker: async () => { started(); await workerPending } })
  t.after(() => training.close())
  training.record(feedback)
  const running = training.trainNow()
  await workerStarted
  const stopping = training.close().then(() => { stopped = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped, false)
  assert.equal(activated, false)
  finishWorker()
  await Promise.all([running, stopping])
  assert.equal(activated, true)
  assert.equal(embedding.trainedThrough, 1)
  assert.equal(fs.existsSync(path.join(dir, 'training.lock')), false)
  assert.equal(await training.trainNow(), false)
})

test('半行反馈崩溃恢复保留诊断，完整记录继续使用', async t => {
  const dir = temp(t)
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), JSON.stringify({ ...feedback, seq: 1 }) + '\n{"seq":2')
  const training = createEmbeddingTraining({ dir, embedding: { trainedThrough: 0 } })
  t.after(() => training.close())
  assert.equal(training.pendingQuestions, 1)
  training.record({ ...feedback, question: '第二个不同的问题', retrievalQuery: undefined })
  assert.equal(training.pendingQuestions, 2)
  assert.match(fs.readFileSync(path.join(dir, 'diagnostics.jsonl'), 'utf8'), /INCOMPLETE_LAST_LINE/)
})

test('训练触发按不同问题计数，同一问题的重复反馈不凑批量，原始记录仍保留', async t => {
  const dir = temp(t)
  const training = createEmbeddingTraining({ dir, embedding: { trainedThrough: 0 }, minQuestions: 2, canTrain: () => false })
  t.after(() => training.close())
  training.record(feedback)
  training.record({ ...feedback, question: '  ' + feedback.question + '  ' })
  assert.equal(training.pendingQuestions, 1)
  training.record({ ...feedback, question: '第二个不同的问题', retrievalQuery: undefined })
  assert.equal(training.pendingQuestions, 2)
  assert.equal(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8').trim().split('\n').length, 3)
})

test('达到批量自动后台训练并启用，无需手动发起或模型效果比较', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), '')
  let finish, calls = 0
  const activated = new Promise(resolve => { finish = resolve })
  const embedding = { id: 'base', checkpointDir, trainedThrough: 0, async activate({ trainedThrough }) {
    this.trainedThrough = trainedThrough; finish()
  } }
  const training = createEmbeddingTraining({ dir, runtimeDir, embedding, minQuestions: 2, delayMs: 5,
    runWorker: async () => { calls++ } })
  t.after(() => training.close())
  training.record(feedback)
  assert.equal(calls, 0)
  training.record({ ...feedback, question: '第二个不同的问题', retrievalQuery: undefined })
  const timeout = setTimeout(() => finish('timeout'), 3000)
  assert.notEqual(await activated, 'timeout')
  clearTimeout(timeout)
  assert.equal(calls, 1)
  assert.equal(embedding.trainedThrough, 2)
})

test('正在回答或有新消息时不启动训练，空闲通知后直接启动，不等待固定30秒', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), '')
  let idle = false, calls = 0, finish
  const activated = new Promise(resolve => { finish = resolve })
  const embedding = { id: 'base', checkpointDir, trainedThrough: 0, async activate({ trainedThrough }) {
    this.trainedThrough = trainedThrough; finish()
  } }
  const training = createEmbeddingTraining({ dir, runtimeDir, embedding, minQuestions: 2,
    canTrain: () => idle, runWorker: async () => { calls++ } })
  t.after(() => training.close())
  training.record(feedback)
  training.record({ ...feedback, question: '第二个不同的问题', retrievalQuery: undefined })
  assert.equal(await training.trainNow(), false)
  idle = true
  training.notifyIdle()
  idle = false // 定时任务真正执行前又收到消息，必须再次检查。
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(calls, 0)
  assert.equal(training.pendingQuestions, 2)
  idle = true
  training.notifyIdle()
  const timeout = setTimeout(() => finish('timeout'), 3000)
  assert.notEqual(await activated, 'timeout')
  clearTimeout(timeout)
  assert.equal(calls, 1)
})

test('已落盘的损坏标签不能在重启后被当作布尔真值训练，原文件保持不动', async t => {
  const dir = temp(t)
  const corrupted = JSON.stringify({ ...feedback, seq: 1,
    points: feedback.points.map(p => ({ ...p, related: String(p.related) })) }) + '\n'
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), corrupted)
  const training = createEmbeddingTraining({ dir, embedding: { trainedThrough: 0 }, canTrain: () => false })
  t.after(() => training.close())
  assert.equal(training.pendingQuestions, 0)
  assert.equal(training.record(feedback), false)
  assert.equal(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8'), corrupted)
  const diagnostics = fs.readFileSync(path.join(dir, 'diagnostics.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(diagnostics[0].code, 'FEEDBACK_CORRUPT')
  assert.match(diagnostics[0].error, /候选|标签/)
})

test('停机发生在父权重哈希计算期间时，不再启动训练且保留待训练反馈', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), 'parent')
  let calls = 0
  const embedding = { id: 'personal', checkpointDir, trainedThrough: 0,
    activate: async () => assert.fail('停机前未启动的任务不能启用') }
  const training = createEmbeddingTraining({ dir, runtimeDir, embedding, minQuestions: 2, delayMs: 100000,
    runWorker: async () => { calls++ } })
  training.record(feedback)
  training.record({ ...feedback, question: '第二个问题', retrievalQuery: undefined })
  const running = training.trainNow()
  await training.close()
  assert.equal(await running, false)
  assert.equal(calls, 0)
  assert.equal(training.pendingQuestions, 2)
  assert.equal(fs.existsSync(path.join(dir, 'training.lock')), false)
})

test('启用必须成功加载并持久化；重启使用用户权重；切换中旧查询继续使用旧版向量', async t => {
  const dir = temp(t), disposed = []
  let finishOld, notifyOld
  const oldWaiting = new Promise(resolve => { finishOld = resolve })
  const oldStarted = new Promise(resolve => { notifyOld = resolve })
  const loader = async modelDir => {
    const isNew = modelDir.includes(path.join('versions', 'new'))
    const model = async texts => {
      if (texts.includes('等待问题')) { notifyOld(); await oldWaiting }
      return { tolist: () => texts.map(() => Array.from({ length: 512 }, (_, i) => i === (isNew ? 1 : 0) ? 1 : 0)) }
    }
    model.dispose = () => disposed.push(modelDir)
    return model
  }
  const options = { trainingDir: dir, baseDir: path.join(dir, 'base'), checkpointDir: path.join(dir, 'base'), loader }
  const embedding = createLocalGraphEmbedding(options)
  const search = createGraphVectorSearch({ cacheFile: path.join(dir, 'cache.json'), localEmbedding: embedding })
  const nodes = [{ id: 'A', descriptions: ['内容'] }]
  const old = await search.ready(nodes)
  const baseId = embedding.id
  await assert.rejects(embedding.activate({ version: 'missing', trainedThrough: 1 }))
  assert.equal(embedding.id, baseId)
  const modelDir = path.join(dir, 'versions', 'new', 'model')
  for (const file of [...Object.keys(LOCAL_EMBEDDING_FILES), 'model.safetensors']) {
    fs.mkdirSync(path.dirname(path.join(modelDir, file)), { recursive: true })
    fs.writeFileSync(path.join(modelDir, file), 'fixture')
  }
  const oldQuery = search.search('等待问题', old)
  await oldStarted
  await embedding.activate({ version: 'new', trainedThrough: 2 })
  // 切换后、索引换代前，旧 prepared 仍使用旧版查询，不会把新旧向量混用。
  assert.deepEqual((await search.search('问题', old)).map(p => p.id), ['A'])
  const current = await search.ready(nodes)
  assert.deepEqual((await search.search('问题', current)).map(p => p.id), ['A'])
  assert.notEqual(current.state.namespace, old.state.namespace)
  await assert.rejects(search.search('问题', old), /重新准备/)
  assert.equal(disposed.length, 0) // 索引换代也不能销毁正在被查询使用的旧推理会话。
  finishOld()
  assert.deepEqual((await oldQuery).map(p => p.id), ['A'])
  assert.equal(disposed.length, 1)
  const restarted = createLocalGraphEmbedding(options)
  assert.equal(restarted.id, embedding.id)
  assert.equal(restarted.trainedThrough, 2)
  assert.equal(restarted.checkpointDir, modelDir)
})

test('新模型启用后通知后台补读者向量，不阻塞训练完成，补建失败也不回滚训练', async t => {
  const dir = temp(t), runtimeDir = path.join(dir, 'runtime'), checkpointDir = path.join(dir, 'base')
  fs.mkdirSync(path.join(runtimeDir, 'python'), { recursive: true })
  fs.writeFileSync(path.join(runtimeDir, 'python', 'python.exe'), '')
  fs.mkdirSync(checkpointDir)
  fs.writeFileSync(path.join(checkpointDir, 'model.safetensors'), '')
  const seen = [], logs = []
  let failHook
  const hook = new Promise((resolve, reject) => { failHook = reject })
  const embedding = { id: 'base', checkpointDir, trainedThrough: 0, async activate({ trainedThrough }) {
    this.id = 'new-model'; this.trainedThrough = trainedThrough
  } }
  const training = createEmbeddingTraining({ dir, runtimeDir, embedding, minQuestions: 2, delayMs: 100000,
    runWorker: async () => {}, log: line => logs.push(line),
    onActivated: info => { seen.push(info); return hook } })
  t.after(() => training.close())
  training.record(feedback)
  training.record({ ...feedback, question: '第二个不同的问题', retrievalQuery: undefined })
  // 回调还挂着，训练仍算完成；否则向量补建的几十秒会卡住下一轮训练。
  assert.equal(await training.trainNow(), true)
  assert.deepEqual(seen, [{ previousModelId: 'base', modelId: 'new-model', trainedThrough: 2 }])
  failHook(Error('向量补建失败'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(embedding.trainedThrough, 2)
  assert.equal(embedding.id, 'new-model')
  assert.ok(logs.some(line => line.includes('向量补建失败')))
})
