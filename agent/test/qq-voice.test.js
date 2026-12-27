import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractIncomingMessage, extractIncomingText, QqBridge } from '../../receiver/qq-bridge.js'
import {
  decodeWavToPcm, speechBilledChars, speechTextFromMarkdown, splitReplySpeechChunks,
} from '../../receiver/qq-voice.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await check()) return
    await delay(5)
  }
  throw new Error('waitFor 超时')
}

function makeWav(pcm, { sampleRate = 16000, channels = 1, bits = 16 } = {}) {
  const header = Buffer.alloc(44)
  const blockAlign = channels * (bits / 8)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * blockAlign, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function voiceEvent({ id = 1, userId = 111, selfId = 222, file = 'record-abc' } = {}) {
  return {
    post_type: 'message', message_type: 'private', message_id: id,
    user_id: userId, self_id: selfId,
    message: [{ type: 'record', data: { file, path: 'C:/tmp/voice.amr', url: 'http://127.0.0.1/voice', file_size: '2048' } }],
  }
}

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.responder = null
    this._listeners = new Map()
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, [])
    this._listeners.get(type).push(fn)
  }
  _emit(type, event) { for (const fn of this._listeners.get(type) || []) fn(event) }
  open() { this.readyState = 1; this._emit('open', {}) }
  message(obj) { this._emit('message', { data: JSON.stringify(obj) }) }
  send(raw) {
    const action = JSON.parse(raw)
    this.sent.push(action)
    if (!action.echo) return
    Promise.resolve()
      .then(() => (this.responder ? this.responder(action) : { status: 'ok', retcode: 0, data: {} }))
      .then((res) => this.message({ ...res, echo: action.echo }))
      .catch(() => {})
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this._emit('close', {})
  }
}

function makeBridge({ transcribeVoice, synthesizeVoice, getReply } = {}) {
  const sockets = []
  const logs = []
  const submitted = []
  const bridge = new QqBridge({
    config: { enabled: true, wsUrl: 'ws://127.0.0.1:3001', accessToken: '', waitSeconds: 1 },
    pollIntervalMs: 5,
    actionTimeoutMs: 200,
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s },
    log: (line) => logs.push(line),
    submitQuestion: async (text) => { submitted.push(text); return 7 },
    getReply: getReply || (() => ({ status: 'ok', content: '收到' })),
    ...(transcribeVoice ? { transcribeVoice } : {}),
    ...(synthesizeVoice ? { synthesizeVoice } : {}),
  })
  return { bridge, sockets, logs, submitted }
}

test('WAV 解码：16 kHz 单声道 PCM 原样保留；48 kHz 双声道会混成单声道并重采样到 16 kHz', () => {
  const pcm = Buffer.alloc(320)
  for (let i = 0; i < 160; i++) pcm.writeInt16LE((i - 80) * 200, i * 2)
  assert.deepEqual(decodeWavToPcm(makeWav(pcm)), pcm)

  const frames = 480 // 48 kHz 下 10 ms，重采样到 16 kHz 后 160 个采样点
  const stereo = Buffer.alloc(frames * 4)
  for (let i = 0; i < frames; i++) {
    stereo.writeInt16LE(1000, i * 4)
    stereo.writeInt16LE(3000, i * 4 + 2)
  }
  const out = decodeWavToPcm(makeWav(stereo, { sampleRate: 48000, channels: 2 }))
  assert.equal(out.length, 160 * 2)
  for (let i = 0; i < 160; i++) assert.equal(out.readInt16LE(i * 2), 2000)

  assert.throws(() => decodeWavToPcm(Buffer.from('not a wav')), /WAV/)
  assert.throws(() => decodeWavToPcm(makeWav(Buffer.alloc(0))), /没有音频数据/)
})

test('入站识别：单独一条 record 是语音；文字混语音仍整条不支持', () => {
  const event = voiceEvent()
  assert.deepEqual(extractIncomingMessage(event), { kind: 'voice', userId: 111, file: 'record-abc' })
  assert.deepEqual(extractIncomingText(event), { kind: 'unsupported', reason: 'record' })
  const mixed = { ...event, message: [event.message[0], { type: 'text', data: { text: '顺便说一句' } }] }
  assert.deepEqual(extractIncomingMessage(mixed), { kind: 'unsupported', reason: 'record' })
  const group = { ...event, message_type: 'group', group_id: 1 }
  assert.equal(extractIncomingMessage(group).kind, 'ignore')
  const self = { ...event, user_id: 222, self_id: 222 }
  assert.equal(extractIncomingMessage(self).kind, 'ignore')
})

test('朗读文字：去掉 Markdown 代码块、链接地址和排版符号；按计费字符切成多段', () => {
  const md = '## 标题\n\n这是**重点**，见[说明](https://example.com)。\n\n```js\nconst x = 1\n```\n\n- 第一点\n- 第二点\n\n| 甲 | 乙 |\n|---|---|\n| 一 | 二 |'
  const spoken = speechTextFromMarkdown(md)
  assert.ok(!spoken.includes('const x'), '代码块不朗读')
  assert.ok(!spoken.includes('**'), '强调符号不朗读')
  assert.ok(!spoken.includes('https://'), '链接地址不朗读')
  assert.match(spoken, /标题/)
  assert.match(spoken, /这是重点，见说明。/)
  assert.match(spoken, /第一点/)

  const long = '这是一句用来测试分段的长句子，'.repeat(20)
  const chunks = splitReplySpeechChunks(long)
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) assert.ok(speechBilledChars(chunk) <= 300)
  assert.equal(chunks.join('').replace(/\s/g, ''), long.replace(/\s/g, ''))
})

test('QQ 语音：识别用户语音后，回答合成语音发回原用户；文字提问仍只回文字', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-voice-'))
  try {
    const pcm = Buffer.alloc(320)
    for (let i = 0; i < 160; i++) pcm.writeInt16LE((i - 80) * 100, i * 2)
    const wavPath = path.join(dir, 'voice.wav')
    fs.writeFileSync(wavPath, makeWav(pcm))
    const replyWav = makeWav(Buffer.alloc(320, 7))
    let seenPcm = null
    const synthTexts = []
    const env = makeBridge({
      transcribeVoice: async (buffer) => { seenPcm = Buffer.from(buffer); return { text: ' 语音里的问题 ' } },
      synthesizeVoice: async (text) => { synthTexts.push(text); return replyWav },
      getReply: () => ({ status: 'ok', content: '**收到**' }),
    })
    env.bridge.start()
    const sock = env.sockets[0]
    sock.open()
    let uploaded = null
    sock.responder = (action) => {
      if (action.action === 'get_record') return { status: 'ok', retcode: 0, data: { file: wavPath } }
      if (action.action === 'send_private_msg' && action.params.message[0].type === 'record') {
        uploaded = {
          file: action.params.message[0].data.file,
          bytes: fs.readFileSync(action.params.message[0].data.file),
        }
      }
      return { status: 'ok', retcode: 0, data: {} }
    }
    sock.message(voiceEvent())
    await waitFor(() => sock.sent.some((a) => a.action === 'send_private_msg'))
    const get = sock.sent.find((a) => a.action === 'get_record')
    assert.ok(get, '应调用 NapCat 的 get_record 取语音')
    assert.deepEqual(get.params, { file: 'record-abc', out_format: 'wav' })
    assert.deepEqual(env.submitted, ['语音里的问题'])
    assert.deepEqual(seenPcm, pcm)
    assert.deepEqual(synthTexts, ['收到'], '朗读前去掉 Markdown 标记')
    const reply = sock.sent.find((a) => a.action === 'send_private_msg')
    assert.equal(reply.params.user_id, 111)
    assert.equal(reply.params.message[0].type, 'record')
    assert.ok(uploaded, '发送语音时应带上可读的 WAV 临时文件')
    assert.deepEqual(uploaded.bytes, replyWav)
    assert.ok(!sock.sent.some((a) => a.action === 'send_private_msg' && a.params.message[0].type === 'text'), '语音提问不再另发文字回答')
    await waitFor(() => !fs.existsSync(uploaded.file), 500)
    env.bridge.stop()

    const textEnv = makeBridge({
      synthesizeVoice: async () => { throw new Error('文字提问不应调用语音合成') },
      getReply: () => ({ status: 'ok', content: '文字回答' }),
    })
    textEnv.bridge.start()
    const textSock = textEnv.sockets[0]
    textSock.open()
    textSock.message({ post_type: 'message', message_type: 'private', message_id: 88, user_id: 111, self_id: 222, message: [{ type: 'text', data: { text: '文字提问' } }] })
    await waitFor(() => textSock.sent.some((a) => a.action === 'send_private_msg'))
    const textReply = textSock.sent.find((a) => a.action === 'send_private_msg')
    assert.equal(textReply.params.message[0].type, 'text')
    assert.equal(textReply.params.message[0].data.text, '文字回答')
    assert.deepEqual(textEnv.submitted, ['文字提问'])
    textEnv.bridge.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QQ 语音回答：长回答拆成多条语音；语音合成失败时改发完整文字', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-voice-long-'))
  try {
    const wavPath = path.join(dir, 'voice.wav')
    const wav = makeWav(Buffer.alloc(320))
    fs.writeFileSync(wavPath, wav)
    const replyWav = makeWav(Buffer.alloc(160, 3))
    const longAnswer = '第一句话说明这个功能。'.repeat(20) + '最后一句。'
    const chunks = splitReplySpeechChunks(speechTextFromMarkdown(longAnswer))
    assert.ok(chunks.length >= 2)
    const synthTexts = []
    const env = makeBridge({
      transcribeVoice: async () => '请解释一下',
      synthesizeVoice: async (text) => { synthTexts.push(text); return replyWav },
      getReply: () => ({ status: 'ok', content: longAnswer }),
    })
    env.bridge.start()
    const sock = env.sockets[0]
    sock.open()
    sock.responder = (action) => action.action === 'get_record'
      ? { status: 'ok', retcode: 0, data: { file: wavPath } }
      : { status: 'ok', retcode: 0, data: {} }
    sock.message(voiceEvent({ id: 11 }))
    await waitFor(() => sock.sent.filter((a) => a.action === 'send_private_msg' && a.params.message[0].type === 'record').length === chunks.length)
    assert.deepEqual(synthTexts, chunks)
    assert.equal(sock.sent.filter((a) => a.action === 'send_private_msg' && a.params.message[0].type === 'text').length, 0)
    env.bridge.stop()

    const fallback = makeBridge({
      transcribeVoice: async () => '请解释一下',
      synthesizeVoice: async () => { throw new Error('语音合成服务未配置') },
      getReply: () => ({ status: 'ok', content: '语音合成失败时的完整文字回答' }),
    })
    fallback.bridge.start()
    const sock2 = fallback.sockets[0]
    sock2.open()
    sock2.responder = (action) => action.action === 'get_record'
      ? { status: 'ok', retcode: 0, data: { file: wavPath } }
      : { status: 'ok', retcode: 0, data: {} }
    sock2.message(voiceEvent({ id: 12 }))
    await waitFor(() => sock2.sent.some((a) => a.action === 'send_private_msg'))
    const reply = sock2.sent.find((a) => a.action === 'send_private_msg')
    assert.equal(reply.params.message[0].type, 'text')
    assert.equal(reply.params.message[0].data.text, '语音合成失败时的完整文字回答')
    assert.match(fallback.logs.join('\n'), /语音回答失败/)
    assert.match(fallback.logs.join('\n'), /语音合成服务未配置/)
    assert.ok(!sock2.sent.some((a) => a.action === 'send_private_msg' && a.params.message[0].type === 'record'))
    fallback.bridge.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QQ 语音：NapCat 只给 base64 时也能识别；取不到语音或没识别出文字时给出提示且不提交问题', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-voice-b64-'))
  try {
    const pcm = Buffer.alloc(320)
    const wav = makeWav(pcm)
    const wavPath = path.join(dir, 'voice.wav')
    fs.writeFileSync(wavPath, wav)

    const viaBase64 = makeBridge({ transcribeVoice: async () => '通过 base64 识别' })
    viaBase64.bridge.start()
    const sock = viaBase64.sockets[0]
    sock.open()
    sock.responder = (action) => action.action === 'get_record'
      ? { status: 'ok', retcode: 0, data: { file: path.join(dir, 'not-there.wav'), base64: wav.toString('base64') } }
      : { status: 'ok', retcode: 0, data: {} }
    sock.message(voiceEvent({ id: 2 }))
    await waitFor(() => sock.sent.some((a) => a.action === 'send_private_msg'))
    assert.deepEqual(viaBase64.submitted, ['通过 base64 识别'])
    viaBase64.bridge.stop()

    const failedFetch = makeBridge({ transcribeVoice: async () => '不应调用' })
    failedFetch.bridge.start()
    const sock2 = failedFetch.sockets[0]
    sock2.open()
    sock2.responder = (action) => action.action === 'get_record'
      ? { status: 'failed', retcode: 1200, data: null, wording: 'record expired' }
      : { status: 'ok', retcode: 0, data: {} }
    sock2.message(voiceEvent({ id: 3 }))
    await waitFor(() => sock2.sent.some((a) => a.action === 'send_private_msg'))
    assert.deepEqual(failedFetch.submitted, [])
    assert.match(sock2.sent.find((a) => a.action === 'send_private_msg').params.message[0].data.text, /语音暂时取不到/)
    assert.match(failedFetch.logs.join('\n'), /record expired/, '内部原因应留给日志排查')
    assert.ok(!sock2.sent.find((a) => a.action === 'send_private_msg').params.message[0].data.text.includes('record expired'), '内部原因不发回 QQ')
    failedFetch.bridge.stop()

    const emptyText = makeBridge({ transcribeVoice: async () => ({ text: '   ' }) })
    emptyText.bridge.start()
    const sock3 = emptyText.sockets[0]
    sock3.open()
    sock3.responder = (action) => action.action === 'get_record'
      ? { status: 'ok', retcode: 0, data: { file: wavPath } }
      : { status: 'ok', retcode: 0, data: {} }
    sock3.message(voiceEvent({ id: 4 }))
    await waitFor(() => sock3.sent.some((a) => a.action === 'send_private_msg'))
    assert.deepEqual(emptyText.submitted, [])
    assert.match(sock3.sent.find((a) => a.action === 'send_private_msg').params.message[0].data.text, /没有识别到文字/)
    emptyText.bridge.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
