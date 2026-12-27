import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  deepSeekAsrEndpoint, deepSeekTtsEndpoint, pcmToWav, readSpeechConfig, setSpeechProvider, setTtsVoice,
  splitSpeechPcm, streamDeepSeekSpeech, synthesizeDeepSeekSpeech, transcribeDeepSeekSpeech,
  SPEECH_MODEL_FILES, speechStatus, removeLocalSpeechModel,
} from '../lib/local-speech.js'

test('视频停止时中断云端识别，不重试也不发送下一段', async () => {
  const controller = new AbortController()
  let requests = 0
  let upstream
  const result = transcribeDeepSeekSpeech(Buffer.alloc(64000), {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    signal: controller.signal, chunkSeconds: 1, retryDelays: [0],
    fetch: async (_, { signal }) => {
      requests++
      upstream = signal
      controller.abort()
      signal.throwIfAborted()
    },
  })
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(upstream.aborted, true)
  assert.equal(requests, 1)
})

test('视频停止打断等待重试，旧调用不传停止信号仍可识别', async () => {
  const controller = new AbortController()
  let requests = 0
  const options = {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' }, retryDelays: [1000],
    fetch: async () => {
      if (++requests === 1) {
        setImmediate(() => controller.abort())
        return new Response('{}', { status: 503 })
      }
      return Response.json({ text: '旧版' })
    },
  }
  await assert.rejects(transcribeDeepSeekSpeech(Buffer.alloc(2), { ...options, signal: controller.signal }),
    { name: 'AbortError' })
  assert.equal(requests, 1)
  assert.equal((await transcribeDeepSeekSpeech(Buffer.alloc(2), options)).text, '旧版')
})

test('语音识别默认用 DeepSeek API，切换方式时保留模型目录和 TTS 音色', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-speech-config-'))
  const file = path.join(directory, 'config.json')
  try {
    const defaults = { protocol: 'auto', model: '', template: '', customBase: '', customKey: '' }
    assert.deepEqual(await readSpeechConfig(file), { provider: 'deepseek', directory: '', ttsVoice: 'stella', ...defaults })
    await setSpeechProvider('local', file)
    assert.deepEqual(await readSpeechConfig(file), { provider: 'local', directory: '', ttsVoice: 'stella', ...defaults })
    fs.writeFileSync(file, JSON.stringify({ provider: 'local', directory: '/models/sensevoice', ttsVoice: 'tide' }))
    await setSpeechProvider('deepseek', file)
    assert.deepEqual(await readSpeechConfig(file), {
      provider: 'deepseek', directory: '/models/sensevoice', ttsVoice: 'tide', ...defaults,
    })
    await setTtsVoice('stella', file)
    assert.equal((await readSpeechConfig(file)).ttsVoice, 'stella')
    await assert.rejects(setTtsVoice('other', file), /语音音色/)
    fs.writeFileSync(file, '{')
    assert.deepEqual(await readSpeechConfig(file), { provider: 'deepseek', directory: '', ttsVoice: 'stella', ...defaults })
    await assert.rejects(setSpeechProvider('other', file), /不支持的语音识别方式/)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('DeepSeek 语音识别地址兼容带 /v1 和不带 /v1 的 API 地址', () => {
  assert.equal(deepSeekAsrEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(deepSeekAsrEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(deepSeekAsrEndpoint('https://proxy.example/api/v1'), 'https://proxy.example/api/v1/tools/asr')
  assert.equal(deepSeekAsrEndpoint(''), '')
  assert.equal(deepSeekTtsEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(deepSeekTtsEndpoint('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/tools/tts')
})

function createSpeechModel(directory) {
  fs.mkdirSync(directory, { recursive: true })
  for (const { name, size } of SPEECH_MODEL_FILES) {
    const file = path.join(directory, name)
    const fd = fs.openSync(file, 'w')
    fs.ftruncateSync(fd, size)
    fs.closeSync(fd)
  }
}

test('只卸载 CoRead 下载的本地模型，已有目录里的模型保留', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-speech-model-'))
  const managed = path.join(root, 'downloaded')
  const home = path.join(root, 'existing')
  const configFile = path.join(root, 'config.json')
  const options = { configFile, modelDirectory: managed, homeModelDirectory: home }
  const modelFile = name => path.join(managed, name)
  try {
    fs.writeFileSync(configFile, JSON.stringify({ provider: 'local' }))
    createSpeechModel(managed)
    const initial = await speechStatus(options)
    assert.equal(initial.videoChunkSeconds, 110)
    assert.equal(initial.modelSource, 'downloaded')
    assert.equal(initial.modelPresent, true)

    // 两个目录都有模型：卸载只删 CoRead 下载的那份，已有模型还在。
    createSpeechModel(home)
    fs.writeFileSync(modelFile(SPEECH_MODEL_FILES[1].name) + '.part', 'partial')
    let status = await removeLocalSpeechModel(options)
    assert.equal(status.modelSource, 'existing')
    assert.equal(status.modelPresent, true)
    assert.equal(status.switchedToCloud, false)
    assert.equal((await readSpeechConfig(configFile)).provider, 'local')
    for (const { name } of SPEECH_MODEL_FILES) {
      assert.equal(fs.existsSync(modelFile(name)), false)
      assert.equal(fs.existsSync(modelFile(name) + '.part'), false)
      assert.equal(fs.existsSync(path.join(home, name)), true)
    }

    // 只剩已有模型：不提供卸载，调用也不会删它。
    await assert.rejects(removeLocalSpeechModel(options), /不是 CoRead 下载的/)
    assert.equal(fs.existsSync(path.join(home, SPEECH_MODEL_FILES[0].name)), true)

    // 自己下载的模型是唯一本地模型：删完自动切回云端识别。
    createSpeechModel(managed)
    fs.rmSync(home, { recursive: true, force: true })
    status = await removeLocalSpeechModel(options)
    assert.equal(status.modelSource, 'none')
    assert.equal(status.modelPresent, false)
    assert.equal(status.switchedToCloud, true)
    assert.equal((await readSpeechConfig(configFile)).provider, 'deepseek')
    await assert.rejects(removeLocalSpeechModel(options), /没有可卸载/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('16 位单声道 PCM 包成 16k WAV，并按 API 上限切段', () => {
  const pcm = Buffer.from([1, 2, 3, 4])
  const wav = pcmToWav(pcm)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length)
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.readUInt32LE(40), pcm.length)
  assert.deepEqual(wav.subarray(44), pcm)

  const chunks = splitSpeechPcm(Buffer.alloc(5 * 16000 * 2), 2)
  assert.deepEqual(chunks.map(chunk => [chunk.startSec, chunk.endSec]), [[0, 2], [2, 4], [4, 5]])
})

test('DeepSeek 语音识别逐段上传 WAV，并把每段文字与时间轴拼起来', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const file = init.body.get('file')
    const bytes = Buffer.from(await file.arrayBuffer())
    calls.push({ url, authorization: init.headers.authorization, type: file.type, bytes })
    return new Response(JSON.stringify({ request_id: 'r' + calls.length,
      text: '第' + calls.length + '段', duration_ms: 2000 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  const result = await transcribeDeepSeekSpeech(Buffer.alloc(5 * 16000 * 2, 1), {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: fetchImpl,
    chunkSeconds: 2,
    retryDelays: [],
  })
  assert.equal(result.text, '第1段\n第2段\n第3段')
  assert.deepEqual(result.segments, [
    { start: 0, end: 2, text: '第1段' },
    { start: 2, end: 4, text: '第2段' },
    { start: 4, end: 5, text: '第3段' },
  ])
  assert.equal(calls.length, 3)
  for (const call of calls) {
    assert.equal(call.url, 'https://api.deepseek.com/v1/tools/asr')
    assert.equal(call.authorization, 'Bearer sk-test')
    assert.equal(call.type, 'audio/wav')
    assert.equal(call.bytes.toString('ascii', 0, 4), 'RIFF')
    assert.equal(call.bytes.readUInt32LE(24), 16000)
  }
  assert.deepEqual(calls.map(call => call.bytes.readUInt32LE(40)), [64000, 64000, 32000])
})

test('允许长视频中间静音，旧版整段识别仍提示没有人声', async () => {
  const options = {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: async () => Response.json({ text: '' }),
  }
  const silence = Buffer.alloc(32000)
  await assert.rejects(transcribeDeepSeekSpeech(silence, options), /没有识别到人声/)
  assert.deepEqual(await transcribeDeepSeekSpeech(silence, { ...options, allowSilence: true }),
    { text: '', segments: [] })
})

test('DeepSeek 语音识别遇到服务繁忙会重试，格式错误不重试，未配置时直接说明', async () => {
  let attempts = 0
  const busyThenOk = async () => {
    attempts++
    if (attempts === 1) return new Response('busy', { status: 503 })
    return new Response(JSON.stringify({ text: '重试成功' }), { status: 200 })
  }
  const result = await transcribeDeepSeekSpeech(Buffer.alloc(32000), {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: busyThenOk,
    retryDelays: [0],
  })
  assert.equal(result.text, '重试成功')
  assert.equal(attempts, 2)

  let invalidAttempts = 0
  const invalid = async () => {
    invalidAttempts++
    return new Response(JSON.stringify({ error: { message: 'bad audio' } }), { status: 400 })
  }
  await assert.rejects(transcribeDeepSeekSpeech(Buffer.alloc(32000), {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: invalid,
    retryDelays: [0, 0],
  }), /音频格式不符合要求/)
  assert.equal(invalidAttempts, 1)

  await assert.rejects(transcribeDeepSeekSpeech(Buffer.alloc(2), {
    config: { apiBase: '', apiKey: '' },
  }), /模型配置/)
})

test('DeepSeek 语音合成：请求音色与格式、返回 WAV、计费字符上限和错误提示', async () => {
  const calls = []
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)])
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } })
  }
  const audio = await synthesizeDeepSeekSpeech('你好', {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: fetchImpl,
    voice: 'tide',
    retryDelays: [],
  })
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(calls[0].body, { text: '你好', voice_id: 'tide', format: 'wav', filter_markdown: true })

  await assert.rejects(synthesizeDeepSeekSpeech('   ', { config: { apiBase: 'https://api.deepseek.com' } }), /没有可朗读的文本/)
  await assert.rejects(synthesizeDeepSeekSpeech('汉'.repeat(5001), {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
  }), /10000 个计费字符/)
  await assert.rejects(synthesizeDeepSeekSpeech('你好', {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: async () => new Response(JSON.stringify({ error: { message: 'Content Exists Risk' } }), { status: 400 }),
    retryDelays: [],
  }), /内容审核/)
  await assert.rejects(synthesizeDeepSeekSpeech('你好', {
    config: { apiBase: '', apiKey: '' },
  }), /模型配置/)
})

test('DeepSeek 语音合成遇到服务繁忙会重试', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts++
    if (attempts === 1) return new Response('busy', { status: 503 })
    return new Response(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)]), { status: 200 })
  }
  await synthesizeDeepSeekSpeech('你好', {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: fetchImpl,
    retryDelays: [0],
  })
  assert.equal(attempts, 2)
})

test('DeepSeek 语音合成流式：请求 pcm，拿到响应头就返回，不攒整段音频', { timeout: 3000 }, async () => {
  let controller
  let requestBody
  const fetchImpl = async (url, init) => {
    requestBody = JSON.parse(init.body)
    const body = new ReadableStream({
      start(stream) {
        controller = stream
        stream.enqueue(new Uint8Array([1, 2, 3, 4]))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'audio/pcm' } })
  }
  const stream = await streamDeepSeekSpeech('你好', {
    config: { apiBase: 'https://api.deepseek.com', apiKey: 'sk-test' },
    fetch: fetchImpl,
    retryDelays: [],
  })
  assert.equal(requestBody.format, 'pcm')
  const iterator = stream[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.deepEqual(Array.from(first.value), [1, 2, 3, 4])
  controller.close()
  assert.equal((await iterator.next()).done, true)
})
