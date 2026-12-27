import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { checkCapability, classifyProbeFailure } from '../lib/model-capabilities.js'
import {
  readSpeechConfig, updateSpeechSettings, resolveAsrConfig, openAiAsrEndpoint,
  transcribeOpenAiSpeech, transcribeCustomSpeech, validateAsrTemplate,
} from '../lib/local-speech.js'

function setup({ chat = { apiBase: 'https://api.deepseek.com', apiKey: 'sk-chat', model: 'deepseek-flash' }, speech = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-capability-'))
  const configFile = path.join(dir, 'api-config.json')
  const speechFile = path.join(dir, 'speech.json')
  const cacheFile = path.join(dir, 'capabilities.json')
  const envFile = path.join(dir, 'no-env')
  if (chat) fs.writeFileSync(configFile, JSON.stringify(chat))
  if (speech) fs.writeFileSync(speechFile, JSON.stringify(speech))
  return {
    configFile, speechFile, cacheFile, envFile, dir,
    options(extra = {}) { return { env: {}, configFile, envFile, speechFile, cacheFile, ...extra } },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

const okResponse = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) })
const errResponse = (status, body) => ({ ok: false, status, text: async () => JSON.stringify(body) })

test('探测失败分类：欠费/鉴权/限流/5xx 都只是「没测成」，不是「不支持」', () => {
  for (const [modality, status, body] of [
    ['vision', 402, '{"error":{"message":"Insufficient Balance"}}'],
    ['asr', 402, ''],
    ['tts', 401, 'Unauthorized'],
    ['vision', 429, 'rate limit'],
    ['asr', 503, 'busy'],
  ]) {
    const r = classifyProbeFailure(modality, status, body)
    assert.equal(r.state, 'unknown', modality + ' HTTP ' + status)
    assert.notEqual(r.code, 'UNSUPPORTED')
  }
  const balance = classifyProbeFailure('vision', 402, '')
  assert.equal(balance.code, 'BALANCE')
  assert.match(balance.message, /余额不足/)
  assert.match(balance.message, /重新检测/)

  assert.equal(classifyProbeFailure('vision', 400, '{"error":{"message":"image input is not supported by this model"}}').state, 'unsupported')
  assert.equal(classifyProbeFailure('asr', 404, 'not found').state, 'unsupported')
  assert.match(classifyProbeFailure('asr', 404, 'not found').message, /接口类型/)
  assert.equal(classifyProbeFailure('vision', 404, 'model not found').state, 'unknown')
})

test('视觉探测：成功会缓存，按缓存返回；欠费不落盘，充值后可立刻重测', async () => {
  const s = setup()
  try {
    let calls = 0
    let reply = okResponse({ choices: [{ message: { content: 'ok' } }] })
    const fetchImpl = async (url, init) => {
      if (/\/user\/balance$/.test(String(url))) return { ok: true, status: 200, json: async () => ({ is_available: true }) }
      calls++
      assert.match(String(url), /\/chat\/completions$/)
      const body = JSON.parse(init.body)
      assert.equal(body.model, 'deepseek-flash')
      assert.equal(body.messages[0].content[1].type, 'image_url')
      return reply
    }
    const first = await checkCapability('vision', { ...s.options(), fetchImpl })
    assert.equal(first.state, 'supported')
    assert.equal(first.cached, false)
    const second = await checkCapability('vision', { ...s.options(), fetchImpl })
    assert.equal(second.state, 'supported')
    assert.equal(second.cached, true)
    assert.equal(calls, 1)

    reply = errResponse(402, { error: { message: 'Insufficient Balance' } })
    const third = await checkCapability('vision', { ...s.options(), fetchImpl, refresh: true })
    assert.equal(third.state, 'unknown')
    assert.equal(third.code, 'BALANCE')
    assert.equal(calls, 2)
    // 欠费的结果不写进缓存：下一次（不 refresh）也会重新检测
    reply = okResponse({ choices: [{ message: { content: 'ok' } }] })
    const fourth = await checkCapability('vision', { ...s.options(), fetchImpl })
    assert.equal(fourth.state, 'supported')
    assert.equal(calls, 3)
    const saved = fs.readFileSync(s.cacheFile, 'utf8')
    assert.ok(!/sk-chat/.test(saved), '缓存里不能有明文 Key')
  } finally { s.cleanup() }
})

test('DeepSeek 余额预检：余额不足时不发探测请求，直接说明欠费', async () => {
  const s = setup()
  try {
    const seen = []
    const r = await checkCapability('vision', { ...s.options(), fetchImpl: async (url) => {
      seen.push(String(url))
      if (/\/user\/balance$/.test(String(url))) return { ok: true, status: 200, json: async () => ({ is_available: false }) }
      throw Error('余额不足时不应发付费探测请求')
    } })
    assert.equal(r.state, 'unknown')
    assert.equal(r.code, 'BALANCE')
    assert.equal(seen.length, 1)
    assert.match(seen[0], /\/user\/balance$/)
    assert.equal(fs.existsSync(s.cacheFile), false)
  } finally { s.cleanup() }
})

test('未配置对话模型或未填语音识别模型时不发请求，说明缺什么', async () => {
  const s = setup({ chat: null })
  try {
    const r = await checkCapability('vision', { ...s.options(), fetchImpl: async () => { throw Error('不应发请求') } })
    assert.equal(r.state, 'unknown')
    assert.equal(r.code, 'NOT_CONFIGURED')
    assert.equal(fs.existsSync(s.cacheFile), false)
  } finally { s.cleanup() }

  const s2 = setup({ speech: { provider: 'deepseek', protocol: 'openai', model: '' } })
  try {
    const r = await checkCapability('asr', { ...s2.options(), fetchImpl: async () => { throw Error('不应发请求') } })
    assert.equal(r.state, 'unknown')
    assert.equal(r.code, 'INCOMPLETE')
    assert.match(r.message, /语音识别模型/)
  } finally { s2.cleanup() }
})

test('语音识别探测：「使用对话模型」沿用对话地址，接口类型决定打哪个接口', async () => {
  // DeepSeek 官方地址 + 自动识别 → /v1/tools/asr
  const s = setup()
  try {
    const seen = []
    const fetchImpl = async (url, init) => {
      if (/\/user\/balance$/.test(String(url))) return { ok: true, status: 200, json: async () => ({ is_available: true }) }
      seen.push({ url: String(url), contentType: init.headers?.['content-type'] || '' })
      return okResponse({ text: '' })
    }
    const r = await checkCapability('asr', { ...s.options(), fetchImpl })
    assert.equal(r.state, 'supported')
    assert.match(seen[0].url, /^https:\/\/api\.deepseek\.com\/v1\/tools\/asr$/)
  } finally { s.cleanup() }

  // 非 DeepSeek 地址 + 自动 → OpenAI 兼容 /audio/transcriptions；显式 DeepSeek 接口则走 tools/asr
  const s2 = setup({ chat: { apiBase: 'https://proxy.example.com/v1', apiKey: 'sk-x', model: 'my-model' }, speech: { protocol: 'openai', model: 'whisper-1' } })
  try {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push(String(url))
      return okResponse({ text: '你好' })
    }
    const r = await checkCapability('asr', { ...s2.options(), fetchImpl })
    assert.equal(r.state, 'supported')
    assert.equal(seen[0], 'https://proxy.example.com/v1/audio/transcriptions')
    const r2 = await checkCapability('asr', { ...s2.options({ fetchImpl }), fetchImpl, refresh: true })
    assert.equal(seen[1], 'https://proxy.example.com/v1/audio/transcriptions')
    assert.equal(r2.state, 'supported')
  } finally { s2.cleanup() }

  // 上游明确说接口不存在 → 不能沿用；欠费 → 没测成
  const s3 = setup({ chat: { apiBase: 'https://vendor.example.com/v1', apiKey: 'sk-v', model: 'vendor-chat' }, speech: { protocol: 'openai', model: 'asr-1' } })
  try {
    const missing = await checkCapability('asr', { ...s3.options(), fetchImpl: async () => errResponse(404, { error: 'not found' }) })
    assert.equal(missing.state, 'unsupported')
    assert.match(missing.message, /接口类型/)
    const unpaid = await checkCapability('asr', { ...s3.options(), fetchImpl: async () => errResponse(402, { error: { message: 'Insufficient Balance' } }), refresh: true })
    assert.equal(unpaid.state, 'unknown')
    assert.equal(unpaid.code, 'BALANCE')
  } finally { s3.cleanup() }
})

test('朗读探测：跟随对话模型打同一个服务商的合成接口；成功与余额不足分开处理', async () => {
  const s = setup()
  try {
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(96, 1)])
    let reply = { ok: true, status: 200, headers: { get: () => 'audio/wav' }, arrayBuffer: async () => wav }
    let calls = 0
    const fetchImpl = async (url) => {
      if (/\/user\/balance$/.test(String(url))) return { ok: true, status: 200, json: async () => ({ is_available: true }) }
      calls++
      assert.match(String(url), /\/v1\/tools\/tts$/)
      return reply
    }
    const ok = await checkCapability('tts', { ...s.options(), fetchImpl })
    assert.equal(ok.state, 'supported')
    reply = { ok: false, status: 402, text: async () => JSON.stringify({ error: { message: 'Insufficient Balance' } }) }
    const unpaid = await checkCapability('tts', { ...s.options(), fetchImpl, refresh: true })
    assert.equal(unpaid.state, 'unknown')
    assert.equal(unpaid.code, 'BALANCE')
    assert.equal(calls, 2)
  } finally { s.cleanup() }
})

test('语音识别设置：三种来源都能保存；其他 API 校验地址、Key 与识别模型', async () => {
  const s = setup()
  try {
    // 旧配置只有 provider：按「使用对话模型 + 自动接口」处理
    fs.writeFileSync(s.speechFile, JSON.stringify({ provider: 'deepseek' }))
    let cfg = await readSpeechConfig(s.speechFile)
    assert.equal(cfg.protocol, 'auto')
    assert.equal(resolveAsrConfig(cfg, { apiBase: 'https://api.deepseek.com', apiKey: 'k' }).config.protocol, 'deepseek')

    // 切到其他 API：缺地址/Key 被拒
    let r = await updateSpeechSettings({ provider: 'custom', protocol: 'openai', model: 'whisper-1' }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, false)
    assert.match(r.error, /地址/)

    r = await updateSpeechSettings({ provider: 'custom', protocol: 'openai', customBase: 'https://asr.example/v1', customKey: 'sk-asr', model: 'whisper-1' }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, true)
    cfg = await readSpeechConfig(s.speechFile)
    assert.equal(cfg.provider, 'custom')
    assert.equal(cfg.customBase, 'https://asr.example/v1')
    assert.equal(cfg.protocol, 'openai')
    assert.equal(cfg.model, 'whisper-1')
    const resolved = resolveAsrConfig(cfg, {})
    assert.equal(resolved.configured, true)
    assert.equal(resolved.config.apiBase, 'https://asr.example/v1')
    assert.equal(resolved.config.apiKey, 'sk-asr')
    assert.equal(r.value.custom.hasApiKey, true)
    assert.ok(!JSON.stringify(r.value).includes('sk-asr'), '状态里不能回传明文 Key')

    // 留空 Key = 保留原值；清除 = 写空
    r = await updateSpeechSettings({ provider: 'custom', protocol: 'openai', customBase: 'https://asr.example/v1', customKey: '', model: 'whisper-2' }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, true)
    assert.equal((await readSpeechConfig(s.speechFile)).customKey, 'sk-asr')
    r = await updateSpeechSettings({ provider: 'custom', protocol: 'openai', customBase: 'https://asr.example/v1', model: 'whisper-2', clearCustomKey: true }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, false, '清除 Key 后其他 API 不完整，不能保存成功')
    assert.equal((await readSpeechConfig(s.speechFile)).customKey, 'sk-asr')

    // 改回使用对话模型时不删除其他 API 的配置
    r = await updateSpeechSettings({ provider: 'deepseek', protocol: 'auto' }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, true)
    cfg = await readSpeechConfig(s.speechFile)
    assert.equal(cfg.provider, 'deepseek')
    assert.equal(cfg.customBase, 'https://asr.example/v1')
    assert.equal(cfg.customKey, 'sk-asr')

    r = await updateSpeechSettings({ provider: 'local' }, { configFile: s.speechFile, configApiFile: s.configFile, env: {}, envFile: s.envFile })
    assert.equal(r.ok, true)
    assert.equal((await readSpeechConfig(s.speechFile)).provider, 'local')
  } finally { s.cleanup() }
})

test('OpenAI 兼容 / 自定义模板识别：请求格式与返回文字', async () => {
  assert.equal(openAiAsrEndpoint('https://api.example.com'), 'https://api.example.com/v1/audio/transcriptions')
  assert.equal(openAiAsrEndpoint('https://api.example.com/v1/'), 'https://api.example.com/v1/audio/transcriptions')
  assert.equal(openAiAsrEndpoint('https://api.example.com/openai/v1'), 'https://api.example.com/openai/v1/audio/transcriptions')

  const pcm = Buffer.alloc(3200) // 0.1 秒 16k 16 位单声道
  let request
  const fetchImpl = async (url, init) => {
    request = { url: String(url), init }
    return okResponse({ text: '识别结果' })
  }
  const out = await transcribeOpenAiSpeech(pcm, { config: { apiBase: 'https://api.example.com/v1', apiKey: 'sk-1', model: 'whisper-1' }, fetch: fetchImpl })
  assert.equal(out.text, '识别结果')
  assert.equal(request.url, 'https://api.example.com/v1/audio/transcriptions')
  assert.equal(request.init.headers.authorization, 'Bearer sk-1')
  assert.equal(request.init.body.get('model'), 'whisper-1')
  assert.ok(request.init.body.get('file'))

  const template = JSON.stringify({
    path: '/custom/asr',
    headers: { Authorization: 'Bearer {{key}}' },
    body: { model: '{{model}}', audio: '{{audio}}', format: 'wav' },
    field: 'data.text',
  })
  validateAsrTemplate(template)
  assert.throws(() => validateAsrTemplate('{"body":{"audio":"{{audio}}","key":"{{key}}"}}'), /请求头/)
  assert.throws(() => validateAsrTemplate('{"body":{"model":"x"}}'), /\{\{audio\}\}/)

  request = null
  const custom = await transcribeCustomSpeech(pcm, { config: { apiBase: 'https://asr.example', apiKey: 'sk-c', model: 'm', template }, fetch: async (url, init) => {
    request = { url: String(url), init }
    return okResponse({ data: { text: '模板结果' } })
  } })
  assert.equal(custom.text, '模板结果')
  assert.equal(request.url, 'https://asr.example/custom/asr')
  assert.equal(request.init.headers.Authorization, 'Bearer sk-c')
  const body = JSON.parse(request.init.body)
  assert.equal(body.model, 'm')
  assert.equal(body.format, 'wav')
  assert.ok(body.audio.length > 100)
})
