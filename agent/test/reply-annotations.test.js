import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { parseMessage } from '../lib/chat-input.js'
import { openChatStore } from '../lib/chat-store.js'
import { normalizeReplyAnnotations, withReplyAnnotations, replyAnnotationsOf } from '../lib/reply-annotations.js'

const makeAnnotation = id => ({
  id, text: '相同原文', comment: '这处为什么？',
  source: { messageId: 2, text: '相同原文。相同原文', startOffset: 5, endOffset: 9 },
})

test('注释独立保存，重开数据库仍保留来源编号与重复文字的位置', () => {
  const dir = path.resolve('test/scratch/reply-annotations')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'roundtrip-' + process.pid + '-' + Date.now() + '.db')
  let store = openChatStore(file)
  try {
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    const annotations = normalizeReplyAnnotations([makeAnnotation('a')], { store, conv: 'bookA' })
    const id = store.insertMessage({ conv: 'bookA', role: 'user', content: '继续解释', status: 'pending', payload: { replyAnnotations: annotations } })
    store.close(); store = openChatStore(file)
    const saved = store.listPending()[0]
    assert.equal(saved.id, id)
    assert.equal(saved.content, '继续解释')
    assert.equal(replyAnnotationsOf(saved)[0].source.messageId, 2)
    assert.equal(replyAnnotationsOf(saved)[0].source.startOffset, 5)
    const prompt = withReplyAnnotations(saved.content, replyAnnotationsOf(saved))
    assert.match(prompt, /这处为什么/)
    assert.match(prompt, /"messageId": 2/)
    assert.match(prompt, /逐条回应/)
    store.updateMessage(id, { status: 'failed' })
    const reply = store.insertMessage({ conv: 'bookA', role: 'assistant', content: '失败', status: 'failed', replyTo: id })
    assert.deepEqual(store.retryFailedReply(reply).payload.replyAnnotations, annotations)
  } finally {
    store.close()
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(file + suffix)) fs.unlinkSync(file + suffix)
  }
})

test('拒绝来源不存在、跨对话、选区不匹配、重复编号及越界位置', () => {
  const store = openChatStore(':memory:')
  try {
    store.insertMessage({ conv: 'bookB', role: 'assistant', content: '另一本书' })
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    const good = makeAnnotation('a')
    assert.equal(id, 2)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, messageId: 1 } }], { store, conv: 'bookA' }), /不属于当前对话/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, messageId: 999 } }], { store, conv: 'bookA' }), /不存在/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, endOffset: 90 } }]), /位置无效/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, text: '不一样' }]), /位置无效/)
    assert.throws(() => normalizeReplyAnnotations([good, good]), /重复/)
    assert.deepEqual(normalizeReplyAnnotations(undefined), [])
    assert.equal(withReplyAnnotations('普通消息', []), '普通消息')
  } finally { store.close() }
})

const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
const chatRoute = receiver.slice(receiver.indexOf("      // 来自侧栏或共读弹窗的用户消息"), receiver.indexOf("    } else if (url === '/session-stop')"))
test('实际 /chat 处理段：仅注释也能发送，正文保持空字符串；错误来源不入库', () => {
  const store = openChatStore(':memory:')
  try {
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    function send(data) {
      const result = {}
      vm.runInNewContext('(function(){' + chatRoute + '\n})()', {
        data, res: { writeHead: status => { result.status = status }, end: text => { result.body = text ? JSON.parse(text) : null } },
        chatStore: () => store, normalizeReplyAnnotations, baseBookId: id => id,
        isFreeKey: () => false, origin: 'chrome-extension://test', console: { log() {} },
      })
      return result
    }
    const response = send({ content: '', bookId: 'bookA', replyAnnotations: [makeAnnotation('a')] })
    assert.equal(response.status, 200)
    assert.equal(store.listPending()[0].content, '')
    assert.equal(store.listPending()[0].payload.replyAnnotations[0].id, 'a')
    const invalid = send({ content: '问题', bookId: 'bookB', replyAnnotations: [makeAnnotation('b')] })
    assert.equal(invalid.status, 400)
    assert.equal(store.listPending().length, 1)
  } finally { store.close() }
})

test('历史窗口外的原回复：草稿与已发送注释都会补回，重复来源只补一次', () => {
  const snippet = receiver.slice(receiver.indexOf('    const includedIds = new Set(chatWindow'), receiver.indexOf('    // 标注 + 聊天按时间戳交错排序：'))
  const oldReply = { id: 2, role: 'assistant', content: '旧回复' }
  const recent = { id: 9, role: 'user', replyAnnotations: [{ source: { messageId: 2 } }] }
  const chatWindow = [recent]
  vm.runInNewContext(snippet, {
    chatWindow, chatSorted: [oldReply, recent],
    u: new URL('http://localhost/history?replySources=2,2,999'),
  })
  assert.deepEqual(chatWindow.map(m => m.id), [9, 2])
})

test('后续讨论整理仍能读到注释，同时保留书中引用的身份', () => {
  const annotation = makeAnnotation('a')
  const parsed = parseMessage({
    content: '[引用]《一本书》第一章\n> "书中划线"\n\n继续解释',
    payload: { replyAnnotations: [annotation] },
  })
  assert.equal(parsed.quoted, true)
  assert.equal(parsed.sel, '书中划线')
  assert.match(parsed.note, /这处为什么/)
  assert.match(parsed.note, /继续解释/)
})
