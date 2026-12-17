import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const replyCommentsSource = fs.readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')

function helpers() {
  const start = sidebarSource.indexOf('function speechBilledChars(')
  const end = sidebarSource.indexOf('function replySpeechText(')
  assert.ok(start >= 0 && end > start, '找不到朗读文本切段函数')
  return vm.runInNewContext(
    sidebarSource.slice(start, end) + '\n;({ speechBilledChars, splitSpeechSentences, splitSpeechChunks })',
    {},
  )
}

test('朗读文本按计费字符切段：汉字算 2 个，短句尽量合并', () => {
  const h = helpers()
  assert.equal(h.speechBilledChars('你好A，world'), 11)
  assert.deepEqual(Array.from(h.splitSpeechChunks('你好。世界！', 5)), ['你好。', '世界！'])
  assert.deepEqual(Array.from(h.splitSpeechChunks('你好。世界！', 100)), ['你好。 世界！'])
  assert.deepEqual(Array.from(h.splitSpeechChunks('One. Two! Three?', 100)), ['One. Two! Three?'])
})

test('超过上限且没有标点的长文本也会切到计费上限内', () => {
  const h = helpers()
  const source = '汉'.repeat(5000)
  const chunks = h.splitSpeechChunks(source, 1000)
  assert.equal(chunks.length, 10)
  assert.ok(chunks.every(chunk => h.speechBilledChars(chunk) <= 1000))
  assert.equal(chunks.join(''), source)
})

test('默认按 300 计费字符分段（中文约 30 秒），超长句先在逗号处分句', () => {
  const h = helpers()
  const long = '汉'.repeat(1000)
  const chunks = h.splitSpeechChunks(long)
  assert.equal(chunks.length, 7)
  assert.ok(chunks.every(chunk => h.speechBilledChars(chunk) <= 300))
  assert.equal(chunks.join(''), long)

  const source = '甲'.repeat(80) + '，' + '乙'.repeat(80) + '。'
  const clauses = h.splitSpeechChunks(source)
  assert.deepEqual(Array.from(clauses), ['甲'.repeat(80) + '，', '乙'.repeat(80) + '。'])
  assert.equal(clauses.join(''), source)
})

test('助手回复会挂朗读按钮，回复注释不会把按钮文字算进正文', () => {
  assert.match(sidebarSource, /function ensureReplySpeakButton\(el\)/)
  assert.match(sidebarSource, /fetch\(`\$\{RECEIVER\}\/speech\/tts-stream`/)
  assert.match(sidebarSource, /new AudioCtor\(\)/)
  assert.match(sidebarSource, /const REPLY_SPEECH_SEGMENT_BILLED = 300/)
  assert.match(sidebarSource, /const REPLY_SPEECH_DISPATCH_BELOW_SECONDS = 15/)
  assert.match(sidebarSource, /waitReplySpeechQueueAtMost\(state, REPLY_SPEECH_DISPATCH_BELOW_SECONDS\)/)
  assert.match(sidebarSource, /globalThis\.CoreadSpeechStretch\?\.createSpeechStretcher\?\.\(1 \/ state\.ttsSpeed/)
  assert.match(sidebarSource, /audio\.playbackRate = normalizeTtsSpeed\(speed\)/)
  assert.match(sidebarSource, /addRetryButton\(el, retryReplyId\)[\s\S]{0,80}if \(!retryReplyId\) ensureReplySpeakButton\(el\)/)
  assert.match(html, /\.reply-actions\s*\{/)
  assert.match(html, /\.reply-speak\s*\{/)
  assert.match(replyCommentsSource, /\.rc-question-annotations,\s*\.reply-actions/)
})

test('「添加到对话」的评论弹窗必须被语音当最上层弹窗，焦点在侧栏输入框时也转写进评论框', () => {
  // 语音落点优先找 dialog[open] / [aria-modal="true"]；评论弹窗原先只是普通 form，
  // 点侧栏麦克风后焦点在按钮上，转写就退回了侧栏主输入框（用户实报）。
  assert.match(replyCommentsSource, /editorPanel\.setAttribute\('role', 'dialog'\)/)
  assert.match(replyCommentsSource, /editorPanel\.setAttribute\('aria-modal', 'true'\)/)
  const voiceFocus = fs.readFileSync(new URL('../voice-focus.js', import.meta.url), 'utf8')
  assert.match(voiceFocus, /dialog\[open\], \[aria-modal="true"\]/)
})
