#!/usr/bin/env node
/**
 * node agent/scripts/ask-reader.mjs "从过去的讨论看，我如何检验自己是否理解了一个概念？" [--index-trial] [--json]
 * 只读。使用 CoRead 配置的对话模型。问题、选中的摘要和原始提问会交给它。
 * 默认标准输出只放模型原文，工具摘要走标准错误。--json 含原始提问，仅供本机核对。
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import * as paths from '../lib/paths.js'
import { readerAspectLabel } from '../lib/reader-index.js'
import { localGraphEmbedding } from '../lib/local-embedding.js'
import { askReader } from '../lib/ask-reader.js'
export { askReader, ASK_TASK, readerCompletion, runReaderTask } from '../lib/ask-reader.js'

function describeCall({ round, label, args, result, focusQuestion, searchTexts, searchText }) {
  const prefix = '第' + round + '轮 · ' + label
  if (result.error) return prefix + ' · ' + result.error
  const probes = searchTexts ? Object.entries(searchTexts).map(([id, text]) => '\n  模拟材料 · ' + readerAspectLabel(id) + '　' + text).join('')
    : args.indexText ? '\n  模拟材料　' + searchText : ''
  const query = (focusQuestion ? ' · 对照问题 ' + args.focus : '') +
    (args.question ? '\n  待查问题　' + args.question : '') + probes
  if (result.sections) return prefix + query + '\n  返回　' + result.sections.map(s => s.aspect + ' ' + s.hits.length + '/' + s.nodes + ' 个节点').join('，')
  if (result.hits) return prefix + query + '\n  返回　' + result.hits.length + ' 条线索'
  if (result.results) return prefix + '\n  检索词　' + (result.query || args.query) + '\n  返回　' + result.results.length + ' 条网页摘录'
  return prefix + ' · ' + args.refs.join('、') + ' · ' + result.questions.filter(q => q.text).length + ' 条原文'
}

export async function runReaderCli(argv, source, { script, inputLabel, run }) {
  const json = argv.includes('--json')
  const indexTrial = argv.includes('--index-trial') || source?.indexTrial === true
  const args = argv.filter(a => a !== '--json' && a !== '--index-trial')
  const usage = paths.scriptCommand(script) + ' "' + inputLabel + '" [--index-trial] [--json]'
  if (args[0] === '--help') {
    console.log(usage + '\n调用前显示模型给出的选择理由。--index-trial 用模拟的读者材料查找，不写回读者库。\n使用已配置的对话模型。--json 记录调查入口、实际调用与回答，可能含个人阅读材料和提问原文，只供本机核对。')
    return
  }
  if (args.length !== 1 || args[0].startsWith('-') || !args[0].trim()) throw Error('用法 ' + usage)
  const result = await run(args[0].trim(), {
    ...source, indexTrial,
    onReasoning: event => {
      if (!json) {
        console.error('第' + event.round + '轮 · 模型思考')
        console.error(event.text)
      }
      source?.onReasoning?.(event)
    },
    onChoices: batch => {
      if (!json) {
        console.error('第' + batch.round + '轮 · 选择理由' + (batch.choices.length > 1 ? '（同一批选定）' : ''))
        for (const choice of batch.choices) console.error('  ' + choice.label + '　' + choice.purpose)
      }
      source?.onChoices?.(batch)
    },
    onCall: event => {
      if (!json) console.error(describeCall(event))
      source?.onCall?.(event)
    },
  })
  if (!json && !result.trace.length) console.error('本次直接回答，未查询读者资料。')
  console.log(json ? JSON.stringify(result, null, 2) : result.answer)
}

export function main(argv, source) {
  return runReaderCli(argv, source, { script: 'ask-reader.mjs', inputLabel: '你的问题', run: askReader })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error('提问失败：' + error.message)
    process.exitCode = 1
  } finally {
    localGraphEmbedding.dispose()
  }
}
