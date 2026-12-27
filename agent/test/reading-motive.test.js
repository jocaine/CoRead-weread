import test from 'node:test'
import assert from 'node:assert/strict'
import { readerCompletion, main } from '../scripts/guess-reading-motive.mjs'
import { selectMotiveHistory } from '../lib/reading-motive.js'
import { ASK_TASK } from '../scripts/ask-reader.mjs'
import { createReaderIndexSearch } from '../lib/reader-index.js'
import { collectNodeExcerpts } from '../scripts/backfill-reader-index.mjs'

const source = (id, closedAt, book = '其他书', q = '用户的提问') => ({
  id, closedAt, discussions: [{ book, excerpts: [{ q }] }],
})
const indexFor = nodes => ({
  version: 1, nodes: nodes.map(n => ({ nodeId: n.id, closedAt: n.closedAt, aspects: { interests: [{ text: '内容' }] } })),
})

test('从未讨论过的新书保留无时间的节点，排除直接提到该书的提问及材料，原库不变', () => {
  const nodes = [source('one', 5), source('two', undefined), source('three', 8, '其他书', '我想读《例书》'), source('four', 9)]
  const index = indexFor(nodes)
  index.nodes[3].aspects.interests[0].text = '读者喜欢《例书》'
  const result = selectMotiveHistory('《例书》', index, { nodes })
  assert.deepEqual(result.index.nodes.map(n => n.nodeId), ['one', 'two'])
  assert.deepEqual(result.history, { available: 2, excluded: 2, before: null, sameBook: 0 })
  assert.equal(index.nodes.length, 4)
})

test('回测排除整本书、首次同书讨论同时及之后的节点、时间不明的节点和找不到原文的节点', () => {
  const nodes = [source('before', 1), source('first', 10, '例书.pdf'), source('same', 10),
    source('after', 11), source('again', 13, '例书：副标题'), source('undated', undefined)]
  const index = indexFor([...nodes, source('missing', 4)])
  const result = selectMotiveHistory('《例书》', index, { nodes })
  assert.deepEqual(result.index.nodes.map(n => n.nodeId), ['before'])
  assert.equal(result.history.sameBook, 2)
  assert.equal(result.history.before, new Date(10).toISOString())
  assert.throws(() => selectMotiveHistory('《》', index, { nodes }), /有效书名/)
})

test('回看问题与生成读者材料时共用提问编号，不能跳过仅剩回答的轮次', () => {
  const node = { discussions: [{ excerpts: [{ q: ' ' }, { a: '仅剩回答' }] }, { excerpts: [{ q: '问题二' }] }] }
  assert.equal(collectNodeExcerpts(node)[1].q, '问题二')
})

test('只读查询缺少向量时不会触发构建或写回', async () => {
  let invoked = false
  const engine = createReaderIndexSearch({
    readOnly: true, cacheFile: null, localEmbedding: { id: 'mock', embed: () => { invoked = true } },
  })
  const index = indexFor([source('a', 1)])
  await assert.rejects(engine.search(index, '内容', { aspects: ['interests'] }), /缺少 1 条/)
  assert.equal(invoked, false)
})

const config = { apiBase: 'https://test.invalid', apiKey: 'not-a-real-key', model: 'deepseek-test' }
const input = { system: ASK_TASK, messages: [{ role: 'user', content: '我最近想读《测试书》，你猜猜我为什么有读这本书的欲望？' }], tools: [{ type: 'function' }], toolChoice: 'auto' }

test('模型收到独立任务与书名，返回工具请求不改写；记录用量不包含私钥', async () => {
  const usage = []
  const message = { role: 'assistant', tool_calls: [{ id: 'test' }] }
  const complete = readerCompletion(config, {
    usage,
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body)
      assert.equal(url, config.apiBase + '/chat/completions')
      assert.deepEqual(body.messages, [{ role: 'system', content: ASK_TASK }, ...input.messages])
      assert.deepEqual(body.tools, input.tools)
      assert.equal(body.tool_choice, 'auto')
      assert.equal(body.thinking.type, 'enabled')
      assert.equal(body.temperature, undefined)
      assert.equal(body.max_tokens, 8192)
      assert.ok(!opts.body.includes(config.apiKey))
      return Response.json({ choices: [{ message, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 123 } })
    },
  })
  assert.deepEqual(await complete(input), message)
  assert.equal(usage[0].input, 123)
  assert.ok(!JSON.stringify(usage).includes(config.apiKey))
})

test('模型失败时不泄露响应体、不把截断的答案或思考草稿交给用户', async () => {
  for (const [response, error] of [
    [new Response(config.apiKey, { status: 401 }), /^Error: 对话模型请求失败，HTTP 401$/],
    [Response.json({ choices: [{ finish_reason: 'length', message: { content: '半句话' } }] }), /截断/],
    [Response.json({ choices: [{}] }), /有效消息/],
  ]) {
    await assert.rejects(readerCompletion(config, { fetchImpl: async () => response })(input), error)
  }
})

test('命令只接收一个书名和可选的本地记录开关，不能附带人工猜测', async () => {
  for (const argv of [[], ['--json'], ['标题', '额外猜测'], ['--unknown']]) await assert.rejects(main(argv), /用法/)
})

test('只为明确没有连接成功的请求重试一次，不能确定送达状态时不重发', async () => {
  for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ECONNRESET']) {
    let attempts = 0
    const complete = readerCompletion(config, {
      fetchImpl: async () => {
        attempts++
        throw new Error('fetch failed', { cause: { code } })
      },
    })
    await assert.rejects(complete(input), new RegExp(code))
    assert.equal(attempts, code === 'ECONNRESET' ? 1 : 2)
  }
})
