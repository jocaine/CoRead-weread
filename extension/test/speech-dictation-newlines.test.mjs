import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8')

function loadSpeech(replyText) {
  const inserted = [], events = [], sent = [], toasts = []
  const input = {
    isConnected: true, selectionStart: 0, selectionEnd: 0,
    getClientRects: () => [{}],
    setRangeText(text, start, end, mode) { inserted.push({ text, start, end, mode }); this.value = text },
    dispatchEvent(event) { events.push(event.type) },
    focus() {},
  }
  const button = {
    dataset: {}, disabled: false, title: '',
    setAttribute() {}, querySelectorAll: () => [],
  }
  class FakeRecorder {
    constructor(stream) { this.mimeType = 'audio/webm'; this.state = 'inactive' }
    start() {
      this.state = 'recording'
      setTimeout(() => {
        if (this.state !== 'recording') return
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['audio']) })
        this.onstop?.()
      }, 0)
    }
    stop() {
      if (this.state !== 'recording') return
      this.state = 'inactive'
      this.ondataavailable?.({ data: new Blob(['audio']) })
      this.onstop?.()
    }
  }
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239', Blob,
    Event: class { constructor(type, options) { this.type = type; this.bubbles = !!options?.bubbles } },
    setTimeout, clearTimeout, setInterval, clearInterval,
    showToast: (...args) => toasts.push(args),
    navigator: {
      permissions: { query: async () => ({ state: 'granted' }) },
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
    },
    MediaRecorder: FakeRecorder,
    AudioContext: class { async decodeAudioData() { return { duration: 1 } } async close() {} },
    OfflineAudioContext: class {
      constructor() { this.destination = {} }
      createBufferSource() { return { connect() {}, start() {}, buffer: null } }
      async startRendering() { return { getChannelData: () => new Float32Array(16000) } }
    },
    document: { getElementById: () => null },
    fetch: async url => {
      if (String(url).endsWith('/speech/status')) return { ok: true, json: async () => ({ ready: true }) }
      if (String(url).endsWith('/speech/transcribe')) return { ok: true, json: async () => ({ text: replyText }) }
      throw Error('unexpected fetch ' + url)
    },
  })
  vm.runInContext(source, context)
  const speech = vm.runInContext('localSpeech', context)
  return { speech, inserted, events, sent, toasts, input, button }
}

test('本地识别按停顿分段后的换行：麦克风写入输入框和自动发送都接回同一行', async () => {
  const { speech, inserted, events, sent, toasts, input, button } = loadSpeech('今天天气很好。\n我们一起出去散步吧。')
  await speech.microphone(input, button, { autoSend: true, onTranscribed: text => sent.push(text) })
  assert.deepEqual(toasts, [])
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0].text, '今天天气很好。我们一起出去散步吧。', '中文分段不保留换行、不在标点后凭空加空格')
  assert.equal(inserted[0].text.includes('\n'), false)
  assert.deepEqual(events, ['input'], '仍派发 input 让输入框完成自适应高度等更新')
  assert.deepEqual(sent, ['今天天气很好。我们一起出去散步吧。'], '懒人模式自动发送的文本同样没有分段换行')
})

test('接句规则：去掉分段换行，中文直接相接，西文两侧之间补一个空格，原有自动换行不变', () => {
  const { speech } = loadSpeech('')
  const join = speech.joinDictationText
  assert.equal(join('今天天气很好。\n我们一起出去散步吧。'), '今天天气很好。我们一起出去散步吧。')
  assert.equal(join('第一段\n\n第二段'), '第一段第二段')
  assert.equal(join('Hello world.\nHow are you?'), 'Hello world. How are you?')
  assert.equal(join('line one\r\nline two'), 'line one line two')
  assert.equal(join('你好\nHello'), '你好Hello')
  assert.equal(join('  前面有空格\n后面有空格  '), '前面有空格后面有空格')
})
