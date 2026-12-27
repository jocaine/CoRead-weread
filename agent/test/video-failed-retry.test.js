#!/usr/bin/env node
/**
 * 视频代读失败后的「列表内重试」（2026-12-19 用户定）。
 *
 * 钉住：
 *   1. 失败行上有一颗常驻的「重试」按钮，只在服务端确认可重试（带 failedReplyId）时出现；
 *   2. 点它调 /chat-retry，把原提问重新排队，本行立刻切成运行态——不用回视频页再取字幕；
 *   3. 重试是这一轮的新起点：提问 timestamp 刷新，列表的“已等待”从 0 算；字幕正文原样保留；
 *   4. 提交失败时按钮恢复可点、旧失败行保留。
 *
 * 跑法：node --test agent/test/video-failed-retry.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { openChatStore } from '../lib/chat-store.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

test('重试失败的视频代读：原提问重新排队、字幕正文原样保留、时间戳刷新到今天', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-video-retry-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const conv = 'video_BV1failedretry'
  const transcript = '这是视频字幕的整段正文。'
  const question = store.insertMessage({ conv, role: 'user', content: '视频代读\n\n标题', ts: 1000, status: 'failed', bookId: conv,
    payload: { guidedReading: { version: 1, input: '', scope: 'video', text: transcript, title: '标题', sourceUrl: 'https://www.bilibili.com/video/BV1failedretry' } } })
  const failed = store.insertMessage({ conv, role: 'assistant', content: '⚠️ 网络问题：无法连接模型服务', ts: 1100, status: 'failed', replyTo: question })
  const before = Date.now()
  const retried = store.retryFailedReply(failed)
  assert.ok(retried, '失败的视频代读可以重新排队')
  assert.equal(retried.id, question, '复用原提问，不新建一条')
  assert.equal(retried.status, 'pending')
  assert.ok(Number(retried.timestamp) >= before, '提问时间戳刷新：列表的已等待时长从这次重试算起')
  const kept = JSON.parse(store.getMessage(question).payload).guidedReading
  assert.equal(kept.text, transcript, '正文取库里那份，不再向视频页要字幕')
  assert.equal(kept.scope, 'video')
  assert.equal(store.getMessage(failed), null, '旧的失败回复撤掉，重试再失败也只留一条')
})

test('服务端列表：只有“失败回复的提问还停在 failed”才带出 failedReplyId', () => {
  const receiver = read('receiver/index.js')
  const listStart = receiver.indexOf("req.method === 'GET' && req.url.split('?')[0] === '/video-conversations'")
  const listRoute = receiver.slice(listStart, receiver.indexOf("url === '/free-conversations'", listStart))
  assert.match(listRoute, /SELECT id, ts, reply_to, error, content FROM messages WHERE conv = \? AND role = 'assistant' AND status = 'failed'/, '失败回复要带 id 与 reply_to')
  assert.match(listRoute, /questionStatus\.get\(Number\(fail\.reply_to\)\)\?\.status === 'failed'/, '提问不在 failed（已重试/已完成）时不给重试编号')
  assert.match(listRoute, /retryable \? \{ failedReplyId: Number\(fail\.id\) \|\| 0 \} : \{\}/, '可重试的行把失败回复 id 带回去')
})

test('侧栏失败行：有 failedReplyId 才有「重试」按钮；点它调 /chat-retry，当场切运行态', async () => {
  const source = read('extension/sidebar.js')
  assert.match(source, /const canRetry = failed && Number\(v\.failedReplyId\) > 0/, '可重试判定只在画行这一处')
  assert.match(source, /retryBtn\.className = 'nv-retry'/, '失败行有重试按钮')
  assert.match(source, /if \(canRetry\) \{[\s\S]{0,700}meta\.append\(retryBtn\)/, '没带重试编号的行不放按钮')
  assert.match(source, /row\.dataset\.replyId \? '点这一行上的「重试」可以重新代读。' : videoRetryHint\(row\.dataset\.key\)/, '有按钮时点行也指向按钮')
  assert.match(source, /v\.recommendationErrorKind === 'balance' \? '● 余额不足' : '● 推荐失败'/, '行上的失败标签要区分余额不足与其它推荐错误')
  assert.match(source, /row\.dataset\.failedKind === 'balance'[\s\S]{0,260}模型 API 余额不足（402 Insufficient Balance）/, '点余额不足的行要说明余额不足和充值后重试')
  assert.match(source, /row\.dataset\.failedKind === 'recommendation'[\s\S]{0,260}重新获取推荐度/, '普通推荐错误不冒充余额不足')
  const css = read('extension/sidebar.html')
  assert.match(css, /\.nv-retry \{/, '按钮有样式')

  const start = source.indexOf('async function retryVideoReading(')
  const end = source.indexOf("document.getElementById('nb-video-act')?.addEventListener", start)
  assert.ok(start > 0 && end > start, 'retryVideoReading 要能从源码整段取出')
  const helper = source.slice(start, end)
  let click, request, reject = true, toasts = [], painted = 0, refreshed = 0
  const button = { disabled: false, textContent: '重试', addEventListener: (_, fn) => { click = fn } }
  const item = { key: 'video_BV1failedretry', title: '标题', failed: true, failedReplyId: 42, latestId: 0 }
  const context = vm.createContext({
    RECEIVER: 'http://localhost', _videoSending: new Map(), _backendAlive: true,
    showToast: (msg, isErr) => { toasts.push({ msg, isErr }) },
    videoRetryHint: () => '在视频页重新点「代读整个视频」可以重试。', pingOnce: () => {},
    paintVideoHistory: () => { painted++ }, paintVideoCard: () => {},
    refreshVideoHistory: async () => { refreshed++ },
    fetch: async (url, opts) => {
      request = { url, body: JSON.parse(opts.body) }
      if (reject) throw Error('本机服务未启动')
      return { ok: true, status: 200, json: async () => ({ ok: true, timestamp: 555 }) }
    },
  })
  vm.runInContext(helper + '\nretryVideoReading;', context)
  const retryVideoReading = vm.runInContext('retryVideoReading', context)

  // 提交失败：按钮恢复可点、行仍是失败态、提示原因
  await retryVideoReading(item, button)
  assert.equal(button.disabled, false)
  assert.equal(button.textContent, '重试')
  assert.equal(item.pending, undefined)
  assert.equal(toasts.at(-1).msg, '本机服务未启动')
  assert.equal(painted, 0)

  // 提交成功：原失败回复编号交给 /chat-retry，本行当场变运行态并重拉列表
  reject = false
  await retryVideoReading(item, button)
  assert.deepEqual(request, { url: 'http://localhost/chat-retry', body: { replyId: 42 } })
  assert.equal(item.pending, true)
  assert.equal(item.pendingSince, 555, '运行态从服务端确认的这一轮时间算起')
  assert.equal(item.failed, false)
  assert.ok(painted >= 1 && refreshed === 1, '画成运行态并以服务端为准重拉')
})
