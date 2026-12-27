#!/usr/bin/env node
/**
 * node agent/scripts/guess-reading-motive.mjs "《书名》" [--index-trial] [--free] [--json]
 * 只读。使用 CoRead 配置的对话模型；书名、选中的摘要和原始提问会交给它。
 * 默认标准输出只放模型原文，工具摘要走标准错误。--json 含原始提问，仅供本机核对。
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { localGraphEmbedding } from '../lib/local-embedding.js'
import { selectMotiveHistory } from '../lib/reading-motive.js'
import { ASK_TASK, runReaderTask, runReaderCli } from './ask-reader.mjs'

export { readerCompletion } from './ask-reader.mjs'

export async function guessReadingMotive(title, source) {
  const input = `我最近想读《${title.replace(/^《|》$/g, '')}》，你猜猜我为什么有读这本书的欲望？`
  const result = await runReaderTask(input, {
    task: ASK_TASK,
    historyInput: title,
    selectHistory: selectMotiveHistory,
  }, source)
  return { title, ...result }
}

export function main(argv, source) {
  return runReaderCli(argv, source, { script: 'guess-reading-motive.mjs', inputLabel: '《书名》', run: guessReadingMotive })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error('阅读动机调查失败：' + error.message)
    process.exitCode = 1
  } finally {
    localGraphEmbedding.dispose()
  }
}
