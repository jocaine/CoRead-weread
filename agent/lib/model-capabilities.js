/**
 * 对话模型「多模态能力」探测（2026-12）。
 *
 * 只在界面要展示「能否沿用对话模型」时调用，不在正常对话/识别流程里跑。
 * 结果分三态：
 *   supported  探测成功；
 *   unsupported 上游明确拒绝（例如不收图片、没有这种语音接口）；
 *   unknown    没测成：未配置、欠费、Key 无效、限流、服务端出错、网络失败、请求格式不被接受。
 * 只有 supported / unsupported 会写进 data/config/model-capabilities.json；
 * 欠费与临时失败不落盘，充值或恢复后点「重新检测」立刻重测。
 *
 * 缓存按「接口地址 + 模型 + 对应接口类型/语音识别模型/模板 + Key 指纹」区分；
 * 不保存任何明文 Key（只用哈希前 24 位做区分）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { API_CONFIG_FILE, ENV_FILE, MODEL_CAPABILITIES_FILE, SPEECH_CONFIG_FILE } from './paths.js'
import { resolveApiConfig, resolveTtsConfig } from './api-config.js'
import {
  readSpeechConfig, resolveAsrConfig, resolveAsrProtocol, synthesizeSpeech, isDeepSeekHost,
  transcribeDeepSeekSpeech, transcribeOpenAiSpeech, transcribeCustomSpeech,
} from './local-speech.js'
import { chatCompletionsUrl } from '../../extension/translate-protocol.js'

/** 1×1 红点 PNG：用作图片输入探测的最小载荷。 */
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const PROBE_TIMEOUT_MS = 20_000
export const CAPABILITY_MODALITIES = ['vision', 'asr', 'tts']

const MODALITY_LABEL = { vision: '图片输入', asr: '语音识别', tts: '语音朗读' }

function sha(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

function brief(text, max = 160) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function readCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && data.entries && typeof data.entries === 'object' ? data : { version: 1, entries: {} }
  } catch { return { version: 1, entries: {} } }
}

function writeCache(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const pending = file + '.' + process.pid + '.new'
    fs.writeFileSync(pending, JSON.stringify(data, null, 2) + '\n')
    fs.renameSync(pending, file)
  } catch {}
}

function cacheKeyFor(modality, config) {
  const payload = {
    modality,
    apiBase: String(config.apiBase || '').replace(/\/+$/, ''),
    model: String(config.model || ''),
    protocol: String(config.protocol || ''),
    asrModel: String(config.asrModel || ''),
    template: config.template ? sha(config.template) : '',
    voice: String(config.voice || ''),
    key: sha(String(config.apiKey || '')).slice(0, 24),
  }
  return sha(JSON.stringify(payload))
}

/** 把上游失败分成「明确不支持」与「没测成」；欠费永远不算不支持。 */
export function classifyProbeFailure(modality, status, bodyText = '') {
  const code = Number(status) || 0
  const text = String(bodyText ?? '')
  const label = MODALITY_LABEL[modality] || '这项功能'
  const detail = brief(text)
  const isBalance = code === 402 || /Insufficient Balance|余额不足|账户余额|额度不足|欠费|insufficient[_ ]?(quota|balance)|payment required/i.test(text)
  if (isBalance) {
    return { state: 'unknown', code: 'BALANCE', message: '当前对话模型的账户余额不足（欠费），暂时无法检测。充值后点「重新检测」。' }
  }
  if (code === 401 || code === 403) {
    return { state: 'unknown', code: 'AUTH', message: '当前对话模型的 API Key 无效或没有权限，暂时无法检测。请先检查「对话」页的 Key。' }
  }
  if (code === 429) {
    return { state: 'unknown', code: 'RATE_LIMIT', message: '对话模型服务提示请求太频繁或额度受限（HTTP 429），暂时无法检测，请稍后重试。' }
  }
  if (code >= 500) {
    return { state: 'unknown', code: 'UPSTREAM', message: '对话模型服务暂时出错（HTTP ' + code + '），无法判断能力，请稍后重新检测。' }
  }
  const unsupportedHint = /image|vision|visual|multimodal|multi-modal|图片|图像|视觉|unsupported|not support|does not support|invalid content type|audio.*not|unsupported.*audio/i
  if ([400, 404, 405, 422].includes(code) && unsupportedHint.test(text)) {
    return { state: 'unsupported', code: 'UNSUPPORTED', message: '当前对话模型不支持' + label + '，无法沿用。请单独设置' + (modality === 'asr' ? '本机模型或其他 API' : '服务') + '。' }
  }
  if (modality !== 'vision' && (code === 404 || code === 405)) {
    return { state: 'unsupported', code: 'NO_ENDPOINT', message: '这个地址下没有' + label + '接口（HTTP ' + code + '），可能接口类型选错了。请换一种接口类型，或单独设置。' }
  }
  if (code === 404) {
    return { state: 'unknown', code: 'BAD_ENDPOINT', message: '接口或模型不存在（HTTP 404），请检查「对话」页的 API 地址和模型名。' }
  }
  if (code === 400 || code === 422) {
    return { state: 'unknown', code: 'REJECTED', message: '服务商没有接受这次检测请求（HTTP ' + code + '）' + (detail ? '：' + detail : '') + '。无法确认模型能力。' }
  }
  return { state: 'unknown', code: 'HTTP', message: '未能确认当前对话模型是否支持' + label + '（HTTP ' + code + '）' + (detail ? '：' + detail : '') + '。' }
}

function networkUnknown(modality) {
  return { state: 'unknown', code: 'NETWORK', message: '连不上对话模型服务或请求超时，暂时无法检测是否支持' + MODALITY_LABEL[modality] + '。请检查网络后重新检测。' }
}

function supported(modality) {
  return { state: 'supported', code: 'OK', message: '当前对话模型支持' + MODALITY_LABEL[modality] + '。' }
}

/**
 * DeepSeek 官方地址可以先查免费的余额接口（GET /user/balance，不消耗 token）。
 * 只在余额明确为 false 时返回「没测成」；接口读不到/网络失败返回 null，交给真正的探测去判断。
 */
async function probeBalanceUnavailable(chat, fetchImpl) {
  if (!isDeepSeekHost(chat.apiBase)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const resp = await fetchImpl(String(chat.apiBase).replace(/\/+$/, '') + '/user/balance', {
      method: 'GET', headers: { authorization: 'Bearer ' + chat.apiKey, accept: 'application/json' },
      signal: controller.signal,
    })
    if (!resp || !resp.ok) return null
    const data = await resp.json().catch(() => null)
    if (data && data.is_available === false) {
      return { state: 'unknown', code: 'BALANCE', message: '当前对话模型的账户余额不足（欠费），暂时无法检测。充值后点「重新检测」。' }
    }
    return null
  } catch { return null } finally { clearTimeout(timer) }
}

/** 0.6 秒 440Hz 小音调（16k 单声道 16 位 PCM）：用来确认语音识别接口是否收这段音频。 */
function probePcm() {
  const rate = 16000
  const count = Math.floor(rate * 0.6)
  const pcm = Buffer.alloc(count * 2)
  for (let i = 0; i < count; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 3000), i * 2)
  return pcm
}

async function probeVision({ apiBase, apiKey, model }, { fetchImpl = fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const resp = await fetchImpl(chatCompletionsUrl(apiBase), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'ping' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + TINY_PNG_BASE64 } },
          ],
        }],
        max_tokens: 8,
        stream: false,
      }),
      signal: controller.signal,
    })
    const raw = await resp.text().catch(() => '')
    if (resp.ok) return supported('vision')
    return classifyProbeFailure('vision', resp.status, raw)
  } catch {
    return networkUnknown('vision')
  } finally {
    clearTimeout(timer)
  }
}

async function probeAsr({ apiBase, apiKey, protocol, model, template }, { fetchImpl = fetch } = {}) {
  const config = { apiBase, apiKey, protocol, model, template }
  const options = { config, fetch: fetchImpl, fetchImpl, chunkSeconds: 110, timeoutMs: PROBE_TIMEOUT_MS, retryDelays: [], allowSilence: true }
  try {
    const pcm = probePcm()
    if (protocol === 'deepseek') await transcribeDeepSeekSpeech(pcm, options)
    else if (protocol === 'openai') await transcribeOpenAiSpeech(pcm, options)
    else await transcribeCustomSpeech(pcm, options)
    return supported('asr')
  } catch (error) {
    const status = Number(error?.status) || Number(/HTTP\s+(\d{3})/.exec(String(error?.message || ''))?.[1]) || 0
    if (!status) return networkUnknown('asr')
    return classifyProbeFailure('asr', status, String(error?.message || ''))
  }
}

async function probeTts({ apiBase, apiKey, model, voice }, { fetchImpl = fetch } = {}) {
  const config = { apiBase, apiKey, model, speech: { type: 'auto', ...(voice ? { voice } : {}) } }
  try {
    await synthesizeSpeech('好', { config, ...(voice ? { voice } : {}), fetch: fetchImpl, fetchImpl, timeoutMs: PROBE_TIMEOUT_MS, retryDelays: [] })
    return supported('tts')
  } catch (error) {
    const status = Number(error?.status) || Number(/(?:HTTP|返回)\s*(\d{3})/.exec(String(error?.message || ''))?.[1]) || 0
    if (!status) {
      // 服务商不是 DeepSeek、又没到 HTTP 这一步就失败（如模板/音色参数走不通）：沿用这条接口走不通。
      return { state: 'unsupported', code: 'UNAVAILABLE', message: '按当前配置无法沿用对话模型的语音朗读接口，无法沿用。请在「朗读」里单独设置，并选对服务类型。' }
    }
    return classifyProbeFailure('tts', status, String(error?.message || ''))
  }
}

/**
 * 检查当前对话模型对一个模态的能力。
 * @param {'vision'|'asr'|'tts'} modality
 * @param {{refresh?: boolean, fetchImpl?: Function, env?: object, configFile?: string, envFile?: string, speechFile?: string, cacheFile?: string}} options
 * @returns {Promise<{modality: string, state: 'supported'|'unsupported'|'unknown', code: string, message: string, checkedAt: number, cached: boolean}>}
 */
export async function checkCapability(modality, options = {}) {
  if (!CAPABILITY_MODALITIES.includes(modality)) throw Error('不支持检测这个能力。')
  const {
    refresh = false, fetchImpl = fetch, env = process.env,
    configFile = API_CONFIG_FILE, envFile = ENV_FILE,
    speechFile = SPEECH_CONFIG_FILE, cacheFile = MODEL_CAPABILITIES_FILE,
  } = options
  const chat = resolveApiConfig(env, configFile, envFile)
  if (!chat.apiBase || !chat.apiKey) {
    return { modality, state: 'unknown', code: 'NOT_CONFIGURED', message: '尚未配置对话模型的 API 地址和 Key，无法检测；请先在「对话」页填写。', checkedAt: 0, cached: false }
  }
  const speech = await readSpeechConfig(speechFile)
  const tts = resolveTtsConfig(env, configFile, envFile)
  const ctx = { apiBase: chat.apiBase, apiKey: chat.apiKey, model: chat.model }
  if (modality === 'vision') {
    // ctx 已就位
  } else if (modality === 'asr') {
    // 测试的是「使用对话模型」这条选项：沿用对话模型地址和 Key，接口类型按识别页当前的设置。
    const follow = { ...speech, provider: 'deepseek', customBase: '', customKey: '' }
    const resolved = resolveAsrConfig(follow, chat)
    if (!resolved.configured) {
      return { modality, state: 'unknown', code: 'INCOMPLETE', message: resolved.missing + '，暂时无法检测.', checkedAt: 0, cached: false }
    }
    ctx.protocol = resolved.config.protocol
    ctx.asrModel = resolved.config.model
    ctx.template = resolved.config.protocol === 'custom' ? resolved.config.template : ''
  } else {
    ctx.protocol = 'tts'
    ctx.voice = tts.followVoice || ''
  }
  const key = cacheKeyFor(modality, ctx)
  const cache = readCache(cacheFile)
  const hit = cache.entries[key]
  if (!refresh && hit && (hit.state === 'supported' || hit.state === 'unsupported')) {
    return { modality, ...hit, cached: true }
  }
  const balance = await probeBalanceUnavailable(chat, fetchImpl)
  if (balance) {
    if (cache.entries[key]) { delete cache.entries[key]; writeCache(cacheFile, { version: 1, entries: cache.entries }) }
    return { modality, ...balance, checkedAt: Date.now(), cached: false }
  }
  let result
  if (modality === 'vision') result = await probeVision(ctx, { fetchImpl })
  else if (modality === 'asr') result = await probeAsr({ ...ctx, model: ctx.asrModel, protocol: ctx.protocol, template: ctx.template }, { fetchImpl })
  else result = await probeTts({ ...ctx, voice: ctx.voice }, { fetchImpl })
  const checkedAt = Date.now()
  const out = { modality, ...result, checkedAt, cached: false }
  if (result.state === 'supported' || result.state === 'unsupported') {
    cache.entries[key] = { state: result.state, code: result.code, message: result.message, checkedAt }
    writeCache(cacheFile, { version: 1, entries: cache.entries })
  } else if (cache.entries[key]) {
    // 这次没测成（如欠费）：清掉旧的确定结论，别让过期的「支持/不支持」继续顶着。
    delete cache.entries[key]
    writeCache(cacheFile, { version: 1, entries: cache.entries })
  }
  return out
}
