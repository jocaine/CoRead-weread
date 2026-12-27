#!/usr/bin/env node
/**
 * 给读者库的材料补齐向量缓存（data/runtime/reader-vectors.json）。
 *
 *   node agent/scripts/build-reader-vectors.mjs
 *
 * 用的是 CoRead 当前启用的本地嵌入模型（与旧讨论的 graph-vectors.json 同一个模型、同一个向量维度）。
 * 只补缓存里还没有的材料；模型切换或维度变化时，createReaderIndexSearch 会按命名空间重建。
 * 本脚本不调用云端接口，也不改读者库正文。
 */
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { READER_VECTOR_CACHE_FILE } from '../lib/paths.js'
import { createReaderIndexSearch, readerIndexRecords, readReaderIndex } from '../lib/reader-index.js'
import { localGraphEmbedding } from '../lib/local-embedding.js'

const textKey = text => createHash('sha256').update(text).digest('hex')

/** 核对缓存是否覆盖全部材料，并返回可交付的计数。 */
export function verifyReaderVectorCache({ index, cacheFile = READER_VECTOR_CACHE_FILE, modelId }) {
  const records = readerIndexRecords(index)
  const texts = [...new Set(records.map(record => record.descriptions[0].trim()).filter(Boolean))]
  const expected = JSON.stringify([1, 'local', modelId])
  let cache
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) } catch (error) {
    throw new Error(`读者向量缓存不可读：${cacheFile}（${error.message}）`)
  }
  if (cache?.namespace !== expected) throw new Error('读者向量缓存的模型命名空间与当前模型不一致')
  if (!Number.isSafeInteger(cache.dims) || cache.dims <= 0) throw new Error('读者向量缓存缺少有效维度')
  const vectors = cache.vectors && typeof cache.vectors === 'object' ? cache.vectors : {}
  const missing = texts.filter(text => !Object.prototype.hasOwnProperty.call(vectors, textKey(text)))
  if (missing.length) throw new Error(`读者向量缓存缺 ${missing.length} 条材料`)
  // 每条缓存向量解码后必须正好是 dims 个四字节浮点数。
  const bytes = Buffer.from(Object.values(vectors)[0], 'base64')
  if (bytes.length !== cache.dims * 4) throw new Error('读者向量缓存的维度和存储长度不一致')
  return {
    cacheFile, modelId, namespace: expected, dims: cache.dims,
    records: records.length, uniqueTexts: texts.length, cachedVectors: Object.keys(vectors).length,
    bytes: fs.statSync(cacheFile).size,
  }
}

export async function buildReaderVectors({
  index = readReaderIndex(),
  cacheFile = READER_VECTOR_CACHE_FILE,
  localEmbedding = localGraphEmbedding,
  log = line => console.log(`  [读者向量] ${line}`),
} = {}) {
  const search = createReaderIndexSearch({ cacheFile, localEmbedding, log })
  search.prepare(index)
  await search.waitForIndex()
  return verifyReaderVectorCache({ index, cacheFile, modelId: localEmbedding.id })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await buildReaderVectors()
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(`读者向量构建失败：${error.message}`)
    process.exitCode = 1
  } finally {
    localGraphEmbedding.dispose?.()
  }
}
