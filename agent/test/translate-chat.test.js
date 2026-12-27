/**
 * 翻译/识图的本机服务侧调用（agent/lib/translate-chat.js）单测。
 * 不碰真实配置、不发真实网络请求：配置写到临时文件，fetch 用注入的假实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PRECISE_TRANSLATE_CHAT_TIMEOUT_MS, TRANSLATE_CHAT_MAX_TIMEOUT_MS, TRANSLATE_CHAT_TIMEOUT_MS,
  buildTranslateContent, TRANSLATE_SYSTEM_PROMPT, TRANSLATE_SYSTEM_PROMPT_OCR,
} from '../../extension/translate-protocol.js'

import {
  classifyNodeFetchError,
  runTranslateChat,
  translateStatus,
  validateTranslateChatInput,
} from '../lib/translate-chat.js'

function tempConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-translate-chat-'))
  const file = path.join(dir, 'api-config.json')
  if (obj) fs.writeFileSync(file, JSON.stringify(obj))
  return { file, envFile: path.join(dir, 'no-env'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

const VISION_CONFIG = {
  apiBase: 'https://chat.example/v1', apiKey: 'chat-key', model: 'chat-model',
  visionBase: 'https://vision.example/v1', visionKey: 'vision-key', visionModel: 'vision-model',
}

test('已发行扩展的翻译请求按原额度选规则，重试不换档，图像和自定义任务原样通过', async t => {
  const cfg = tempConfig(VISION_CONFIG)
  t.after(cfg.cleanup)
  const content = buildTranslateContent({ text: 'Not yet.', bookTitle: 'Letters' })
  async function sent(extra) {
    let payload
    const result = await runTranslateChat({ content, system: TRANSLATE_SYSTEM_PROMPT, ...extra }, {
      env: {}, configFile: cfg.file, envFile: cfg.envFile,
      fetchImpl: async (_, init) => {
        payload = JSON.parse(init.body)
        return new Response('{}')
      },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(payload.messages.at(-1).content, extra.content ?? content)
    return payload.messages[0].content
  }
  const fast = await sent({ maxTokens: 8192, noThinking: true })
  const precise = await sent({ maxTokens: 16384, noThinking: false })
  assert.notEqual(fast, TRANSLATE_SYSTEM_PROMPT)
  assert.notEqual(precise, fast)
  assert.match(precise, /审校/)
  assert.equal(await sent({ maxTokens: 8192, noThinking: false, jsonMode: false }), fast)
  const retry = '\n上一次没有按格式返回。这次只输出那一个 JSON 对象，不要任何解释、前缀或代码块。'
  for (const [maxTokens, prompt] of [[8192, fast], [16384, precise]]) {
    assert.match(prompt, /"translation"/)
    assert.doesNotMatch(prompt, /截图/)
    assert.equal(await sent({ maxTokens, system: TRANSLATE_SYSTEM_PROMPT + retry }), prompt + retry)
    const scan = await sent({ maxTokens, system: TRANSLATE_SYSTEM_PROMPT_OCR })
    assert.match(scan, /截图/)
    assert.equal(await sent({ maxTokens, system: TRANSLATE_SYSTEM_PROMPT_OCR + retry }), scan + retry)
  }
  const custom = TRANSLATE_SYSTEM_PROMPT + '\n其他要求'
  assert.equal(await sent({ system: custom }), custom)
  assert.equal(await sent({ maxTokens: 4096 }), TRANSLATE_SYSTEM_PROMPT)
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  assert.equal(await sent({ content: [...content, image] }), TRANSLATE_SYSTEM_PROMPT)
})

test('validateTranslateChatInput 只收已知形状的 content，并裁剪 maxTokens', () => {
  assert.equal(validateTranslateChatInput(null).ok, false)
  assert.equal(validateTranslateChatInput({ content: '   ' }).ok, false)
  assert.equal(validateTranslateChatInput({ content: [{ type: 'video', url: 'x' }] }).ok, false)
  assert.equal(validateTranslateChatInput({ content: 'hi', maxTokens: 'abc' }).ok, false)
  const ok = validateTranslateChatInput({
    content: [{ type: 'text', text: '翻一下' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
    system: '规则', maxTokens: 999999, jsonMode: false, noThinking: false,
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.maxTokens, 32768)
  assert.equal(ok.value.jsonMode, false)
  assert.equal(ok.value.noThinking, false)
  assert.equal(ok.value.content.length, 2)
  // 旧版扩展不传 timeoutMs → 默认 60 秒；新版精译传 180 秒；超过上限按上限算
  assert.equal(ok.value.timeoutMs, TRANSLATE_CHAT_TIMEOUT_MS)
  assert.equal(validateTranslateChatInput({ content: 'x' }).value.timeoutMs, TRANSLATE_CHAT_TIMEOUT_MS)
  assert.equal(
    validateTranslateChatInput({ content: 'x', noThinking: false, maxTokens: 16384, timeoutMs: PRECISE_TRANSLATE_CHAT_TIMEOUT_MS }).value.timeoutMs,
    PRECISE_TRANSLATE_CHAT_TIMEOUT_MS,
  )
  assert.equal(validateTranslateChatInput({ content: 'x', timeoutMs: 99999999 }).value.timeoutMs, TRANSLATE_CHAT_MAX_TIMEOUT_MS)
  assert.equal(validateTranslateChatInput({ content: 'x', timeoutMs: 'abc' }).ok, false)
  // 不在白名单里的字段一律丢弃，不能借请求体夹带 model / apiKey 等参数
  const extra = validateTranslateChatInput({ content: 'hi', model: 'evil', apiKey: 'stolen', apiBase: 'https://evil.example' })
  assert.equal(extra.ok, true)
  assert.deepEqual(Object.keys(extra.value).sort(), ['content', 'jsonMode', 'maxTokens', 'noThinking', 'system', 'timeoutMs'])
  // 识图流程的纯文字重试用显式标记保留识图模型；普通文字请求不带它
  assert.equal(validateTranslateChatInput({ content: 'hi', vision: true }).value.vision, true)
  assert.equal(validateTranslateChatInput({ content: 'hi', vision: 'yes' }).value.vision, undefined)
})

test('带图片的请求用「识图」的覆盖配置请求上游，并带上 Bearer Key 与降级开关', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  let seen = null
  try {
    const fetchImpl = async (url, init) => {
      seen = { url, init, body: JSON.parse(init.body) }
      return new Response('{"choices":[]}', { status: 200 })
    }
    const out = await runTranslateChat({ content: [{ type: 'text', text: 'hello' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }], system: '规则', maxTokens: 32, jsonMode: false, noThinking: false }, {
      fetchImpl, env: {}, configFile: cfg.file, envFile: cfg.envFile,
    })
    assert.deepEqual(out, { ok: true, status: 200, body: '{"choices":[]}' })
    assert.equal(seen.url, 'https://vision.example/v1/chat/completions')
    assert.equal(seen.init.headers.Authorization, 'Bearer vision-key')
    assert.equal(seen.body.model, 'vision-model')
    assert.equal(seen.body.messages[1].role, 'user')
    assert.equal(seen.body.messages[0].content, '规则')
    assert.equal(seen.body.messages[1].content[0].text, 'hello')
    assert.equal(seen.body.jsonMode, undefined)
    assert.equal(seen.body.response_format, undefined, 'jsonMode:false 不应带 response_format')
    assert.equal(seen.body.thinking, undefined, 'noThinking:false 不应带 thinking 字段')
    assert.equal(seen.body.max_tokens, 32)
  } finally { cfg.cleanup() }
})

test('纯文字翻译直接用对话模型，即使识图单独设置了另一家也不走它', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  let seen = null
  try {
    const out = await runTranslateChat({ content: [{ type: 'text', text: 'hello' }] }, {
      env: {}, configFile: cfg.file, envFile: cfg.envFile,
      fetchImpl: async (url, init) => {
        seen = { url, auth: init.headers.Authorization, body: JSON.parse(init.body) }
        return new Response('{"choices":[]}', { status: 200 })
      },
    })
    assert.equal(out.ok, true)
    assert.equal(seen.url, 'https://chat.example/v1/chat/completions')
    assert.equal(seen.auth, 'Bearer chat-key')
    assert.equal(seen.body.model, 'chat-model')
  } finally { cfg.cleanup() }
})

test('截图 / 识图流程的纯文字重试（vision:true）仍用识图模型', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  let seen = null
  try {
    const out = await runTranslateChat({ content: [{ type: 'text', text: '你上一次的输出不是合法 JSON' }], vision: true }, {
      env: {}, configFile: cfg.file, envFile: cfg.envFile,
      fetchImpl: async (url, init) => {
        seen = { url, auth: init.headers.Authorization, body: JSON.parse(init.body) }
        return new Response('{"choices":[]}', { status: 200 })
      },
    })
    assert.equal(out.ok, true)
    assert.equal(seen.url, 'https://vision.example/v1/chat/completions')
    assert.equal(seen.auth, 'Bearer vision-key')
    assert.equal(seen.body.model, 'vision-model')
  } finally { cfg.cleanup() }
})

test('runTranslateChat 纯文字默认开 JSON 模式并关思考', async () => {
  const cfg = tempConfig({ apiBase: 'https://chat.example/v1', apiKey: 'chat-key', model: 'chat-model' })
  let seen = null
  try {
    const fetchImpl = async (url, init) => {
      seen = { url, body: JSON.parse(init.body), auth: init.headers.Authorization }
      return new Response('{"choices":[]}', { status: 429 })
    }
    const out = await runTranslateChat({ content: 'translate me' }, { fetchImpl, env: {}, configFile: cfg.file, envFile: cfg.envFile })
    // 上游的非 2xx 原样交回扩展，由扩展侧的 classifyHttpError 讲成人话
    assert.deepEqual(out, { ok: true, status: 429, body: '{"choices":[]}' })
    assert.equal(seen.url, 'https://chat.example/v1/chat/completions')
    assert.equal(seen.auth, 'Bearer chat-key')
    assert.equal(seen.body.model, 'chat-model')
    assert.deepEqual(seen.body.response_format, { type: 'json_object' })
    assert.deepEqual(seen.body.thinking, { type: 'disabled' })
  } finally { cfg.cleanup() }
})

test('runTranslateChat 没配地址或 Key 时返回 NOT_CONFIGURED，不发请求，并指向对应页签', async () => {
  const cfg = tempConfig({})
  let called = false
  try {
    const out = await runTranslateChat({ content: 'x' }, { fetchImpl: async () => { called = true }, env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'NOT_CONFIGURED')
    assert.match(out.error.message, /尚未配置对话模型/)
    const withImage = await runTranslateChat({ content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }, {
      fetchImpl: async () => { called = true }, env: {}, configFile: cfg.file, envFile: cfg.envFile,
    })
    assert.equal(withImage.ok, false)
    assert.equal(withImage.error.code, 'NOT_CONFIGURED')
    assert.match(withImage.error.message, /尚未配置识图模型/)
    assert.equal(called, false)
  } finally { cfg.cleanup() }
})

test('runTranslateChat 的失败结果不回显 API Key', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  try {
    const err = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND chat.example'), { code: 'ENOTFOUND' }) })
    const out = await runTranslateChat({ content: 'x' }, { fetchImpl: async () => { throw err }, env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'NETWORK')
    assert.ok(!JSON.stringify(out).includes('chat-key') && !JSON.stringify(out).includes('vision-key'))
  } finally { cfg.cleanup() }
})

test('classifyNodeFetchError 区分超时、具体网络原因与未知', () => {
  const abort = new Error('aborted')
  abort.name = 'AbortError'
  assert.equal(classifyNodeFetchError(abort).code, 'TIMEOUT')

  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }) })
  const target = 'http://127.0.0.1:9/chat/completions'
  const net = classifyNodeFetchError(refused, target)
  assert.equal(net.code, 'NETWORK')
  assert.ok(net.message.includes(target))
  assert.match(net.message, /ECONNREFUSED/)
  assert.match(net.message, /API 地址/)
  assert.ok(!/授权/.test(net.message), '不应再提域名授权')
  assert.ok(!/浏览器/.test(net.message), '请求由本机服务发出，不应再让用户查浏览器代理')
  assert.ok(net.detail.includes('target=' + target))

  assert.equal(classifyNodeFetchError(new Error('怪错')).code, 'UNKNOWN')
})

test('runTranslateChat 即使底层请求永久挂起也会按 timeoutMs 超时返回', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  try {
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) })
    })
    const out = await runTranslateChat({ content: 'x' }, { fetchImpl, env: {}, configFile: cfg.file, envFile: cfg.envFile, timeoutMs: 20 })
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'TIMEOUT')
  } finally { cfg.cleanup() }
})

test('runTranslateChat 按扩展请求里的 timeoutMs 计时，而不是一律用默认时限', async () => {
  const cfg = tempConfig(VISION_CONFIG)
  try {
    const fetchImpl = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e) })
    })
    const t0 = Date.now()
    const out = await runTranslateChat(
      { content: 'x', noThinking: false, maxTokens: 16384, timeoutMs: 40 },
      { fetchImpl, env: {}, configFile: cfg.file, envFile: cfg.envFile },
    )
    assert.equal(out.ok, false)
    assert.equal(out.error.code, 'TIMEOUT')
    assert.ok(Date.now() - t0 < 1000, '应按请求里的 40ms 超时，而不是默认 60 秒')
  } finally { cfg.cleanup() }
})

test('translateStatus 报告对话模型（纯文字用）与识图模型，不泄露地址和 Key', () => {
  const cfg = tempConfig(VISION_CONFIG)
  try {
    const st = translateStatus({}, cfg.file, cfg.envFile)
    assert.equal(st.configured, true)
    assert.equal(st.model, 'chat-model')
    assert.equal(st.baseModel, 'chat-model')
    assert.equal(st.visionConfigured, true)
    assert.equal(st.visionModel, 'vision-model')
    assert.equal(st.syncError, '')
    const text = JSON.stringify(st)
    assert.ok(!text.includes('chat-key') && !text.includes('vision-key') && !text.includes('example'))
  } finally { cfg.cleanup() }
  const none = tempConfig(null)
  try {
    const st = translateStatus({}, none.file, none.envFile)
    assert.equal(st.configured, false)
    assert.match(st.syncError, /尚未配置/)
  } finally { none.cleanup() }
})

test('只配了识图、没有对话模型时：纯文字不可用，带图仍可用', async () => {
  const cfg = tempConfig({ visionBase: 'https://vision.example/v1', visionKey: 'vision-key', visionModel: 'vision-model' })
  try {
    const st = translateStatus({}, cfg.file, cfg.envFile)
    assert.equal(st.configured, false)
    assert.equal(st.visionConfigured, true)
    assert.ok(!JSON.stringify(st).includes('vision-key'))
    const text = await runTranslateChat({ content: 'x' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile, fetchImpl: async () => { throw Error('should not call') } })
    assert.equal(text.ok, false)
    assert.equal(text.error.code, 'NOT_CONFIGURED')
    const img = await runTranslateChat({ content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }, {
      env: {}, configFile: cfg.file, envFile: cfg.envFile,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    assert.equal(img.ok, true)
  } finally { cfg.cleanup() }
})
