import { buildReaderVectors } from '../scripts/build-reader-vectors.mjs'
import { localGraphEmbedding } from './local-embedding.js'
import { readReaderIndex } from './reader-index.js'
import { READER_VECTOR_CACHE_FILE } from './paths.js'

// 同一模型、同一缓存文件只补一次。模型切换后 namespace 不同，会自动另起一份任务。
const builds = new Map()
const keyOf = (cacheFile, modelId) => cacheFile + '\n' + modelId

/**
 * 给当前本地模型补算全部读者材料的检索向量。
 * 只查不写的检索入口遇到缺向量时调用它等待，训练启用新模型后也会在后台调用一次。
 * 调用方给的 embedding 若带 snapshot，则自己留一份引用直到补建结束，避免任务被停止后模型被释放。
 */
export function ensureReaderVectors({ index, cacheFile = READER_VECTOR_CACHE_FILE, embedding = localGraphEmbedding, log = () => {} } = {}) {
  const owned = typeof embedding?.snapshot === 'function'
  const model = owned ? embedding.snapshot() : embedding
  if (!model?.id || typeof model.embed !== 'function') {
    if (owned) model?.dispose?.()
    throw Error('读者向量补建缺少可用的本地模型')
  }
  const key = keyOf(cacheFile, model.id)
  const running = builds.get(key)
  if (running) {
    if (owned) model.dispose?.()
    return running
  }
  let job
  job = Promise.resolve().then(() => buildReaderVectors({
    index: index ?? readReaderIndex(), cacheFile, localEmbedding: model, log,
  })).finally(() => {
    if (builds.get(key) === job) builds.delete(key)
    if (owned) model.dispose?.()
  })
  builds.set(key, job)
  return job
}
