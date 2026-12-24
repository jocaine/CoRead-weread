import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DEVDATA_DIR } from '../lib/paths.js'
import { openChatStore } from '../lib/chat-store.js'
import { mergeNodeMetadata } from '../lib/knowledge-graph.js'
import { withReplyAnnotations } from '../lib/reply-annotations.js'
import { backfillClosedAt } from '../scripts/backfill-graph-closed-at.mjs'

function fixture(t, nodes) {
  const scratch = path.join(DEVDATA_DIR, 'scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'closed-at-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const graphFile = path.join(dir, 'graph.json')
  const backupDir = path.join(dir, 'backups')
  const graph = { nodes: nodes.map((n, i) => ({ id: String(i), createdAt: 500, updatedAt: 600, ...n })),
    edges: [{ from: '0', to: '1', kind: 'derived' }], extra: '保留' }
  const original = JSON.stringify(graph)
  fs.writeFileSync(graphFile, original)
  const chatFiles = []
  function addChat(rows) {
    const file = path.join(dir, chatFiles.length + '.db')
    const store = openChatStore(file)
    try {
      for (const [content, answer, ts, props] of rows) {
        const replyTo = store.insertMessage({ conv: 'a', role: 'user', content, ts, ...props })
        store.insertMessage({ conv: 'a', role: 'assistant', replyTo, content: answer, ts: ts + 1 })
      }
    } finally { store.close() }
    chatFiles.push(file)
  }
  return { graph, original, backupDir, addChat, read: () => fs.readFileSync(graphFile, 'utf8'),
    run: apply => backfillClosedAt({ graphFile, chatFiles, backupDir, apply }) }
}

const node = (q, a, props) => ({ discussions: [{ excerpts: [{ q, a }], ...props }] })

test('只补末轮提问的时间，先备份，重复执行和后台再存图都保留结果', t => {
  const first = { q: '第一问', a: '第一答' }
  const f = fixture(t, [
    { discussions: [{ excerpts: [first, { q: '追问', a: '答二' }] }] },
    { discussions: [{ excerpts: [first, { q: '原记录缺失', a: '旧回答' }] }] },
    { ...node('追问', '答二'), closedAt: 30 },
  ])
  f.addChat([['第一问', '第一答', 10], ['追问', '答一', 20], ['追问', '答二', 40]])
  assert.equal(f.run(false).changed, 1)
  assert.equal(f.read(), f.original)
  assert.equal(fs.existsSync(f.backupDir), false)
  const result = f.run(true)
  assert.equal(fs.readFileSync(result.backup, 'utf8'), f.original)
  const written = JSON.parse(f.read())
  const expected = structuredClone(f.graph)
  expected.nodes[0].closedAt = 40
  assert.deepEqual(written, expected)
  assert.equal(mergeNodeMetadata(f.graph, written.nodes), 1)
  assert.deepEqual(f.graph, expected)
  assert.equal(f.run(true).changed, 0)
  assert.equal(fs.readdirSync(f.backupDir).length, 1)
})

test('聊天备份能找回原提问，重复副本只算一次；时间冲突、书号冲突及晚于建图的记录都不猜', t => {
  const f = fixture(t, [node('问题', '回答'), node('重复', '重复答'), node('找回', '找回答'),
    node('太晚', '答'), node('别书', '答', { bookId: 'b' }), node('没回答', '')])
  f.addChat([['问题', '回答', 10], ['重复', '重复答', 20], ['太晚', '答', 510], ['别书', '答', 44]])
  f.addChat([['问题', '回答', 10], ['重复', '重复答', 21], ['找回', '找回答', 15]])
  assert.equal(f.run(true).paired, 2)
  assert.deepEqual(JSON.parse(f.read()).nodes.map(n => n.closedAt), [10, undefined, 15, undefined, undefined, undefined])
})

test('完整引用和书名一致才能单凭旧式问题找回时间；相同的纯文本、别书或缺失引文都不行', t => {
  const raw = '[引用]《一本书》\n> "划线内容"\n\n最后一问'
  const inconsistent = '[引用]《一本书》\n> "其他文字"\n\n划线内容是什么意思'
  const book = { book: '一本书' }
  const f = fixture(t, [node(raw, '重跑的回答', book), node('最后一问', '原答', book),
    node('最后一问', '其他答', book), node(raw, '无关回答', { book: '其他书' }),
    node('普通提问', '不同的答', book), node(inconsistent, '无关的答', book)])
  f.addChat([[raw, '原答', 18, { bookTitle: book.book, selectedText: '划线内容' }],
    [inconsistent, '原答', 28, { bookTitle: book.book, selectedText: '划线内容' }],
    ['普通提问', '原答', 19, { bookTitle: book.book }]])
  assert.equal(f.run(true).quoted, 1)
  assert.deepEqual(JSON.parse(f.read()).nodes.map(n => n.closedAt), [18, 18, undefined, undefined, undefined, undefined])
})

test('只有回复批注的最后一问也能核对，不能只靠回答相同', t => {
  const replyAnnotations = [{ id: 'x', text: '引用句', comment: '为什么？',
    source: { messageId: 1, startOffset: 0, endOffset: 3 } }]
  const question = withReplyAnnotations('', replyAnnotations).trim()
  const f = fixture(t, [node(question, '最后一答'), node('另一个问题', '最后一答')])
  f.addChat([['', '最后一答', 100, { payload: { replyAnnotations } }]])
  assert.equal(f.run(true).paired, 1)
  assert.deepEqual(JSON.parse(f.read()).nodes.map(n => n.closedAt), [100, undefined])
})
