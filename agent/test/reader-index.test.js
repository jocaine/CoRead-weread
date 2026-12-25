import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  READER_ASPECTS,
  createReaderIndexSearch,
  buildReaderContext,
  deriveReaderMaterials,
  emptyReaderIndex,
  normalizeReaderIndex,
  readerIndexRecords,
  replaceReaderNode,
  writeReaderIndex,
  readReaderIndex,
} from '../lib/reader-index.js'

const config = { configured: true, embedBase: 'https://embed.invalid/v1', embedModel: 'test-model', embedKey: 'test-key' }
const vectors = {
  '工人是否能参与决策': [1, 0],
  '群众是否承担制度成本': [0.8, 0.6],
  '用户为什么想读这本书': [0, 1],
  query: [1, 0],
}

function fakeFetch(_, { body }) {
  const { input } = JSON.parse(body)
  return Promise.resolve(Response.json({ data: input.map((text, index) => ({ index, embedding: vectors[text] || [0, 1] })) }))
}

test('读者库固定九个方面，空方面不生成材料', () => {
  assert.equal(READER_ASPECTS.length, 9)
  const index = replaceReaderNode(emptyReaderIndex(), {
    nodeId: 'n_a', closedAt: 100,
    aspects: { interests: [{ text: '工人是否能参与决策', source: 'user', certainty: 'direct' }] },
  })
  const node = index.nodes[0]
  assert.equal(node.aspects.interests.length, 1)
  assert.equal(node.aspects.values.length, 0)
  assert.equal(node.closedAt, 100)
})

test('同一节点可以在同一方面保存多条材料，写回后仍按节点组织', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-index-'))
  try {
    const file = path.join(dir, 'reader-index.json')
    const index = replaceReaderNode(emptyReaderIndex(), {
      nodeId: 'n_a',
      aspects: { interests: ['工人是否能参与决策', '群众是否承担制度成本'] },
    })
    writeReaderIndex(index, file)
    const loaded = readReaderIndex(file)
    assert.equal(loaded.nodes.length, 1)
    assert.deepEqual(loaded.nodes[0].aspects.interests.map(x => x.text), ['工人是否能参与决策', '群众是否承担制度成本'])
    assert.equal(readerIndexRecords(loaded, { aspects: 'interests' }).length, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('读者库检索返回材料所属节点、方面和收口时间', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vectors-'))
  try {
    const index = replaceReaderNode(emptyReaderIndex(), {
      nodeId: 'n_a', closedAt: 123,
      aspects: { interests: ['工人是否能参与决策'], values: ['群众是否承担制度成本'] },
    })
    const search = createReaderIndexSearch({ cacheFile: path.join(dir, 'vectors.json'), fetchImpl: fakeFetch, config })
    const matches = await search.search(index, 'query', { aspects: 'interests' })
    assert.equal(matches.length, 1)
    assert.equal(matches[0].nodeId, 'n_a')
    assert.equal(matches[0].aspect, 'interests')
    assert.equal(matches[0].closedAt, 123)
    assert.equal(matches[0].matchedText, '工人是否能参与决策')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('读者库检索按相似度递减交付，而不是沿用索引顺序', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vectors-order-'))
  try {
    const fetchImpl = (_, { body }) => {
      const { input } = JSON.parse(body)
      const localVectors = { 低相关材料: [0, 1], 高相关材料: [1, 0], query: [1, 0] }
      return Promise.resolve(Response.json({ data: input.map((text, index) => ({ index, embedding: localVectors[text] || [0, 1] })) }))
    }
    const index = replaceReaderNode(emptyReaderIndex(), {
      nodeId: 'n_a', closedAt: 123,
      aspects: { interests: ['低相关材料', '高相关材料'] },
    })
    const search = createReaderIndexSearch({ cacheFile: path.join(dir, 'vectors.json'), fetchImpl, config })
    const matches = await search.search(index, 'query', { aspects: 'interests' })
    assert.deepEqual(matches.map(item => item.matchedText), ['高相关材料', '低相关材料'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('坏方面被拒绝，坏数据被丢弃而不污染读者库', () => {
  assert.throws(() => readerIndexRecords(emptyReaderIndex(), { aspects: 'unknown' }), /方面无效/)
  const index = normalizeReaderIndex({ nodes: [{ nodeId: 'n_a', aspects: { interests: ['', null, { text: '有效材料' }] } }, null] })
  assert.deepEqual(index.nodes[0].aspects.interests.map(x => x.text), ['有效材料'])
})

test('查到的材料按节点和收口时间重新组织，供当前任务临时归纳', () => {
  const context = buildReaderContext([
    { nodeId: 'n_b', closedAt: 200, aspect: 'interests', matchedText: '后来的问题' },
    { nodeId: 'n_a', closedAt: 100, aspect: 'thinking_style', matchedText: '较早的思考方式' },
    { nodeId: 'n_b', closedAt: 200, aspect: 'interests', matchedText: '后来的问题' },
  ])
  assert.deepEqual(context.map(node => node.nodeId), ['n_a', 'n_b'])
  assert.deepEqual(context[1].aspects.interests.map(item => item.text), ['后来的问题'])
})

test('读者材料提炼允许方面为空，并拒绝把 AI 单方面话题当成固定结论', async () => {
  const result = await deriveReaderMaterials([
    { q: '我想知道工人能不能参与决策', a: '可以从组织权角度分析。' },
  ], {
    callLLM: async prompt => {
      assert.match(prompt, /AI 单方面提出/)
      return '```json\n{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":"1"}]}]}\n```'
    },
  })
  assert.deepEqual(result.interests[0], {
    text: '用户关心工人能否参与制度决策', source: 'user', certainty: 'direct',
    evidence: [{ kind: 'question', ref: '1' }], order: 0,
  })
  assert.deepEqual(result.values, [])
  assert.deepEqual(Object.keys(result), READER_ASPECTS.map(item => item.id))
})

test('模型在完整 JSON 后多吐一个右花括号时，取能独立解析的对象而不是丢弃整次结果', async () => {
  const result = await deriveReaderMaterials([
    { q: '我想知道工人能不能参与决策', a: '可以从组织权角度分析。' },
  ], {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":1}]}]}\n\n}',
  })
  assert.equal(result.interests[0].text, '用户关心工人能否参与制度决策')
})

test('没有可核对用户提问证据的材料被拒绝重生成，合法证据保留为文字 ref', async () => {
  const excerpts = [{ q: '我想知道工人能不能参与决策', a: '可以从组织权角度分析。' }]
  await assert.rejects(() => deriveReaderMaterials(excerpts, {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct"}]}',
  }), /缺少可核对的用户提问证据/)
  await assert.rejects(() => deriveReaderMaterials(excerpts, {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"assistant","ref":"1"}]}]}',
  }), /缺少可核对的用户提问证据/)
  await assert.rejects(() => deriveReaderMaterials(excerpts, {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":"ref1"}]}]}',
  }), /缺少可核对的用户提问证据/)
  const result = await deriveReaderMaterials(excerpts, {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":1},{"kind":"assistant","ref":"1"},{"kind":"question","ref":"9"}]}]}',
  })
  assert.deepEqual(result.interests[0].evidence, [{ kind: 'question', ref: '1' }])
})
