import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const sidebar = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const reader = fs.readFileSync(new URL('../reader.js', import.meta.url), 'utf8')
const background = fs.readFileSync(new URL('../translate-background.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')

test('懒人模式语音在自动发送前接入"PDF 自动划引用"', () => {
  assert.match(sidebar, /onTranscribed: \(text\) => \{ if \(voiceLazyMode\) void submitLazyVoice\(text, input\.id === 'input'\) \}/)
  assert.match(sidebar, /async function submitLazyVoice\(transcript, mainInput\)/)
  assert.match(sidebar, /await autoQuoteFromVoice\(gate\.text\)/)
  assert.match(sidebar, /async function autoQuoteFromVoice\(transcript\)/)
  assert.match(sidebar, /type: 'voiceQuote'/)
  // 只在主输入框（对 AI 提问）时才尝试；弹窗里的语音不抢做引用
  assert.match(sidebar, /mainInput === true/)
})

test('自动划线受"口令"控制：有口令才找，找不到退回输入框不自动发', () => {
  // 经典脚本比 sidebar.js 先加载，提供 CoreadVoiceQuoteTrigger
  assert.match(html, /<script src="voice-quote-trigger\.js"><\/script>[\s\S]{0,160}<script src="sidebar\.js"><\/script>/)
  assert.match(html, /id="voice-quote-trigger"/)
  assert.match(sidebar, /const VOICE_QUOTE_TRIGGER_KEY = 'voiceQuoteTrigger'/)
  assert.match(sidebar, /async function loadVoiceQuoteTrigger\(/)
  assert.match(sidebar, /api\.take\(transcript, voiceQuoteTriggers\)/)
  assert.match(sidebar, /outcome\.attempted && !outcome\.quoted/)
  assert.match(sidebar, /已放回输入框/)
})

test('语音自动划引用的消息链在后台白名单与阅读器里都接好了', () => {
  // 后台转发是白名单式的：漏了 transcript 就会变成"点了没反应"
  assert.match(background, /transcript: msg && msg\.transcript/)
  assert.match(background, /requestId: msg && msg\.requestId/)
  assert.match(reader, /if \(type === 'voiceQuote'\) return await voiceQuote\(msg\)/)
  assert.match(reader, /collectSearchBook/)
  assert.match(reader, /findApproximateText/)
  // 先搜当前页附近，找不到才按需整本提取；不再在打开书时预热整本
  assert.match(reader, /getNearbyVoiceSearchModel/)
  assert.doesNotMatch(reader, /warmVoiceSearchModel\(\)/)
  // 同一条命令会从"侧栏直发"和"后台广播"各到一次，按请求号去重
  assert.match(reader, /voiceQuoteRequests/)
  // 命中的只是半句时，设引用前先扩到所在整句
  assert.match(reader, /expandRangeToSentence/)
  assert.match(reader, /const anchors = await expandQuoteAnchors\(hit\.anchors\)/)
  // 引用/对话里的书名用 PDF 元数据里的完整标题（取不到回退文件名）
  assert.match(reader, /doc\.getMetadata\(\)/)
  assert.match(reader, /bookTitle: state\.bookTitle \|\| state\.name \|\| ''/)
})
