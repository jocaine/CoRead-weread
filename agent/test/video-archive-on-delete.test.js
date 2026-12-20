#!/usr/bin/env node
/**
 * 视频代读会话：删除即收口归档（2026-12-19 用户定调）。
 *
 * 钉住四件事：
 *   1. 视频会话不算书：收口时节点恒无书名（与自由对话同池），不为视频开新书；
 *   2. 删除指令只由 agent 处理：先对讨论栈收口（落正式图、无书），再清栈清消息；
 *   3. 删除只清到归档指令那一刻（throughId）：指令排队期间同一视频新写入的代读请求不被连带删掉；
 *   4. 归档做完了 receiver 才清掉"归档中"标记，并让侧栏按服务端事实重拉。
 *
 * 跑法：node --test agent/test/video-archive-on-delete.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isBooklessConversation, isVideoConversationKey } from '../lib/conversation-ownership.js'
import { isFreeKey, LEGACY_FREE_KEY } from '../lib/free-conversation.js'
import { openChatStore } from '../lib/chat-store.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('视频代读会话不算书：收口出的节点恒无书名，与自由对话同池', () => {
  for (const key of ['video_BV1test', 'video_dy_1234567890123456', 'video_xhs_abc', 'video_bili_opus_966723264948731941']) {
    assert.equal(isVideoConversationKey(key), true, key + ' 是视频代读会话')
    assert.equal(isBooklessConversation(key), true, key + ' 收口产物不属于任何书')
  }
  assert.equal(isBooklessConversation(LEGACY_FREE_KEY), true, '默认自由对话无书')
  assert.equal(isBooklessConversation('__coread_free_0123abcd__'), true, '新建自由对话无书')
  for (const key of ['ee442b83643425f356d563865', '_common', 'rd_abcdef', 'video', '', null]) {
    assert.equal(isBooklessConversation(key), false, String(key) + ' 不是视频/自由会话，照旧按书或非书 key 处理')
  }
  assert.equal(isFreeKey('video_BV1test'), false, '视频会话不混进自由对话注册表')

  const agent = read('agent/index.js')
  assert.match(agent, /import \{ isBooklessConversation, isVideoConversationKey \} from '\.\/lib\/conversation-ownership\.js'/)
  assert.match(agent, /const bookless = bookKey \? isBooklessConversation\(bookKey\) : false/, '收口是否无书按统一判定，不各自写一遍 isFreeKey')
  assert.match(agent, /const \{ book, bookId, chapter \} = segmentBook\(seg\.entries, \{ bookless \}\)/, '视频会话的节点走同一条无书路径（bookId 也随之为空）')
})

test('删除即收口归档：agent 先收口（无书、写正式图）再清栈清消息，只清到归档指令那一刻', () => {
  const agent = read('agent/index.js')
  const start = agent.indexOf('async function archiveVideoConversation(')
  assert.ok(start > 0, '要有 archiveVideoConversation')
  const fn = agent.slice(start, agent.indexOf('// ── 长期记忆（画像）的语义定义', start))
  assert.match(fn, /if \(!isVideoConversationKey\(key\)\) return/, '只处理视频会话')
  assert.match(fn, /const stack = topicStacks\[key\] \|\| \[\]/, '要收的是这场对话留在栈里的讨论')
  assert.match(fn, /consolidateClosed\([\s\S]{0,220}\{ isFree: false, targetGraph: graph, logTag: '\[视频·归档\]', bookKey: key \}/, '走读书模式同一条收口程序、写正式图（无书由 bookless 判定）')
  assert.match(fn, /topicStacks\[key\] = \[\]; saveTopicStacks\(topicStacks\)/, '收完清讨论栈')
  assert.match(fn, /clearLive\(key\)/)
  assert.match(fn, /histories\.delete\(key\)/, '内存历史一起清')
  assert.match(fn, /delete lastReplyByBook\[key\]/, '上一轮 AI 回复一起清')
  assert.match(fn, /chatStore\(\)\.deleteConversation\(key, \{ throughId \}\)/, '删消息只删到归档指令 id 为止')
  assert.match(fn, /kept\) console\.log\([\s\S]{0,80}不保留重试/, '收口 0 节点时删除照旧进行，不留删不掉的列表项')

  const handlerAt = agent.indexOf("command === '/归档视频对话'")
  assert.ok(handlerAt > 0, 'processMessage 要处理归档指令')
  const handler = agent.slice(handlerAt, handlerAt + 900)
  assert.match(handler, /const request = msg\.payload\?\.videoArchive/)
  assert.match(handler, /if \(request\?\.key === key && isVideoConversationKey\(key\)\)/, '只认 receiver 入队的合法指令，手打同名消息不做任何事')
  assert.match(handler, /archiveVideoConversation\(key, \{ throughId: msg\.id \}\)/)
})

test('deleteConversation 的 throughId：只删指令及更早的消息，之后新写入的同一视频代读请求留着', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-video-archive-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const conv = 'video_BV1archive'
  const q1 = store.insertMessage({ conv, role: 'user', content: '视频代读\n\n旧', ts: 1, status: 'ok', bookId: conv,
    payload: { guidedReading: { version: 1, input: '', scope: 'video', text: '旧原文。', title: '旧' } } })
  const a1 = store.insertMessage({ conv, role: 'assistant', content: '旧结果', ts: 2, status: 'ok', replyTo: q1,
    payload: { guidedReading: { scope: '整个视频', title: '旧', sourceText: '旧原文。', introduction: '讲解' } } })
  const cmd = store.insertMessage({ conv, role: 'user', content: '/归档视频对话', ts: 3, status: 'pending', payload: { videoArchive: { key: conv } } })
  const q2 = store.insertMessage({ conv, role: 'user', content: '视频代读\n\n新', ts: 4, status: 'pending', bookId: conv,
    payload: { guidedReading: { version: 1, input: '', scope: 'video', text: '新原文。', title: '新' } } })
  const other = store.insertMessage({ conv: 'video_BVother', role: 'user', content: '别的视频', ts: 5, status: 'pending' })
  const removed = store.deleteConversation(conv, { throughId: cmd })
  assert.equal(removed.messages, 3, '删掉旧提问、旧结果、归档指令三条')
  assert.equal(store.getMessage(q1), null)
  assert.equal(store.getMessage(a1), null)
  assert.equal(store.getMessage(cmd), null, '指令自己也被删掉 = receiver 的完成判据')
  assert.ok(store.getMessage(q2), '归档指令之后写入的新代读请求（id 更大）要留着')
  assert.ok(store.getMessage(other), '别的视频对话不受影响')
  // 再删一次（新的归档指令更晚）：这次把新请求也带走；events 同表按整场删
  const cmd2 = store.insertMessage({ conv, role: 'user', content: '/归档视频对话', ts: 6, status: 'pending', payload: { videoArchive: { key: conv } } })
  store.deleteConversation(conv, { throughId: cmd2 })
  assert.equal(store.getMessage(q2), null)
  assert.equal(store.getMessage(cmd2), null, '第二条归档指令也随本次删除消失')
  // 不带 throughId = 旧的整场删除行为
  const qa = store.insertMessage({ conv: 'video_BVfull', role: 'user', content: 'a', ts: 7, status: 'ok' })
  store.insertMessage({ conv: 'video_BVfull', role: 'assistant', content: 'b', ts: 8, status: 'ok', replyTo: qa })
  store.deleteConversation('video_BVfull')
  assert.equal(store.listMessages({ conv: 'video_BVfull' }).length, 0)
})
