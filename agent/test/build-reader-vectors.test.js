import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildReaderVectors } from '../scripts/build-reader-vectors.mjs'
import { emptyReaderIndex, replaceReaderNode } from '../lib/reader-index.js'

test('读者向量脚本用当前本地模型补齐全部材料，并拒绝缺条目的旧缓存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-vectors-build-'))
  try {
    const cacheFile = path.join(dir, 'reader-vectors.json')
    const index = replaceReaderNode(emptyReaderIndex(), {
      nodeId: 'n_a', closedAt: 100,
      aspects: { interests: ['工人是否能参与决策', '群众是否承担制度成本'], values: ['看重程序是否清楚'] },
    })
    const embedded = []
    const localEmbedding = {
      id: 'fake-local-model',
      async embed(texts) {
        embedded.push(...texts)
        return texts.map(text => Float32Array.from([text.length, 1]))
      },
    }
    const result = await buildReaderVectors({ index, cacheFile, localEmbedding, log: () => {} })
    assert.equal(result.records, 3)
    assert.equal(result.uniqueTexts, 3)
    assert.equal(result.cachedVectors, 3)
    assert.equal(result.dims, 2)
    assert.equal(embedded.length, 3)
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
    assert.equal(cache.namespace, JSON.stringify([1, 'local', 'fake-local-model']))

    // 模拟缓存被人删掉一条：再次构建只补缺的那一条，最终重新通过核对。
    delete cache.vectors[Object.keys(cache.vectors)[0]]
    fs.writeFileSync(cacheFile, JSON.stringify(cache))
    embedded.length = 0
    const repaired = await buildReaderVectors({ index, cacheFile, localEmbedding, log: () => {} })
    assert.equal(repaired.cachedVectors, 3)
    assert.equal(embedded.length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
