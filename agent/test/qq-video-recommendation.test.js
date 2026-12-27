import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openChatStore } from '../lib/chat-store.js'
import { QqAutoShare, parseDeepReadCommand, formatVideoRecommendationMessage } from '../../receiver/qq-autoshare.js'

const QQ = '123456789'
const connectedStatus = (overrides = {}) => ({ enabled: true, autoShareEnabled: true, autoShareQq: QQ, autoShareFormat: 'pdf', connected: true, ...overrides })

let clock = 100
function addRecommendation(store, { conv, title, scope = 'video', score = 72, recommended = true, text = '字幕原文' }) {
  const ts = clock++
  const request = { version: 1, scope, input: '', text, title, sourceUrl: 'https://example.test/v' }
  const qid = store.insertMessage({
    conv, role: 'user', content: (scope === 'note' ? '笔记推荐' : '视频推荐') + '\n\n' + title, ts, status: 'ok', bookId: conv, bookTitle: title,
    payload: { videoRecommendation: request },
  })
  const recommendation = {
    version: 1, scope, title, url: 'https://example.test/v', chars: text.length, score, recommended,
    qualityScore: 78, personalScore: 64, qualityComment: '论证有据。', personalComment: '能帮你把账算清。',
    comment: '视频质量｜论证有据。\n对你而言｜能帮你把账算清。',
    ...(scope === 'video' ? { sourceText: text } : {}),
  }
  const id = store.insertMessage({ conv, role: 'assistant', content: 'AI 推荐度 ' + score + '/100', ts: clock++, status: 'ok', replyTo: qid, payload: { videoRecommendation: recommendation } })
  return { qid, id }
}

function makeService({ dir, store, getStatus, sendTextExtra, sendTextResult, queueExtra, onRefreshed }) {
  const sentTexts = [], sentFiles = [], queueCalls = []
  const svc = new QqAutoShare({
    stateFile: path.join(dir, 'runtime', 'auto-share-state.json'), exportsDir: path.join(dir, 'exports'), store,
    getStatus,
    sendFile: async (uid, filePath, name) => { sentFiles.push({ uid, filePath, name }) },
    sendText: async (uid, text) => { if (sendTextExtra) await sendTextExtra(uid, text); sentTexts.push({ uid, text }); return sendTextResult ? sendTextResult(uid, text) : undefined },
    queueDeepRead: (conv, recommendationId, ts) => {
      queueCalls.push({ conv, recommendationId, ts })
      if (queueExtra) return queueExtra(conv, recommendationId, ts)
      return store.queueDeepVideoReading(conv, recommendationId, ts)
    },
    nextTimestamp: (() => { let t = 5000; return () => ++t })(),
    onDeepReadQueued: (queued) => { if (onRefreshed) onRefreshed.push(queued) },
    getDocument: (_store, id) => ({ id, title: '为什么越省越浪费', content: '# 深度带读结果\n正文', createdAt: 100, reading: { scope: '整个视频' } }),
    exportPdf: ({ title, exportsDir }) => {
      const filePath = path.join(exportsDir, title + '.pdf'); fs.mkdirSync(exportsDir, { recursive: true }); fs.writeFileSync(filePath, 'fake-pdf')
      return { fileName: title + '.pdf', filePath, bytes: 8 }
    },
    log: () => {}, now: () => 1700000000000,
  })
  return { svc, sentTexts, sentFiles, queueCalls }
}

test('深读指令只认整句；推荐卡带分数、评语和编号，不带原始字幕', () => {
  assert.deepEqual(parseDeepReadCommand('深读'), { code: 0 })
  assert.deepEqual(parseDeepReadCommand(' 深度带读 '), { code: 0 })
  assert.deepEqual(parseDeepReadCommand('深度代读。'), { code: 0 })
  assert.deepEqual(parseDeepReadCommand(' 深读 #4321 '), { code: 4321 })
  assert.deepEqual(parseDeepReadCommand('请开始深读 12'), { code: 12 })
  for (const free of ['我想深读这篇文章', '深度带读一下好吗', '深读吧谢谢', '1', '深度深读', '']) assert.equal(parseDeepReadCommand(free), null, '自由聊天不能被指令截走：' + free)

  const card = formatVideoRecommendationMessage({
    title: '为什么越省越浪费', score: 72, recommended: true, qualityScore: 78, personalScore: 64,
    qualityComment: '论证有据。', personalComment: '能帮你把账算清。', comment: '旧格式评语', sourceText: '完整字幕不应发给 QQ',
  }, 4321)
  assert.match(card, /【视频推荐】《为什么越省越浪费》/)
  assert.match(card, /AI 推荐度 72\/100 · 推荐/)
  assert.match(card, /内容质量 78 · 个性价值 64/)
  assert.match(card, /视频质量｜论证有据。/)
  assert.match(card, /对你而言｜能帮你把账算清。/)
  assert.ok(!card.includes('旧格式评语'))
  assert.ok(!card.includes('完整字幕不应发给 QQ'))
  assert.match(card, /深读 4321/)
  const negative = formatVideoRecommendationMessage({ title: '标题', score: 40, recommended: false, comment: '旧评语' }, 9)
  assert.match(negative, /不推荐/)
  assert.match(negative, /旧评语/)
})

test('视频推荐自动发 QQ；绑定账号回复深读后进入同一条深度代读队列，完成后发结果文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    addRecommendation(store, { conv: 'video_OLD', title: '绑定前已有的视频' })
    const refreshed = []
    const { svc, sentTexts, sentFiles, queueCalls } = makeService({ dir, store, getStatus: () => connectedStatus(), onRefreshed: refreshed })
    svc.configure(connectedStatus())
    await svc.tick()
    assert.equal(sentTexts.length, 0, '绑定当下已有的推荐不补发')

    const rec = addRecommendation(store, { conv: 'video_BV1', title: '为什么越省越浪费' })
    addRecommendation(store, { conv: 'video_xhs1', title: '一条图文笔记', scope: 'note' })
    await svc.tick()
    assert.equal(sentTexts.length, 1, '只发绑定后新完成的视频推荐，不把笔记混进来')
    const card = sentTexts[0]
    assert.equal(card.uid, Number(QQ))
    assert.match(card.text, /为什么越省越浪费/)
    assert.match(card.text, /AI 推荐度 72\/100 · 推荐/)
    assert.match(card.text, /视频质量｜论证有据。/)
    assert.match(card.text, new RegExp('深读 ' + rec.id))
    assert.ok(!card.text.includes('字幕原文'), '推荐卡不附整份字幕')
    assert.equal(sentFiles.length, 0, '推荐阶段不发代读文件')
    assert.deepEqual(svc.getInfo().pending.map((x) => x.id), [rec.id])
    await svc.tick()
    assert.equal(sentTexts.length, 1, '已发出的推荐不重复发')

    assert.equal(svc.handleCommand(333, '深读'), null, '不是绑定接收账号就不拦截')
    assert.equal(svc.handleCommand(QQ, '今天读什么'), null, '普通聊天仍走自由对话')
    const handled = svc.handleCommand(QQ, '深读')
    assert.equal(handled.handled, true)
    assert.match(handled.reply, /已开始深度带读《为什么越省越浪费》/)
    assert.deepEqual(queueCalls.map((x) => [x.conv, x.recommendationId]), [['video_BV1', rec.id]])
    const queued = store.db.prepare("SELECT id, status, payload FROM messages WHERE conv = 'video_BV1' AND role = 'user' AND status = 'pending'").get()
    const request = JSON.parse(queued.payload).guidedReading
    assert.equal(request.deepReading, true)
    assert.equal(request.text, '字幕原文')
    assert.equal(request.recommendation.score, 72)
    assert.equal(request.recommendation.qualityScore, 78)
    assert.equal(request.recommendation.recommended, true)
    assert.equal(refreshed.length, 1)
    assert.equal(refreshed[0].key, 'video_BV1')
    assert.equal(svc.getInfo().pending.length, 0)
    assert.equal(svc.getInfo().pendingJobs, 1)

    const again = svc.handleCommand(QQ, '深读')
    assert.match(again.reply, /没有等着深读的视频/)
    assert.equal(queueCalls.length, 1, '连按两次不会排第二份深度代读')

    store.insertMessage({ conv: 'video_BV1', role: 'assistant', content: '深度带读结果', ts: clock++, status: 'ok', replyTo: queued.id, payload: { guidedReading: { scope: '整个视频', title: '为什么越省越浪费', chars: 20 } } })
    await svc.tick()
    assert.equal(sentFiles.length, 1)
    assert.equal(sentFiles[0].uid, Number(QQ))
    assert.match(sentFiles[0].filePath, /为什么越省越浪费\.pdf$/)
    assert.match(sentTexts.at(-1).text, /已整理成 PDF/)
    assert.equal(svc.getInfo().pendingJobs, 0)
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'runtime', 'auto-share-state.json'), 'utf8'))
    assert.equal(onDisk.pending.length, 0)
    assert.equal(Object.keys(onDisk.jobs).length, 0)
    await svc.tick()
    assert.equal(sentFiles.length, 1, '结果不重复发')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('同一视频的新推荐替换旧的待深读项；编号可指定这一条，旧编号明确说找不到', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-code-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    const { svc, sentTexts, queueCalls } = makeService({ dir, store, getStatus: () => connectedStatus() })
    svc.configure(connectedStatus())
    const first = addRecommendation(store, { conv: 'video_BV2', title: '第一版推荐' })
    await svc.tick()
    const second = addRecommendation(store, { conv: 'video_BV2', title: '第二版推荐', score: 81 })
    await svc.tick()
    assert.equal(sentTexts.length, 2)
    assert.deepEqual(svc.getInfo().pending.map((x) => x.id), [second.id], '同一场视频只留最新推荐可深读')
    const old = svc.handleCommand(QQ, '深读 ' + first.id)
    assert.match(old.reply, /没有找到编号为/)
    assert.equal(queueCalls.length, 0)
    const picked = svc.handleCommand(QQ, '深读 ' + second.id)
    assert.equal(picked.handled, true)
    assert.match(picked.reply, /已开始深度带读《第二版推荐》/)
    assert.deepEqual(queueCalls.map((x) => [x.conv, x.recommendationId]), [['video_BV2', second.id]])
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QQ 发起的深度代读失败时在原 QQ 会话说明，不让用户等文件；成功结果之后仍可照常发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-fail-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    const { svc, sentTexts, sentFiles } = makeService({ dir, store, getStatus: () => connectedStatus() })
    svc.configure(connectedStatus())
    addRecommendation(store, { conv: 'video_BV3', title: '会失败的视频' })
    await svc.tick()
    assert.equal(sentTexts.length, 1)
    svc.handleCommand(QQ, '深读')
    const queued = store.db.prepare("SELECT id FROM messages WHERE conv = 'video_BV3' AND role = 'user' AND status = 'pending'").get()
    assert.equal(svc.getInfo().pendingJobs, 1)
    store.insertMessage({ conv: 'video_BV3', role: 'assistant', content: '⚠️ 本次代读没能完成核对，结果没有展示。', ts: clock++, status: 'failed', replyTo: queued.id, error: '本次代读没能完成核对' })
    await svc.tick()
    assert.equal(sentFiles.length, 0)
    assert.equal(sentTexts.length, 2)
    assert.match(sentTexts[1].text, /深度带读《会失败的视频》这次没有完成/)
    assert.match(sentTexts[1].text, /视频列表里重试/)
    assert.equal(svc.getInfo().pendingJobs, 0)
    await svc.tick()
    assert.equal(sentTexts.length, 2, '失败说明只发一次')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('发送推荐时断开不当成失败，连上后补发；旧版状态文件没有推荐游标时从当下接续，不补发旧推荐', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-retry-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    const stateFile = path.join(dir, 'runtime', 'auto-share-state.json')
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(stateFile, JSON.stringify({ active: true, recipient: QQ, format: 'pdf', lastScannedId: 0, records: {} }))
    const viaOld = addRecommendation(store, { conv: 'video_OLD', title: '旧版状态留下的推荐' })
    let connected = true, rejectSend = false
    const { svc, sentTexts } = makeService({ dir, store, getStatus: () => connectedStatus({ connected }), sendTextExtra: async () => { if (rejectSend) throw new Error('手机聊天还没有连上，暂时发不出去。') } })
    svc.configure(connectedStatus())
    assert.equal(svc.state.lastRecommendationId, viaOld.id, '旧版状态只从当前最新推荐之后接续')
    await svc.tick()
    assert.equal(sentTexts.length, 0, '升级前已完成的推荐不补发')
    const rec = addRecommendation(store, { conv: 'video_BV4', title: '断网后补发' })
    rejectSend = true
    await svc.tick()
    assert.equal(sentTexts.length, 0)
    assert.equal(svc.state.lastRecommendationId, viaOld.id, '临时断开不推进游标')
    rejectSend = false; connected = false
    await svc.tick()
    assert.equal(sentTexts.length, 0)
    connected = true; rejectSend = true; await svc.tick(); assert.equal(sentTexts.length, 0)
    rejectSend = false
    await svc.tick()
    assert.equal(sentTexts.length, 1, '重新连上后补发同一条')
    assert.match(sentTexts[0].text, /断网后补发/)
    assert.equal(svc.state.lastRecommendationId, rec.id)
    await svc.tick()
    assert.equal(sentTexts.length, 1)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QQ 回复深读命中去重结果：告知已经读过，不把已有结果编号记成新任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    const { svc, sentTexts, queueCalls } = makeService({ dir, store, getStatus: () => connectedStatus(),
      queueExtra: () => ({ existingId: 77, deletedIds: [] }) })
    svc.configure(connectedStatus())
    await svc.tick()
    const rec = addRecommendation(store, { conv: 'video_BValready', title: '已经读过的视频' })
    await svc.tick()
    assert.equal(sentTexts.length, 1)
    const handled = svc.handleCommand(QQ, '深读')
    assert.equal(handled.handled, true)
    assert.match(handled.reply, /已经深度带读过了/)
    assert.deepEqual(queueCalls.map((x) => [x.conv, x.recommendationId]), [['video_BValready', rec.id]])
    assert.equal(svc.getInfo().pending.length, 0)
    assert.equal(svc.getInfo().pendingJobs, 0, '已有结果编号不能当成新排队任务的编号')
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('引用推荐卡回复「深读」只带读被引用的那条，不是默认最新；引用不认识的 QQ 消息不误排队', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-video-quote-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  try {
    let seq = 0
    const { svc, sentTexts, queueCalls } = makeService({
      dir, store, getStatus: () => connectedStatus(),
      sendTextResult: (_uid, text) => (text.startsWith('【视频推荐】') ? ['qq-card-' + (++seq)] : []),
    })
    svc.configure(connectedStatus())
    const first = addRecommendation(store, { conv: 'video_BV5', title: '先推荐的视频' })
    await svc.tick()
    const second = addRecommendation(store, { conv: 'video_BV6', title: '后推荐的视频' })
    await svc.tick()
    assert.deepEqual(svc.getInfo().pending.map((x) => x.id), [first.id, second.id])
    assert.equal(svc.state.messageToRecommendation['qq-card-1'], first.id)
    assert.equal(svc.state.messageToRecommendation['qq-card-2'], second.id)
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'runtime', 'auto-share-state.json'), 'utf8'))
    assert.equal(onDisk.messageToRecommendation['qq-card-1'], first.id, 'QQ 消息编号对应关系要落盘，重启 receiver 后引用仍有效')

    // 直接回「深读」默认最新（第二条）；引用第一张推荐卡回「深读」必须仍然选第一条。
    const quoted = svc.handleCommand(QQ, '深读', { replyId: 'qq-card-1' })
    assert.equal(quoted.handled, true)
    assert.match(quoted.reply, /已开始深度带读《先推荐的视频》/)
    assert.deepEqual(queueCalls.map((x) => [x.conv, x.recommendationId]), [['video_BV5', first.id]])
    const rest = svc.handleCommand(QQ, '深度带读', { replyId: 'qq-card-2' })
    assert.match(rest.reply, /已开始深度带读《后推荐的视频》/)
    assert.deepEqual(queueCalls.map((x) => x.conv), ['video_BV5', 'video_BV6'])

    // 引用已经用掉的那张，不应再排一次；引用不属于推荐卡的消息，也不应误读最新。
    const used = svc.handleCommand(QQ, '深读', { replyId: 'qq-card-1' })
    assert.match(used.reply, /已经不能发起深度带读了/)
    const unknown = svc.handleCommand(QQ, '深读', { replyId: 'qq-someone-else' })
    assert.match(unknown.reply, /没有找到你引用的那条推荐/)
    assert.equal(queueCalls.length, 2)
    assert.equal(sentTexts.filter((x) => x.text.startsWith('【视频推荐】')).length, 2)
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})
