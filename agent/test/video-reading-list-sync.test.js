#!/usr/bin/env node
/**
 * 视频代读：列表项与结果页一一对应（2026-12-19 用户定）。
 *
 * 钉住四件事：
 *   1. 在视频结果页里删结果 = 删这一项（整场对话），不是只把结果标成已删除、列表里还留一条点不开的项；
 *   2. 在列表里删这一项 → 结果页收到事件后直接退出；
 *   3. 重新生成 → 结果页退出，列表项变成不可点的「正在代读…」，跑完后重新可点；
 *   4. 重新生成后旧稿真的被替换、队列只挂起一次（服务端 pending 是列表的依据）。
 *
 * 前三条是页面 / 扩展接线，按本仓库惯例做源码断言；第四条用真数据库跑。
 * 跑法：node --test agent/test/video-reading-list-sync.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChatStore } from '../lib/chat-store.js'
import { manageReading } from '../lib/guided-reading-document.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('视频对话的删除只有一个入口（删除即收口归档）：入队归档指令、广播 deletedConversation 与被删结果编号', () => {
  const receiver = read('receiver/index.js')
  const helperStart = receiver.indexOf('function forgetVideoConversation')
  assert.ok(helperStart > 0, '要有统一的 forgetVideoConversation（归档入队失败时的兜底）')
  const helper = receiver.slice(helperStart, receiver.indexOf('// 事件缓冲区', helperStart))
  assert.match(helper, /deleteConversation\(k\)/, '兜底路径删的是整场对话，不是只给结果打 deletedAt')
  assert.match(helper, /DELETE FROM conversations WHERE key = \?/, 'conversations 表里的空壳一起清掉')
  assert.match(helper, /markDeletedVideo\(k\)/, '迟到结果要拦住')
  assert.match(helper, /SELECT id FROM messages WHERE conv = \?/, '被删的结果编号要带回来给已打开的结果页收尾')
  // 删除即收口归档（2026-12-19）：统一入口是 requestVideoArchive——入队 '/归档视频对话' 指令并记"归档中"，
  // 不在这里直接删库（agent 要先收口节点再删）。
  const archiveStart = receiver.indexOf('function requestVideoArchive')
  const archive = receiver.slice(archiveStart, receiver.indexOf('// 事件缓冲区', archiveStart))
  assert.match(archive, /content: '\/归档视频对话'/, '入队归档指令')
  assert.match(archive, /payload: \{ videoArchive: \{ key: k \} \}/, '指令带 payload.videoArchive，agent 才认')
  assert.match(archive, /markArchivingVideo\(k, deletedIds\)/, '入队成功才记归档中（列表隐藏它）')
  assert.doesNotMatch(archive, /deleteConversation\(/, '归档请求不直接删库：agent 得先收口')
  // 列表里正在归档的项不再出现（否则删了又回来的那一下）
  assert.match(receiver, /if \(archivingVideoKeys\.has\(r\.conv\)\) continue/)

  // 结果页里删结果：视频对话走统一入口并广播事件
  const readingRoute = receiver.slice(receiver.indexOf("req.url.split('?')[0] === '/guided-reading'"), receiver.indexOf("'/guided-reading/export-reading'"))
  assert.match(readingRoute, /request\.action === 'delete-result'[\s\S]{0,800}requestVideoArchive\(conv\)/)
  assert.match(readingRoute, /requestVideoArchive\(conv\)[\s\S]{0,600}pushSSE\('readings-changed', \{ bookKey: conv, deletedConversation: true, deletedIds \}\)/)
  assert.match(readingRoute, /\/\^video_\/\.test\(conv\)/, '只把视频对话当成一一对应，书页代读仍是标已删除')

  // 外面删列表项：同一个入口、同一个事件
  const listRoute = receiver.slice(receiver.indexOf("url === '/video-conversations'"), receiver.indexOf("url === '/free-conversations'"))
  assert.match(listRoute, /requestVideoArchive\(key\)/)
  assert.match(listRoute, /pushSSE\('readings-changed', \{ bookKey: key, deletedConversation: true, deletedIds \}\)/)
})

test('视频结果页：删结果 / 重新生成 / 收到删除事件都直接退出，不留「已删除」空壳', () => {
  const page = read('extension/guided-reading-page.js')
  const isVideo = page.indexOf('const isVideoResult')
  assert.ok(isVideo > 0, '要按对话 key 判断这是不是视频代读（视频 / 笔记 / 图文都在视频列表里）')
  assert.match(page.slice(isVideo, isVideo + 120), /\^video_\//)
  const leave = page.slice(page.indexOf('function leaveVideoResult'), page.indexOf('function showVideoRegenerating'))
  assert.match(leave, /chrome\.tabs\.getCurrent\(\)/)
  assert.match(leave, /chrome\.tabs\.remove\(tab\.id\)/, '独立页直接关掉自己所在的标签页')
  assert.match(leave, /parent\.postMessage\(\{ type: 'coread-reading-deleted', id \}, '\*'\)/, '嵌入阅读器时请宿主撤掉结果层')
  assert.match(leave, /setTimeout\(\(\) => showVideoRegenerating\(\), 800\)/, '关标签被拦住时至少退回状态卡，不把旧结果留在屏幕上')

  // 菜单动作（重新生成 / 删除）：视频对话在请求成功后都走退出
  const action = page.slice(page.indexOf('async function runDocAction'), page.indexOf('if (docMenuBtn && docMenu) {'))
  assert.match(action, /action === 'delete-result'[\s\S]{0,400}isVideoResult\(\)\) \{ leaveVideoResult\(\); return \}/)
  assert.match(action, /\} else if \(isVideoResult\(\)\) \{[\s\S]{0,300}leaveVideoResult\(\); return \}/)
  assert.doesNotMatch(action.slice(action.indexOf("else if (isVideoResult())")), /showVideoRegenerating\(\)/, '视频重新生成后不再停在旧页面显示空壳')

  // SSE：别的窗口删了列表项或重新生成掉了这份结果，这里也要退出
  assert.match(page, /message\.type !== 'readings-changed'/)
  assert.match(page, /message\.deletedIds\?\.includes\(id\) \|\| \(message\.deletedConversation && message\.bookKey === result\?\.conversation\)/)
  assert.match(page, /if \(isVideoResult\(\)\) leaveVideoResult\(\)\s*\n\s*else showVideoRegenerating\(\)/)
})

test('侧栏视频列表：删整项立刻摘掉那一行；重新生成立刻切成不可点的「正在代读…」并以服务端为准重拉', () => {
  const sidebar = read('extension/sidebar.js')
  const start = sidebar.indexOf("if (d.type === 'readings-changed' && String(d.bookKey || '').startsWith('video_'))")
  assert.ok(start > 0, '侧栏要处理视频代读的 readings-changed 事件')
  const sse = sidebar.slice(start, sidebar.indexOf('// 会意图刷新', start))
  assert.match(sse, /if \(d\.deletedConversation\) \{/)
  assert.match(sse, /_videoHistory = _videoHistory\.filter\(\(x\) => x\.key !== key\)/, '删结果后那一项当场消失，不等用户再点')
  assert.match(sse, /_videoSending\.delete\(key\)/)
  assert.match(sse, /if \(d\.deletedIds\?\.length\) \{/)
  assert.match(sse, /Object\.assign\(old, \{ latestId: 0, pending: true, pendingSince: Date\.now\(\), progress: null \}\)/, '旧稿被替换时这一项当场变运行态')
  assert.match(sse, /void refreshVideoHistory\(\)/, '以服务端 pending 为准重拉并继续轮询')

  // 运行态：点不开，显示仍在代读（已有绘制与点击处理不被改坏）
  assert.match(sidebar, /row\.dataset\.id = v\.pending \? '' : String\(v\.latestId \|\| ''\)/)
  assert.match(sidebar, /if \(running \|\| _videoSending\.has\(row\?\.dataset\?\.key\)\) return/)
  assert.match(sidebar, /'● 正在代读…'/)
})

test('视频重新生成：旧稿被替换，同一场对话进入 pending（列表据此显示不可点的「正在代读…」）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-video-regen-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const conv = 'video_BV1testregen'
  const question = store.insertMessage({ conv, role: 'user', content: '视频代读\n\n标题', ts: 1, status: 'ok', bookId: conv,
    payload: { guidedReading: { version: 1, input: '', scope: 'video', text: '原文。', title: '标题' } } })
  const old = store.insertMessage({ conv, role: 'assistant', content: '旧结果', ts: 2, status: 'ok', replyTo: question,
    payload: { guidedReading: { scope: '整个视频', title: '标题', sourceText: '原文。', introduction: '讲解' } } })
  const job = manageReading(store, old, 'regenerate')
  assert.equal(job.pending, true)
  assert.deepEqual(job.deletedIds, [old], '旧稿要删掉，否则列表会退回旧的一版')
  assert.equal(store.getMessage(old), null)
  const next = JSON.parse(store.getMessage(job.questionId).payload)
  assert.equal(next.guidedReading.regeneratesReadingId, old, '新请求记住它替换的是哪份结果')
  // /video-conversations 判定运行态用的就是这条查询；有一条 pending 时 latestId 为空、列表项不可点
  const pend = store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article')").get(conv)
  assert.equal(Number(pend.n), 1)
  // 跑完：新结果写回后这条 pending 查询归零，项恢复可点（latestId 取最新成功结果）
  store.updateMessage(job.questionId, { status: 'ok' })
  const done = store.insertMessage({ conv, role: 'assistant', content: '新结果', ts: 3, status: 'ok', replyTo: job.questionId,
    payload: { guidedReading: { scope: '整个视频', title: '标题', sourceText: '原文。', introduction: '讲解' } } })
  const after = store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article')").get(conv)
  assert.equal(Number(after.n), 0)
  const latest = store.db.prepare("SELECT id FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok' AND payload LIKE '%\"guidedReading\"%' ORDER BY id DESC LIMIT 1").get(conv)
  assert.equal(Number(latest.id), done)
})

test('笔记 / 图文的视频列表项重新生成也走同一队列：旧稿被替换、接口回 deletedIds，侧栏才会切成代读中', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-note-regen-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const cases = [
    ['video_xhs_6b2382ce000000000f031cde', 'note', '整条笔记', '笔记'],
    ['video_bili_opus_966723264948731941', 'article', '指定文章', '图文'],
  ]
  for (const [conv, scope, resultScope, title] of cases) {
    const q = store.insertMessage({ conv, role: 'user', content: (scope === 'note' ? '笔记代读' : '图文代读') + '\n\n' + title, ts: 1, status: 'ok', bookId: conv,
      payload: { guidedReading: { version: 1, input: scope === 'article' ? 'https://www.bilibili.com/opus/966723264948731941' : '', scope, text: '原文。', title } } })
    const old = store.insertMessage({ conv, role: 'assistant', content: '旧结果', ts: 2, status: 'ok', replyTo: q,
      payload: { guidedReading: { scope: resultScope, title, sourceText: '原文。', introduction: '讲解' } } })
    const job = manageReading(store, old, 'regenerate')
    assert.equal(job.pending, true, scope + ': 要挂起')
    assert.deepEqual(job.deletedIds, [old], scope + ': 旧稿要被替换，且接口要回 deletedIds（侧栏据此切成不可点的「正在代读…」）')
    assert.equal(store.getMessage(old), null, scope + ': 旧结果不得留在库里')
    const next = JSON.parse(store.getMessage(job.questionId).payload)
    assert.equal(next.guidedReading.scope, scope, scope + ': 队列里的请求仍用首次发起时的 scope')
    assert.equal(next.guidedReading.regeneratesReadingId, old, scope + ': 新请求记住它替换的是哪份结果')
    // /video-conversations 判定运行态用的就是这条查询：要数得到这一条 pending
    const pend = store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article')").get(conv)
    assert.equal(Number(pend.n), 1, scope + ': 列表要能据此显示正在代读')
  }
})

