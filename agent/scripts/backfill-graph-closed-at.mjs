#!/usr/bin/env node
/**
 * 给旧会意节点补一个收口时间。默认只核对，--apply 才备份并写图。
 * node agent/scripts/backfill-graph-closed-at.mjs [--backup 聊天备份.db] [--apply]
 * 只读本机聊天库。额外来源必须显式指定，避免把别人的备份当成本人的记录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CHAT_DB, DATA_BACKUPS_DIR, GRAPH_FILE } from '../lib/paths.js'
import { openChatStore } from '../lib/chat-store.js'
import { parseMessage } from '../lib/chat-input.js'
import { withReplyAnnotations, replyAnnotationsOf } from '../lib/reply-annotations.js'
import { cleanBookId, cleanBookTitle } from '../lib/knowledge-graph.js'
import { writeFileAtomic } from '../lib/atomic-write.js'

const validTime = t => Number.isSafeInteger(t) && t > 0

// 各聊天库分别按回复指向的消息编号配对。跨库只比较原文和时间，编号可能被复用。
function indexQuestions(files) {
  const index = new Map()
  for (const file of files) {
    const store = openChatStore(file, { readonly: true })
    try {
      const rows = store.listMessages({ roles: ['user', 'assistant'] })
        .filter(m => m.status === 'ok' && validTime(m.timestamp))
      const answers = Map.groupBy(rows.filter(m => m.role === 'assistant' && m.replyTo), m => m.replyTo)
      for (const q of rows) {
        if (q.role !== 'user') continue
        const replies = (answers.get(q.id) || []).filter(a => a.conv === q.conv && a.timestamp >= q.timestamp)
        if (!replies.length) continue
        // 三代存法：原消息、去掉旧式引用头的提问、附带对原回答的批注。
        const parsed = parseMessage(q)
        const intactQuote = parsed.quoted && !!parsed.note && !!parsed.sel && parsed.sel === q.selectedText?.trim()
        const forms = new Set([q.content.trim(), parsed.note.trim(),
          withReplyAnnotations(q.content, replyAnnotationsOf(q), { store }).trim()])
        for (const text of forms) {
          if (!text) continue
          if (!index.has(text)) index.set(text, [])
          index.get(text).push({ q, replies, intactQuote: intactQuote && text === q.content.trim() })
        }
      }
    } finally {
      store.close()
    }
  }
  return index
}

function lastQuestion(node, index) {
  // 最后一问缺失时不能把倒数第二问、回答时间或建图时间当成收口时间。
  const discussion = node.discussions?.at(-1)
  const last = discussion?.excerpts?.at(-1)
  const text = last?.q?.trim()
  const answer = last?.a?.trim()
  if (!text || !answer) return {}
  const cap = validTime(node.createdAt) ? node.createdAt : Infinity
  const bookId = cleanBookId(discussion.bookId)
  const book = cleanBookTitle(discussion.book)
  const pairs = new Set()
  const quoted = new Set()
  for (const { q, replies, intactQuote } of index.get(text) || []) {
    if (bookId && cleanBookId(q.bookId || q.conv) !== bookId) continue
    const eligible = replies.filter(a => a.timestamp <= cap)
    if (eligible.some(a => a.content.trim() === answer)) pairs.add(q.timestamp)
    // 早期重新生成过回答。仅当书和整条旧式提问（含引文）都一致时允许单凭问题恢复。
    if (eligible.length && intactQuote && (bookId || (book && cleanBookTitle(q.bookTitle) === book))) {
      quoted.add(q.timestamp)
    }
  }
  const matches = pairs.size ? pairs : quoted
  if (matches.size !== 1) return {}
  return { time: matches.values().next().value, kind: pairs.size ? 'paired' : 'quoted' }
}

export function backfillClosedAt({ graphFile = GRAPH_FILE, chatFiles = [CHAT_DB],
  backupDir = DATA_BACKUPS_DIR, apply = false } = {}) {
  const original = fs.readFileSync(graphFile)
  const graph = JSON.parse(original.toString('utf8'))
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.edges)) throw new Error('会意图结构不完整，已停止')
  const result = { total: graph.nodes.length, existing: 0, paired: 0, quoted: 0, unknown: 0, changed: 0 }
  const index = indexQuestions(chatFiles)
  for (const node of graph.nodes) {
    if (node.closedAt != null) {
      result.existing++
      continue
    }
    const { time, kind } = lastQuestion(node, index)
    result[kind || 'unknown']++
    if (!time) continue
    node.closedAt = time
    result.changed++
  }
  if (!apply || !result.changed) return result

  const output = JSON.stringify(graph, null, 2)
  fs.mkdirSync(backupDir, { recursive: true })
  const backup = path.join(backupDir, 'knowledge-graph-before-closed-at-' + Date.now() + '.json')
  fs.writeFileSync(backup, original, { flag: 'wx' })
  if (!original.equals(fs.readFileSync(backup))) throw new Error('备份核对失败，未改会意图')
  if (!original.equals(fs.readFileSync(graphFile))) throw new Error('核对期间会意图变动，请重新运行')
  if (!writeFileAtomic(graphFile, output)) throw new Error('会意图写入失败，备份在 ' + backup)
  if (fs.readFileSync(graphFile, 'utf8') !== output) throw new Error('写入后图文件发生变化，请检查备份 ' + backup)
  return { ...result, backup }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const chatFiles = [CHAT_DB]
  let apply = false
  while (args.length) {
    const arg = args.shift()
    if (arg === '--apply') apply = true
    else if (arg === '--backup') {
      const name = args.shift()
      if (!name || name !== path.basename(name) || !name.endsWith('.db')) throw new Error('请指定备份目录中的聊天库文件名')
      chatFiles.push(path.join(DATA_BACKUPS_DIR, name))
    } else throw new Error('未识别的参数 ' + arg)
  }
  console.log(apply ? '写入结果' : '仅核对，未写入', backfillClosedAt({ chatFiles, apply }))
}
