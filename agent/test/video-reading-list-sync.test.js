#!/usr/bin/env node
/**
 * 视频代读：一项 = 推荐结论 + 可选的深度代读（2026-12-26 按“先推荐”重新定）。
 *
 * 钉住这些事：
 *   1. 列表里删整项 → 推荐、深度代读和对话一起删并归档；结果页收到事件后直接退出；
 *   2. 结果页里删深度代读 → 只删代读内容，推荐结论和原文保留，列表回到“只有推荐”的状态；
 *      旧版没有推荐结论的纯代读项仍删整项并归档；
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
import vm from 'node:vm'
import { openChatStore } from '../lib/chat-store.js'
import { manageReading } from '../lib/guided-reading-document.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

const listSource = read('receiver/index.js')
const listFrom = listSource.indexOf("  if (req.method === 'GET' && req.url.split('?')[0] === '/video-conversations')")
const listTo = listSource.indexOf('  // 会意图拓扑图（GET', listFrom)
assert.ok(listFrom > 0 && listTo > listFrom, '要能取出真实的 /video-conversations 列表代码')
const listRoute = new vm.Script('(() => {' + listSource.slice(listFrom, listTo) + '})()')
function readVideoList(store) {
  let response = null
  const context = vm.createContext({
    req: { method: 'GET', url: '/video-conversations' }, origin: 'chrome-extension://test',
    originAllowed: () => true, isExtensionOnly: () => true, isBalanceError: () => false,
    chatStore: () => store, readingProgress: new Map(), archivingVideoKeys: new Set(),
    funnels: { epoch: () => 0 }, res: { writeHead() {}, end(text) { response = JSON.parse(text) } },
  })
  listRoute.runInContext(context)
  return response.videos
}

test('列表删整项仍收口归档；结果页只删深度代读，保留推荐并广播 resultDeleted', () => {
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

  // 结果页里删深度代读：有推荐结论时只清代读内容（请求 / 结果 / 失败回复），推荐项留下
  const readingRoute = receiver.slice(receiver.indexOf("req.url.split('?')[0] === '/guided-reading'"), receiver.indexOf("'/guided-reading/export-reading'"))
  assert.match(receiver, /function forgetVideoReadingResults\(key\)[\s\S]{0,900}chatStore\(\)\.deleteVideoReadings\(k\)/)
  assert.match(readingRoute, /request\.action === 'delete-result'[\s\S]{0,900}videoConversationHasRecommendation\(conv\)/)
  const partialAt = readingRoute.indexOf('videoConversationHasRecommendation(conv)')
  const legacyAt = readingRoute.indexOf('let deletedIds = []', partialAt)
  const partial = readingRoute.slice(partialAt, legacyAt)
  assert.match(partial, /forgetVideoReadingResults\(conv\)/)
  assert.match(partial, /pushSSE\('readings-changed', \{ bookKey: conv, deletedIds, resultDeleted: true \}\)/)
  assert.match(partial, /resultDeleted: true/)
  assert.doesNotMatch(partial, /deletedConversation: true|requestVideoArchive\(conv\)/, '保留推荐的删除不能走整项归档')
  const legacyEnd = readingRoute.indexOf('return', readingRoute.indexOf('res.end', legacyAt))
  const legacy = readingRoute.slice(legacyAt, legacyEnd)
  assert.match(legacy, /requestVideoArchive\(conv\)/, '旧版纯代读项没有推荐可留，删结果仍删整项并归档')
  assert.match(legacy, /deletedConversation: true/)
  assert.match(readingRoute, /\/\^video_\/\.test\(conv\)/, '只把视频对话当成一一对应，书页代读仍是标已删除')

  // 列表里的垃圾桶是删整项：同一个归档入口、同一个整项删除事件
  const listRoute = receiver.slice(receiver.indexOf("url === '/video-conversations'"), receiver.indexOf("url === '/free-conversations'"))
  assert.match(listRoute, /requestVideoArchive\(key\)/)
  assert.match(listRoute, /pushSSE\('readings-changed', \{ bookKey: key, deletedConversation: true, deletedIds \}\)/)
})

test('只删深度代读：请求、结果和失败回复都清掉，推荐与普通追问保留，其它视频不动', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-video-reading-delete-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const conv = 'video_BV1partial'
  const recQ = store.insertMessage({ conv, role: 'user', content: '视频推荐\n\n标题', ts: 1, status: 'ok', bookId: conv,
    payload: { videoRecommendation: { version: 1, scope: 'video', text: '原文。', title: '标题' } } })
  const recA = store.insertMessage({ conv, role: 'assistant', content: '不推荐', ts: 2, status: 'ok', replyTo: recQ,
    payload: { videoRecommendation: { score: 58, recommended: false, comment: '旧评语' } } })
  const deepQ = store.insertMessage({ conv, role: 'user', content: '视频深度代读\n\n标题', ts: 3, status: 'ok', bookId: conv,
    payload: { guidedReading: { version: 1, input: '', scope: 'video', text: '原文。', title: '标题' } } })
  const deepA = store.insertMessage({ conv, role: 'assistant', content: '结果', ts: 4, status: 'ok', replyTo: deepQ,
    payload: { guidedReading: { scope: '整个视频', title: '标题', sourceText: '原文。', introduction: '讲解' } } })
  const failedQ = store.insertMessage({ conv, role: 'user', content: '重新生成', ts: 5, status: 'failed', bookId: conv,
    payload: { guidedReading: { version: 1, scope: 'video', text: '原文。', title: '标题' } } })
  const failedA = store.insertMessage({ conv, role: 'assistant', content: '⚠️ 失败', ts: 6, status: 'failed', replyTo: failedQ, error: '失败' })
  const followQ = store.insertMessage({ conv, role: 'user', content: '追问', ts: 7, status: 'ok' })
  const followA = store.insertMessage({ conv, role: 'assistant', content: '追问回答', ts: 8, status: 'ok', replyTo: followQ })
  const other = 'video_BV1other'
  const keepQ = store.insertMessage({ conv: other, role: 'user', content: '视频深度代读', ts: 9, status: 'ok',
    payload: { guidedReading: { version: 1, scope: 'video', text: '别动。', title: '别动' } } })
  const keepA = store.insertMessage({ conv: other, role: 'assistant', content: '别动结果', ts: 10, status: 'ok', replyTo: keepQ,
    payload: { guidedReading: { scope: '整个视频', title: '别动' } } })

  const removed = store.deleteVideoReadings(conv)
  assert.deepEqual(removed.deletedIds, [deepA], '被删的结果编号要带回给结果页收尾')
  assert.equal(removed.removed, 4, '两条深度代读请求 + 一条成功回答 + 一条失败回答')
  for (const id of [deepQ, deepA, failedQ, failedA]) assert.equal(store.getMessage(id), null)
  for (const id of [recQ, recA, followQ, followA]) assert.ok(store.getMessage(id), '推荐结论与普通追问必须保留')
  assert.equal(store.getMessage(keepQ)?.id, keepQ, '别的视频不受影响')
  assert.equal(store.getMessage(keepA)?.id, keepA, '别的视频不受影响')

  const listed = readVideoList(store).find(v => v.key === conv)
  assert.ok(listed, '删掉深度代读后，列表项靠推荐结论继续存在')
  assert.equal(listed.latestId, 0, '没有深度代读结果可开了')
  assert.equal(listed.recommendationId, recA, '推荐结果仍可打开原文')
  assert.equal(listed.recommendation?.score, 58)
  assert.equal(listed.pending, false, '不会误显示成正在代读')
  assert.deepEqual(store.deleteVideoReadings(conv), { removed: 0, deletedIds: [] }, '重复删除是幂等的')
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

test('侧栏视频列表：删整项立刻摘行；只删深度代读则重拉保留推荐，不误画成正在代读', () => {
  const sidebar = read('extension/sidebar.js')
  const start = sidebar.indexOf("if (d.type === 'readings-changed' && String(d.bookKey || '').startsWith('video_'))")
  assert.ok(start > 0, '侧栏要处理视频代读的 readings-changed 事件')
  const sse = sidebar.slice(start, sidebar.indexOf('// 会意图刷新', start))
  assert.match(sse, /if \(d\.deletedConversation\) \{/)
  assert.match(sse, /_videoHistory = _videoHistory\.filter\(\(x\) => x\.key !== key\)/, '删整项后那一行当场消失，不等用户再点')
  assert.match(sse, /_videoSending\.delete\(key\)/)
  const partialAt = sse.indexOf('if (d.resultDeleted)')
  const refreshAt = sse.indexOf('if (d.refresh)')
  assert.ok(partialAt > 0 && refreshAt > partialAt, '只删深度代读要先于旧稿替换分支处理')
  const partial = sse.slice(partialAt, refreshAt)
  assert.match(partial, /void refreshVideoHistory\(\)/)
  assert.doesNotMatch(partial, /_videoHistory = _videoHistory\.filter|pending: true/, '推荐项不能跟着消失或被误画成正在代读')
  assert.match(sse, /if \(d\.deletedIds\?\.length\) \{/)
  assert.match(sse, /Object\.assign\(old, \{ latestId: 0, pending: true, pendingSince: Date\.now\(\), progress: null \}\)/, '旧稿被替换时这一项当场变运行态')
  assert.match(sse, /void refreshVideoHistory\(\)/, '以服务端 pending 为准重拉并继续轮询')

  // 运行态：点不开，显示仍在代读（已有绘制与点击处理不被改坏）
  assert.match(sidebar, /row\.dataset\.id = v\.pending \? '' : String\(v\.latestId \|\| recommendationSourceId \|\| ''\)/)
  assert.match(sidebar, /if \(running \|\| _videoSending\.has\(row\?\.dataset\?\.key\)\) return/)
  assert.match(sidebar, /'● 正在代读…'/)
})

test('删除文案划清边界：列表删全部记录，结果页只删深度代读并写明推荐会留下', () => {
  const sidebar = read('extension/sidebar.js')
  const del = sidebar.slice(sidebar.indexOf('async function deleteVideoConversation('), sidebar.indexOf('function renderNoVideoList('))
  assert.match(del, /全部记录？/)
  assert.match(del, /okText: pending \? '停止并删除' : '删除全部'/)
  assert.match(del, /的推荐结论、深度代读和这场对话会一起删除，不能恢复/)
  assert.match(del, /的推荐结论、原文和这场对话会一起删除，不能恢复/)
  assert.match(del, /hasDeepRead = Number\(item\?\.latestId\) > 0/)
  assert.match(sidebar, /del\.title = \x60删除这\$\{words\.measure\}\$\{words\.noun\}的全部记录\x60/)

  const helper = read('extension/reading-delete.js')
  assert.match(helper, /export function confirmReadingDelete\(\{ title: dialogTitle = '删除代读结果？', message: dialogMessage = '删除后无法恢复，原文本身不受影响。' \} = \{\}\)/)
  assert.match(helper, /title\.textContent = dialogTitle/)
  assert.match(helper, /message\.textContent = dialogMessage/)
  const page = read('extension/guided-reading-page.js')
  assert.match(page, /const deletingVideo = action === 'delete-result' && isVideoResult\(\)/)
  assert.match(page, /title: '删除这份深度代读？'/)
  assert.match(page, /只删除深度代读结果；推荐结论和原文如果还在，会继续保留，之后可以重新发起深度代读。/)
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
