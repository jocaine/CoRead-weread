import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { askReader } from '../lib/ask-reader.js'
import { ensureReaderVectors } from '../lib/reader-vector-sync.js'
import { emptyReaderIndex, replaceReaderNode } from '../lib/reader-index.js'

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vector-sync-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const toolCall = (id, name, args) => ({
  role: 'assistant', content: null, tool_calls: [{ type: 'function', id, function: { name, arguments: JSON.stringify(args) } }],
})

function fakeEmbedding(id, { delay = 0 } = {}) {
  const counts = { embedded: 0, snapshots: 0, disposed: 0 }
  return {
    counts,
    snapshot() {
      counts.snapshots++
      return {
        id,
        async embed(texts) {
          counts.embedded += texts.length
          if (delay) await new Promise(resolve => setTimeout(resolve, delay))
          return texts.map(text => Float32Array.from([text.length, 1]))
        },
        dispose() { counts.disposed++ },
      }
    },
  }
}

test('模型换掉后同一缓存和模型只补一次，补完全部材料并写入新模型标签', async t => {
  const dir = temp(t), cacheFile = path.join(dir, 'reader-vectors.json')
  const index = replaceReaderNode(emptyReaderIndex(), {
    nodeId: 'n_a', closedAt: 100,
    aspects: { interests: [{ text: '工人是否能参与决策' }, { text: '群众是否承担制度成本' }], values: [{ text: '看重程序是否清楚' }] },
  })
  // 旧模型留下的缓存即使文件还在，也不能拿来解释新模型的查询。
  fs.writeFileSync(cacheFile, JSON.stringify({ namespace: JSON.stringify([1, 'local', 'old-model']), dims: 2, vectors: {} }))
  const embedding = fakeEmbedding('new-model', { delay: 5 })
  const first = ensureReaderVectors({ index, cacheFile, embedding, log: () => {} })
  const second = ensureReaderVectors({ index, cacheFile, embedding, log: () => {} })
  assert.equal(second, first, '同一模型并发补建应等待同一份任务')
  const result = await first
  assert.equal(result.cachedVectors, 3)
  assert.equal(embedding.counts.embedded, 3)
  assert.equal(embedding.counts.snapshots, 2)
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).namespace, JSON.stringify([1, 'local', 'new-model']))
  // 已经补齐时再调用不会重新算向量。
  await ensureReaderVectors({ index, cacheFile, embedding, log: () => {} })
  assert.equal(embedding.counts.embedded, 3)
})

test('读者检索缺向量时先补全再接着查，不把缺向量的异常直接交给代读', async t => {
  const dir = temp(t)
  const files = {
    API_CONFIG_FILE: path.join(dir, 'api.json'), ENV_FILE: path.join(dir, 'env'),
    READER_INDEX_FILE: path.join(dir, 'reader-index.json'), GRAPH_FILE: path.join(dir, 'graph.json'),
    READER_VECTOR_CACHE_FILE: path.join(dir, 'reader-vectors.json'),
  }
  const text = '用户习惯用反例检验自己的判断'
  fs.writeFileSync(files.API_CONFIG_FILE, JSON.stringify({ apiBase: 'https://test.invalid', apiKey: 'example', model: 'test' }))
  fs.writeFileSync(files.ENV_FILE, '')
  fs.writeFileSync(files.GRAPH_FILE, JSON.stringify({ nodes: [
    { id: 'n_a', closedAt: 5, discussions: [{ book: '例书', excerpts: [{ q: text }] }] },
  ] }))
  fs.writeFileSync(files.READER_INDEX_FILE, JSON.stringify({ version: 1, nodes: [{
    nodeId: 'n_a', closedAt: 5,
    aspects: { thinking_style: [{ text, source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: 1 }] }] },
  }] }))
  fs.writeFileSync(files.READER_VECTOR_CACHE_FILE, JSON.stringify({
    namespace: JSON.stringify([1, 'local', 'old-model']), dims: 2, vectors: {},
  }))
  const embedding = fakeEmbedding('new-model')
  const updates = [], requests = []
  const messages = [
    toolCall('s', 'search_thinking_style', { question: '读者如何用反例检验自己的判断？', purpose: '查证读者的思考习惯，核对这条判断有没有历史依据' }),
    toolCall('e', 'read_reader_evidence', { refs: ['R1'], purpose: '核对这条关于习惯的原话是否来自读者本人' }),
    { role: 'assistant', content: '“' + text + '”[R1]' },
  ]
  const result = await askReader('我平时怎样检验自己的判断？', {
    files, embedding,
    onIndexUpdate: () => updates.push('reader-index'),
    async fetchImpl(url, request) {
      assert.equal(url, 'https://test.invalid/chat/completions')
      requests.push(JSON.parse(request.body))
      assert.ok(messages.length, '请求次数超出预期')
      return Response.json({ choices: [{ message: messages.shift() }] })
    },
  })
  assert.equal(result.answer, '“' + text + '”[R1]')
  assert.equal(requests.length, 3)
  assert.deepEqual(updates, ['reader-index'], '只报一次“正在更新索引”')
  assert.equal(embedding.counts.embedded, 2, '一次补材料，一次查问题')
  assert.equal(JSON.parse(fs.readFileSync(files.READER_VECTOR_CACHE_FILE, 'utf8')).namespace, JSON.stringify([1, 'local', 'new-model']))
})

test('侧栏认识正在更新索引这个步骤', () => {
  const sidebar = fs.readFileSync(new URL('../../extension/sidebar.js', import.meta.url), 'utf8')
  assert.match(sidebar, /readerIndex: '正在更新索引'/)
  assert.match(sidebar, /d\.step === 'reader-index' \? THINKING_COPY\.readerIndex/)
})
