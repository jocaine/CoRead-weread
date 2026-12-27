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
  indexReaderNode,
  writeReaderIndex,
  readReaderIndex,
} from '../lib/reader-index.js'

function verificationReply(prompt) {
  const batch = JSON.parse(prompt.trim().split('\n').at(-1))
  return batch.map(({ id }) => JSON.stringify({ id, verdict: 'supported', reason: '有原文支持', repairedText: '' })).join('\n')
}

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

test('indexReaderNode：新节点按讨论原文提炼进读者库，重复调用不再花模型，损坏文件不覆盖', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-index-node-'))
  try {
    const file = path.join(dir, 'reader-index.json')
    const node = { id: 'n_new', closedAt: 456, discussions: [{ excerpts: [{ q: '我为什么总想找反例？', a: '你想检验自己的判断。' }] }] }
    let calls = 0
    const callLLM = async (prompt, maxTokens) => {
      calls++
      if (prompt.includes('读者库的证据复核员')) return verificationReply(prompt)
      assert.match(prompt, /我为什么总想找反例/)
      assert.equal(maxTokens, 4096)
    return JSON.stringify({ thinking_style: [{ text: '用户习惯用反例检验自己的判断。', source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1', quote: '我为什么总想找反例' }] }] })
    }
    const first = await indexReaderNode(node, { callLLM, indexFile: file })
    assert.equal(first.changed, true)
    assert.equal(first.index.nodes.length, 1)
    assert.equal(first.index.nodes[0].nodeId, 'n_new')
    assert.equal(first.index.nodes[0].closedAt, 456)
    assert.deepEqual(first.index.nodes[0].aspects.thinking_style.map(x => x.text), ['用户习惯用反例检验自己的判断。'])
    const second = await indexReaderNode(node, { callLLM, indexFile: file })
    assert.equal(calls, 2, '生成和证据复核各调用一次；已有材料时跳过模型调用')
    assert.equal(second.changed, false)
    assert.equal(second.index.nodes.length, 1)
    const bare = { id: 'n_bare', closedAt: 12, discussions: [] }
    const third = await indexReaderNode(bare, { callLLM, indexFile: file })
    assert.equal(third.changed, true, '没有讨论原文的节点也写一条空材料记录，避免反复扫到')
    assert.equal(third.index.nodes.length, 2)
    assert.equal(calls, 2)
    const corrupt = path.join(dir, 'broken.json')
    fs.writeFileSync(corrupt, '{ not json')
    await assert.rejects(indexReaderNode(node, { callLLM, indexFile: corrupt }), /不可读/)
    assert.equal(fs.readFileSync(corrupt, 'utf8'), '{ not json', '损坏的读者库不能被覆盖')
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

test('读者库记录可按本地收口日期与关键词先筛，无时间的材料只在没填时间时保留', () => {
  const index = normalizeReaderIndex({ nodes: [
    { nodeId: 'old', closedAt: new Date(2026, 7, 31, 23, 59).getTime(),
      aspects: { interests: [{ text: '工业园区走访' }], values: [{ text: '重视具体事实' }] } },
    { nodeId: 'boundary', closedAt: new Date(2026, 8, 26, 1).getTime(),
      aspects: { interests: [{ text: '当天记录' }] } },
    { nodeId: 'late', closedAt: new Date(2026, 9, 19, 12).getTime(),
      aspects: { interests: [{ text: '组织方案' }, { text: '亲身讨薪经历' }] } },
    { nodeId: 'undated', aspects: { interests: [{ text: '工业园区走访无日期' }] } },
  ] })
  const nodesOf = records => [...new Set(records.map(r => r.nodeId))]
  assert.equal(readerIndexRecords(index).length, 6)
  assert.deepEqual(nodesOf(readerIndexRecords(index, { after: '2026-09-26' })), ['boundary', 'late'])
  assert.deepEqual(nodesOf(readerIndexRecords(index, { before: '2026-09-26' })), ['old', 'boundary'])
  assert.deepEqual(nodesOf(readerIndexRecords(index, { after: '2026-09-26', before: '2026-09-26' })), ['boundary'])
  assert.deepEqual(nodesOf(readerIndexRecords(index, { keywords: ['工业园区'] })), ['old', 'undated'])
  assert.deepEqual(nodesOf(readerIndexRecords(index, { after: '2026-09-26', keywords: ['组织方案', '讨薪'] })), ['late'])
  assert.throws(() => readerIndexRecords(index, { after: '2026-02-30' }), /after 不是有效日期/)
  assert.throws(() => readerIndexRecords(index, { before: '20260926' }), /YYYY-MM-DD/)
  assert.throws(() => readerIndexRecords(index, { keywords: 7 }), /关键词|keywords/)
})

test('读者库向量检索按日期筛，关键词只补入命中材料、不排除语义主结果', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vectors-filter-'))
  try {
    const localVectors = {
      '旧材料实地观察': [1, 0], '新材料工业园区': [0.6, 0.8], '新材料日常生活': [0, 1], '无日期实地观察': [1, 0], query: [1, 0],
    }
    const fetchImpl = (_, { body }) => {
      const { input } = JSON.parse(body)
      return Promise.resolve(Response.json({ data: input.map((text, index) => ({ index, embedding: localVectors[text] || [0, 1] })) }))
    }
    const index = normalizeReaderIndex({ nodes: [
      { nodeId: 'old_strong', closedAt: new Date(2026, 7, 31, 12).getTime(), aspects: { interests: [{ text: '旧材料实地观察' }] } },
      { nodeId: 'new_weak', closedAt: new Date(2026, 9, 1, 12).getTime(), aspects: { interests: [{ text: '新材料工业园区' }] } },
      { nodeId: 'new_other', closedAt: new Date(2026, 9, 2, 12).getTime(), aspects: { interests: [{ text: '新材料日常生活' }] } },
      { nodeId: 'undated', aspects: { interests: [{ text: '无日期实地观察' }] } },
    ] })
    const search = createReaderIndexSearch({ cacheFile: path.join(dir, 'vectors.json'), fetchImpl, config })
    const all = await search.search(index, 'query', { aspects: 'interests' })
    assert.deepEqual(all.map(m => m.nodeId), ['old_strong', 'undated', 'new_weak', 'new_other'])
    const recent = await search.search(index, 'query', { aspects: 'interests', after: '2026-09-01' })
    assert.deepEqual(recent.map(m => m.nodeId), ['new_weak', 'new_other'])
    // 关键词不再把不含词的语义主结果筛掉；即使填了一个一篇都没命中的词，主结果仍完整。
    const keyword = await search.search(index, 'query', { aspects: 'interests', keywords: ['不存在的词'] })
    assert.deepEqual(keyword.map(m => m.nodeId), ['old_strong', 'undated', 'new_weak', 'new_other'])
    const both = await search.search(index, 'query', { aspects: 'interests', after: '2026-09-02', keywords: ['日常生活'] })
    assert.deepEqual(both.map(m => m.nodeId), ['new_weak', 'new_other'])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('关键词能把语义排名30以外的字面命中补进候选（最多8条），并标明 supplement', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vectors-supplement-'))
  try {
    const high = Array.from({ length: 32 }, (_, i) => ({ nodeId: 'high' + i, closedAt: 10 + i, aspects: { interests: [{ text: '高相关材料' + i }] } }))
    const index = normalizeReaderIndex({ nodes: [
      ...high,
      { nodeId: 'keyword_tail', closedAt: 100, aspects: { interests: [{ text: '它在很后面但出现漯河' }] } },
    ] })
    const vectors = { query: [1, 0] }
    for (const n of index.nodes) vectors[n.aspects.interests[0].text] = n.nodeId === 'keyword_tail' ? [0.1, Math.sqrt(0.99)] : [1, 0]
    const fetchImpl = (_, { body }) => {
      const { input } = JSON.parse(body)
      return Promise.resolve(Response.json({ data: input.map((text, index) => ({ index, embedding: vectors[text] || [1, 0] })) }))
    }
    const search = createReaderIndexSearch({ cacheFile: path.join(dir, 'vectors.json'), fetchImpl, config })
    const plain = await search.search(index, 'query', { aspects: 'interests' })
    assert.equal(plain.length, 30)
    assert.ok(!plain.some(m => m.nodeId === 'keyword_tail'), '未填关键词时，排在30名外不返回')
    const withKeyword = await search.search(index, 'query', { aspects: 'interests', keywords: ['漯河'] })
    assert.equal(withKeyword.length, 31)
    const extra = withKeyword.at(-1)
    assert.equal(extra.nodeId, 'keyword_tail')
    assert.equal(extra.supplement, true)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('估算的收口日期以 closedAtEstimated 随材料保留到检索结果，普通日期不带此标记', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-estimated-'))
  try {
    const fetchImpl = (_, { body }) => {
      const { input } = JSON.parse(body)
      return Promise.resolve(Response.json({ data: input.map((text, index) => ({ index, embedding: [1, 0] })) }))
    }
    let index = replaceReaderNode(emptyReaderIndex(), { nodeId: 'n_est', closedAt: 123, closedAtEstimated: true, aspects: { interests: ['估算日期材料'] } })
    index = replaceReaderNode(index, { nodeId: 'n_plain', closedAt: 456, aspects: { interests: ['普通日期材料'] } })
    assert.equal(index.nodes.find(n => n.nodeId === 'n_est').closedAtEstimated, true)
    assert.equal(index.nodes.find(n => n.nodeId === 'n_plain').closedAtEstimated, undefined)
    const recs = readerIndexRecords(index, { aspects: 'interests' })
    assert.equal(recs.find(r => r.nodeId === 'n_est').closedAtEstimated, true)
    assert.equal(recs.find(r => r.nodeId === 'n_plain').closedAtEstimated, undefined)
    const search = createReaderIndexSearch({ cacheFile: path.join(dir, 'vectors.json'), fetchImpl, config })
    const matches = await search.search(index, 'query', { aspects: 'interests' })
    assert.equal(matches.find(m => m.nodeId === 'n_est').closedAtEstimated, true)
    assert.equal(matches.find(m => m.nodeId === 'n_plain').closedAtEstimated, undefined)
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
      if (prompt.includes('读者库的证据复核员')) return verificationReply(prompt)
      assert.match(prompt, /AI 单方面提出/)
      assert.match(prompt, /quote/)
      return '```json\n{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":"1","quote":"我想知道工人能不能参与决策"}]}]}\n```'
    },
  })
  assert.deepEqual(result.interests[0], {
    text: '用户关心工人能否参与制度决策', source: 'user', certainty: 'direct',
    evidence: [{ kind: 'question', ref: '1', quote: '我想知道工人能不能参与决策' }], order: 0,
  })
  assert.deepEqual(result.values, [])
  assert.deepEqual(Object.keys(result), READER_ASPECTS.map(item => item.id))
})

test('模型在完整 JSON 后多吐一个右花括号时，取能独立解析的对象而不是丢弃整次结果', async () => {
  const result = await deriveReaderMaterials([
    { q: '我想知道工人能不能参与决策', a: '可以从组织权角度分析。' },
  ], {
    callLLM: async prompt => prompt.includes('读者库的证据复核员') ? verificationReply(prompt) : '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":1,"quote":"我想知道工人能不能参与决策"}]}]}\n\n}',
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
    callLLM: async prompt => prompt.includes('读者库的证据复核员') ? verificationReply(prompt) : '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":1,"quote":"我想知道工人能不能参与决策"},{"kind":"assistant","ref":"1"},{"kind":"question","ref":"9"}]}]}',
  })
  assert.deepEqual(result.interests[0].evidence, [{ kind: 'question', ref: '1', quote: '我想知道工人能不能参与决策' }])
})

test('evidence 的 quote 必须逐字出现在所引用户提问里，编的或改写的 quote 不算证据', async () => {
  const excerpts = [{ q: '我想知道工人能不能参与决策', a: '可以从组织权角度分析。' }]
  for (const quote of ['用户关心工人能否参与制度决策', '工人不能参与决策', '我想知道工人……参与决策', '']) {
    await assert.rejects(() => deriveReaderMaterials(excerpts, {
      callLLM: async () => JSON.stringify({ interests: [{ text: '用户关心工人能否参与制度决策', source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1', quote }] }] }),
    }), /缺少可核对的用户提问证据/)
  }
  await assert.rejects(() => deriveReaderMaterials(excerpts, {
    callLLM: async () => '{"interests":[{"text":"用户关心工人能否参与制度决策","source":"user","certainty":"direct","evidence":[{"kind":"question","ref":1}]}]}',
  }), /缺少可核对的用户提问证据/)
})
test('自动证据复核：partial 按改稿替换并复审，空改稿删除，全部通过后才返回', async () => {
  const excerpts = [{ q: '我想知道去工地看看', a: '可以先去工地看看。' }]
  let verifies = 0
  const result = await deriveReaderMaterials(excerpts, {
    maxTokens: 4096,
    callLLM: async prompt => {
      if (prompt.includes('读者库的证据复核员')) {
        verifies++
        const batch = JSON.parse(prompt.trim().split('\n').at(-1))
        return batch.map(item => item.text === '用户想去看工地。'
          ? JSON.stringify({ id: item.id, verdict: 'supported', reason: '与引文一致', repairedText: '' })
          : item.text === '用户决定下周去工地。'
            ? JSON.stringify({ id: item.id, verdict: 'partial', reason: '引文没说下周', repairedText: '用户想去看工地。' })
            : JSON.stringify({ id: item.id, verdict: 'unsupported', reason: '引文没有依据', repairedText: '' })).join('\n')
      }
      return JSON.stringify({ interests: [
        { text: '用户决定下周去工地。', source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1', quote: '我想知道去工地看看' }] },
        { text: '用户从未工作过。', source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1', quote: '我想知道去工地看看' }] },
      ] })
    },
  })
  assert.equal(verifies, 2)
  assert.deepEqual(result.interests.map(item => item.text), ['用户想去看工地。'])
})
