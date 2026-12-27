import { speechType, providerRequest, providerAudio } from './tts-provider.js'
import fs from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { setTimeout as waitForRetry } from 'node:timers/promises'
import { API_CONFIG_FILE, ENV_FILE, SPEECH_CONFIG_FILE, SPEECH_MODEL_DIR, SPEECH_RUNTIME_PACKAGE } from './paths.js'
import { isConfigured, resolveApiConfig, resolveTtsConfig } from './api-config.js'

const modelOrigin = 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/'
const assets = [
  ['model.int8.onnx', 239233841, 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51', modelOrigin + 'model.int8.onnx'],
  ['tokens.txt', 315894, 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc', modelOrigin + 'tokens.txt'],
  ['silero_vad.onnx', 1807522, 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
    'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx'],
]
const total = assets.reduce((sum, asset) => sum + asset[1], 0)
/** 语音模型文件名与大小（界面显示体积、测试准备模型目录用）。 */
export const SPEECH_MODEL_FILES = assets.map(([name, size]) => ({ name, size }))
const SAMPLE_RATE = 16000
const MAX_SPEECH_SECONDS = 1800
// DeepSeek 语音识别一次最多 120 秒、8 MiB；留一点余量，按 110 秒分段。
const DEEPSEEK_ASR_CHUNK_SECONDS = 110
const DEEPSEEK_ASR_TIMEOUT_MS = 10 * 60 * 1000
const DEEPSEEK_ASR_RETRY_DELAYS = [1000, 2000]
const DEEPSEEK_ASR_RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504])
const DEEPSEEK_TTS_TIMEOUT_MS = 10 * 60 * 1000
// 流式朗读可能是一整段 8,000 计费字符的长文本，最坏接近接口的 30 分钟音频上限。
const DEEPSEEK_TTS_STREAM_TIMEOUT_MS = 35 * 60 * 1000
const DEEPSEEK_TTS_RETRY_DELAYS = [1000, 2000]
const DEEPSEEK_TTS_RETRY_STATUS = new Set([429, 500, 502, 503, 504])
const DEEPSEEK_TTS_VOICES = new Set(['stella', 'tide'])
export const MAX_SPEECH_BYTES = SAMPLE_RATE * 2 * MAX_SPEECH_SECONDS
export const MAX_VIDEO_CHUNK_BYTES = SAMPLE_RATE * 2 * DEEPSEEK_ASR_CHUNK_SECONDS
let download
let progress = 0
let downloadError = ''
let recognizing = false
const verifiedAssets = new Map()

async function bytes(file) {
  const info = await stat(file).catch(() => null)
  return info?.isFile() ? info.size : -1
}

async function locateModel(directory, managedDirectory = SPEECH_MODEL_DIR) {
  for (const root of [directory, path.join(directory, 'models')]) {
    for (const modelFolder of [root, path.join(root, 'sensevoice-onnx')]) {
      const model = path.join(modelFolder, assets[0][0])
      const tokens = path.join(modelFolder, assets[1][0])
      if (await bytes(model) !== assets[0][1] || await bytes(tokens) !== assets[1][1]) continue
      for (const folder of [modelFolder, root, path.join(root, 'silero'), managedDirectory]) {
        const vad = path.join(folder, assets[2][0])
        if (await bytes(vad) === assets[2][1]) return { model, tokens, vad }
      }
    }
  }
  return null
}

const SPEECH_PROTOCOLS = new Set(['auto', 'deepseek', 'openai', 'custom'])

export async function readSpeechConfig(file = SPEECH_CONFIG_FILE) {
  const config = await readFile(file, 'utf8').then(JSON.parse).catch(() => null)
  return {
    // provider: deepseek = 使用对话模型（沿用它的地址与 Key）；local = 本机模型；custom = 其他 API。
    provider: config?.provider === 'local' ? 'local' : config?.provider === 'custom' ? 'custom' : 'deepseek',
    protocol: SPEECH_PROTOCOLS.has(config?.protocol) ? config.protocol : 'auto',
    model: typeof config?.model === 'string' ? config.model : '',
    template: typeof config?.template === 'string' ? config.template : '',
    customBase: typeof config?.customBase === 'string' ? config.customBase : '',
    customKey: typeof config?.customKey === 'string' ? config.customKey : '',
    // 旧版本允许手填目录；现在界面不再让用户填，只保留自动检测旧目录的能力。
    directory: typeof config?.directory === 'string' ? config.directory : '',
    ttsVoice: config?.ttsVoice === 'tide' ? 'tide' : 'stella',
  }
}

async function writeSpeechConfig(patch, file = SPEECH_CONFIG_FILE) {
  const current = await readSpeechConfig(file)
  const next = { ...current, ...patch }
  const value = {
    provider: next.provider === 'local' ? 'local' : next.provider === 'custom' ? 'custom' : 'deepseek',
    protocol: SPEECH_PROTOCOLS.has(next.protocol) ? next.protocol : 'auto',
    model: String(next.model ?? '').trim(),
    template: String(next.template ?? ''),
    customBase: String(next.customBase ?? '').trim().replace(/\/+$/, ''),
    customKey: String(next.customKey ?? '').trim(),
    ttsVoice: next.ttsVoice === 'tide' ? 'tide' : 'stella',
  }
  if (next.directory) value.directory = next.directory
  await mkdir(path.dirname(file), { recursive: true })
  const pending = file + '.' + randomUUID() + '.new'
  try {
    await writeFile(pending, JSON.stringify(value))
    await rename(pending, file)
  } finally {
    await rm(pending, { force: true }).catch(() => {})
  }
}

/** 语音识别用哪种方式：默认沿用对话模型的服务（deepseek），也可用本机模型或另配 API。 */
export async function setSpeechProvider(provider, file = SPEECH_CONFIG_FILE) {
  if (provider === 'follow') provider = 'deepseek'
  if (!['deepseek', 'local', 'custom'].includes(provider)) throw Error('不支持的语音识别方式。')
  await writeSpeechConfig({ provider }, file)
}

export async function setTtsVoice(voice, file = SPEECH_CONFIG_FILE) {
  if (!DEEPSEEK_TTS_VOICES.has(voice)) throw Error('不支持这个语音音色。')
  await writeSpeechConfig({ ttsVoice: voice }, file)
}

/** 地址是不是 DeepSeek 官方服务（只有官方服务才确定提供 /v1/tools/asr 这套语音接口）。 */
export function isDeepSeekHost(apiBase) {
  try { return /(^|\.)deepseek\.com$/i.test(new URL(apiBase).hostname) } catch { return false }
}

/** 选定的接口类型 → 实际要调的接口。auto 只对认得出的 DeepSeek 官方地址走它自己的接口，其余按 OpenAI 兼容试。 */
export function resolveAsrProtocol(protocol, apiBase) {
  if (SPEECH_PROTOCOLS.has(protocol) && protocol !== 'auto') return protocol
  return isDeepSeekHost(apiBase) ? 'deepseek' : 'openai'
}

/** 「其他 API」的地址与 Key；使用对话模型（deepseek）时沿用对话模型的地址与 Key。 */
export function asrEndpointConfig(speech, chat) {
  const follow = speech.provider !== 'custom'
  const apiBase = follow ? (chat?.apiBase || '') : (speech.customBase || '')
  const apiKey = follow ? (chat?.apiKey || '') : (speech.customKey || '')
  return {
    follow,
    apiBase: String(apiBase || '').trim().replace(/\/+$/, ''),
    apiKey: String(apiKey || '').trim(),
    protocol: resolveAsrProtocol(speech.protocol, apiBase),
    model: String(speech.model || '').trim(),
    template: String(speech.template || ''),
  }
}

/**
 * 当前生效的语音识别配置（不含本机模型）。缺什么由 missing 说明，界面与保存校验共用这一处。
 * @returns {{config: object|null, configured: boolean, missing: string}}
 */
export function resolveAsrConfig(speech, chat) {
  if (speech.provider === 'local') return { config: null, configured: false, missing: '' }
  const config = asrEndpointConfig(speech, chat)
  let missing = ''
  if (speech.provider === 'custom' && !config.apiBase) missing = '请填写其他 API 的地址'
  else if (speech.provider === 'custom' && !config.apiKey) missing = '请填写其他 API 的 Key'
  else if (!config.apiBase || !config.apiKey) missing = '请先填写对话模型的 API 地址和 API Key'
  else if (config.protocol === 'openai' && !config.model) missing = '请填写语音识别模型（OpenAI 兼容接口需要，如 whisper-1）'
  else if (config.protocol === 'custom') {
    try { validateAsrTemplate(config.template) } catch (error) { missing = error.message }
  }
  return { config, configured: !missing, missing }
}

/** 自定义语音识别请求模板：JSON 文本里的 body 用 {{audio}} 引用音频（base64 WAV）。 */
export function validateAsrTemplate(source) {
  let t
  try { t = JSON.parse(source) } catch { throw Error('请检查语音识别请求模板的 JSON 格式。') }
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw Error('语音识别请求模板应为 JSON 对象。')
  if (t.path != null && typeof t.path !== 'string') throw Error('模板的 path 应为文本。')
  if (!t.body || typeof t.body !== 'object' || Array.isArray(t.body)) throw Error('模板的 body 应为 JSON 对象。')
  if (!JSON.stringify(t.body).includes('{{audio}}')) throw Error('模板的 body 中需要 {{audio}}（音频内容）。')
  if (JSON.stringify(t.body).includes('{{key}}')) throw Error('密钥只能放在请求头里，用 {{key}} 引用。')
  if (t.headers != null && (typeof t.headers !== 'object' || Array.isArray(t.headers))) throw Error('模板的 headers 应为键值对。')
  for (const [name, value] of Object.entries(t.headers || {})) {
    if (typeof value !== 'string' || /^(host|content-length|transfer-encoding|connection|cookie|proxy-authorization)$/i.test(name)
      || /key|token|authorization|secret/i.test(name) && !value.includes('{{key}}')) {
      throw Error('密钥请填在 Key 栏，请求头用 {{key}} 引用。')
    }
  }
  if (t.field != null && typeof t.field !== 'string') throw Error('模板的 field 应为文本。')
  return t
}

/** 保存语音识别设置（三选一 + 接口类型 + 其他 API 的地址/Key/模型/模板）。 */
export async function updateSpeechSettings(data, options = {}) {
  const {
    configFile = SPEECH_CONFIG_FILE, configApiFile = API_CONFIG_FILE,
    env = process.env, envFile = ENV_FILE,
  } = options
  const current = await readSpeechConfig(configFile)
  const requestedProvider = data?.provider === 'follow' ? 'deepseek' : data?.provider
  const provider = ['deepseek', 'local', 'custom'].includes(requestedProvider) ? requestedProvider : current.provider
  const protocol = SPEECH_PROTOCOLS.has(data?.protocol) ? data.protocol : current.protocol
  const model = typeof data?.model === 'string' ? data.model.trim() : current.model
  const template = typeof data?.template === 'string' ? data.template : current.template
  const customBase = (typeof data?.customBase === 'string' ? data.customBase : current.customBase).trim().replace(/\/+$/, '')
  let customKey = current.customKey
  if (typeof data?.customKey === 'string' && data.customKey.trim()) customKey = data.customKey.trim()
  if (data?.clearCustomKey === true) customKey = ''
  if (provider === 'custom' && customBase) {
    let url = null
    try { url = new URL(customBase) } catch { return { ok: false, error: '其他 API 的地址不是合法的 URL' } }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: '其他 API 的地址只支持 http / https' }
  }
  if (provider !== 'local' && protocol === 'custom' && template) {
    try { validateAsrTemplate(template) } catch (error) {
      // 只有真的要用自定义模板时才拦住保存；换回别的接口类型时可以保留草稿。
      return { ok: false, error: error.message }
    }
  }
  const draft = { ...current, provider, protocol, model, template, customBase, customKey }
  if (provider !== 'local') {
    const resolved = resolveAsrConfig(draft, resolveApiConfig(env, configApiFile, envFile))
    if (!resolved.configured) return { ok: false, error: resolved.missing || '语音识别方式还没配置完整' }
  }
  await writeSpeechConfig({ provider, protocol, model, template, customBase, customKey }, configFile)
  return { ok: true, value: await speechStatus({ configFile }) }
}

export function maskSpeechKey(key) {
  const s = String(key || '').trim()
  if (!s) return ''
  return s.length <= 8 ? '••••' : '••••' + s.slice(-4)
}

async function findModel(options = {}) {
  const {
    configFile = SPEECH_CONFIG_FILE,
    modelDirectory = SPEECH_MODEL_DIR,
    homeModelDirectory = path.join(os.homedir(), '.dsh', 'speech-to-text', 'sensevoice'),
  } = options
  const config = await readSpeechConfig(configFile)
  const candidates = [config.directory, modelDirectory, homeModelDirectory]
  for (const directory of candidates) {
    if (!directory) continue
    const found = await locateModel(directory, modelDirectory)
    if (found) return found
  }
  return null
}

function isInsideDirectory(directory, file) {
  const relative = path.relative(path.resolve(directory), path.resolve(file))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** 模型文件位于 CoRead 自己的下载目录才算「我们下载的」；已有目录里的模型不归我们删。 */
export function isDownloadedSpeechModel(model, modelDirectory = SPEECH_MODEL_DIR) {
  return !!model && isInsideDirectory(modelDirectory, model.model) && isInsideDirectory(modelDirectory, model.tokens)
}

export async function speechStatus(options = {}) {
  let runtime = true
  try { createRequire(SPEECH_RUNTIME_PACKAGE).resolve('sherpa-onnx-node') } catch { runtime = false }
  const { configFile = SPEECH_CONFIG_FILE } = options
  const speech = await readSpeechConfig(configFile)
  const { provider, ttsVoice } = speech
  const model = await findModel(options)
  const localReady = runtime && !!model
  const modelPresent = !!model
  const modelSource = !model ? 'none'
    : isDownloadedSpeechModel(model, options.modelDirectory) ? 'downloaded' : 'existing'
  const api = resolveApiConfig()
  const tts = resolveTtsConfig()
  const apiConfigured = isConfigured(api)
  const asr = resolveAsrConfig(speech, api)
  return {
    provider,
    videoChunkSeconds: DEEPSEEK_ASR_CHUNK_SECONDS,
    ready: provider === 'local' ? localReady : asr.configured,
    runtime,
    localReady,
    modelPresent,
    modelSource,
    apiConfigured,
    apiBase: api.apiBase,
    speechProtocol: speech.protocol,
    speechModel: speech.model,
    speechTemplate: speech.template,
    asrProtocol: asr.config?.protocol || (provider === 'local' ? '' : resolveAsrProtocol(speech.protocol, speech.provider === 'custom' ? speech.customBase : api.apiBase)),
    asrConfigured: asr.configured,
    asrMissing: asr.missing,
    custom: {
      apiBase: speech.customBase,
      hasApiKey: !!speech.customKey,
      apiKeyMasked: maskSpeechKey(speech.customKey),
    },
    ttsApiBase: tts.effective.apiBase,
    ttsConfigured: tts.configured,
    ttsVoice,
    downloading: !!download,
    progress, total, error: downloadError,
  }
}

/** 卸载 CoRead 自己下载的本地语音模型；已有模型（旧目录、共享目录）一律保留。 */
export async function removeLocalSpeechModel(options = {}) {
  if (download) throw Error('本地语音模型正在下载，请等下载完成后再卸载。')
  if (recognizing) throw Error('CoRead 正在识别语音，请识别结束后再卸载。')
  const { configFile = SPEECH_CONFIG_FILE, modelDirectory = SPEECH_MODEL_DIR } = options
  const model = await findModel(options)
  if (!model) throw Error('没有可卸载的 CoRead 本地模型。')
  if (!isDownloadedSpeechModel(model, modelDirectory)) {
    throw Error('这个本地模型不是 CoRead 下载的，不能在这里卸载。')
  }
  if (download) throw Error('本地语音模型正在下载，请等下载完成后再卸载。')
  for (const [name] of assets) {
    await rm(path.join(modelDirectory, name), { force: true })
    await rm(path.join(modelDirectory, name + '.part'), { force: true })
    verifiedAssets.delete(path.join(modelDirectory, name))
  }
  let switchedToCloud = false
  if ((await readSpeechConfig(configFile)).provider === 'local' && !await findModel(options)) {
    await setSpeechProvider('deepseek', configFile)
    switchedToCloud = true
  }
  return { ...await speechStatus(options), switchedToCloud }
}

async function matches(file, size, sha256) {
  if (await bytes(file) !== size) return false
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex') === sha256
}

async function verifyModel(model) {
  const files = [model.model, model.tokens, model.vad]
  for (const [index, file] of files.entries()) {
    const [name, size, hash] = assets[index]
    const info = await stat(file)
    const revision = info.mtimeMs + ':' + info.ctimeMs + ':' + info.size
    if (verifiedAssets.get(file) === revision) continue
    if (!await matches(file, size, hash)) throw Error('语音模型文件校验失败：' + name)
    verifiedAssets.set(file, revision)
  }
}

async function fetchModel(url, offset) {
  let failure
  for (const origin of ['https://hf-mirror.com', 'https://huggingface.co']) {
    const address = new URL(url)
    const source = new URL(address.pathname, origin)
    try {
      const response = await fetch(source, {
        headers: offset ? { Range: 'bytes=' + offset + '-' } : {},
        signal: AbortSignal.timeout(20 * 60 * 1000),
      })
      if (response.ok && response.body) return response
      await response.body?.cancel()
      failure = Error('模型下载失败（HTTP ' + response.status + '），可以重试。')
    } catch (error) { failure = error }
  }
  throw failure
}

async function downloadModels() {
  await mkdir(SPEECH_MODEL_DIR, { recursive: true })
  progress = 0
  for (const [name, size, sha256, url] of assets) {
    const file = path.join(SPEECH_MODEL_DIR, name)
    const partial = file + '.part'
    if (await matches(file, size, sha256)) { progress += size; continue }
    let offset = Math.max(0, await bytes(partial))
    if (offset >= size) {
      if (await matches(partial, size, sha256)) { await rename(partial, file); progress += size; continue }
      await rm(partial, { force: true })
      offset = 0
    }
    const response = await fetchModel(url, offset)
    const resumed = response.status === 206 && response.headers.get('content-range')?.startsWith('bytes ' + offset + '-')
    if (response.status === 206 && !resumed) {
      await response.body.cancel()
      throw Error('下载来源返回了错误的续传位置，请重试。')
    }
    let received = resumed ? offset : 0
    progress += received
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        received += chunk.length
        if (received > size) throw Error('下载文件超过预期大小。')
        progress += chunk.length
        yield chunk
      }
    }, fs.createWriteStream(partial, { flags: resumed ? 'a' : 'w' }))
    if (!await matches(partial, size, sha256)) {
      if (received >= size) await rm(partial, { force: true })
      throw Error('模型文件不完整或校验失败，可以重试。')
    }
    await rename(partial, file)
  }
}

export function startSpeechDownload() {
  if (download) return
  downloadError = ''
  download = downloadModels().catch(error => {
    downloadError = error.message === 'fetch failed' ? '下载模型时网络连接失败，可以重试。' : error.message
  }).finally(() => { download = null })
}

function pcmBytes(buffer) {
  if (!buffer || !buffer.length || buffer.length % 2 || buffer.length > MAX_SPEECH_BYTES) {
    throw Error('音频为空或超过 30 分钟。')
  }
  return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
}

export async function transcribeLocalSpeech(input, signal) {
  signal?.throwIfAborted()
  const buffer = pcmBytes(input)
  if (recognizing) throw Error('CoRead 正在识别另一段音频，请稍后再试。')
  recognizing = true
  let worker
  let stop
  try {
    const model = await findModel()
    signal?.throwIfAborted()
    if (!model) throw Error('请先下载本地语音模型。')
    await verifyModel(model)
    signal?.throwIfAborted()
    worker = new Worker(new URL('./speech-worker.js', import.meta.url), {
      workerData: { ...model, runtimePackage: SPEECH_RUNTIME_PACKAGE },
    })
    const audio = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    return await new Promise((resolve, reject) => {
      stop = () => reject(signal.reason)
      signal?.addEventListener('abort', stop, { once: true })
      worker.once('message', result => result.error ? reject(Error(result.error)) : resolve(result))
      worker.once('error', reject)
      worker.once('exit', code => reject(Error('语音识别进程提前退出（' + code + '）。')))
      worker.postMessage(audio, [audio])
    })
  } finally {
    if (stop) signal?.removeEventListener('abort', stop)
    try { if (worker) await worker.terminate() } finally { recognizing = false }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function deepSeekToolEndpoint(apiBase, tool) {
  const base = String(apiBase || '').trim().replace(/\/+$/, '')
  if (!base) return ''
  return base.endsWith('/v1') ? base + '/tools/' + tool : base + '/v1/tools/' + tool
}

/** 把音频源地址拼成 DeepSeek 的语音识别地址；用户填的地址可能带 /v1，也可能不带。 */
export function deepSeekAsrEndpoint(apiBase) {
  return deepSeekToolEndpoint(apiBase, 'asr')
}

export function deepSeekTtsEndpoint(apiBase) {
  return deepSeekToolEndpoint(apiBase, 'tts')
}

/** 16 位单声道 PCM 包成 WAV；DeepSeek 语音识别只收 16 位 PCM WAV 或 Ogg Opus。 */
export function pcmToWav(pcm, rate = SAMPLE_RATE) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** 按字节把 16k 单声道 16 位 PCM 切段；每段不超过 API 的单次上限。 */
export function splitSpeechPcm(pcm, maxSeconds = DEEPSEEK_ASR_CHUNK_SECONDS) {
  const bytesPerSecond = SAMPLE_RATE * 2
  const seconds = Math.max(1, Number(maxSeconds) || DEEPSEEK_ASR_CHUNK_SECONDS)
  const chunkBytes = Math.max(2, Math.floor(seconds * bytesPerSecond / 2) * 2)
  const chunks = []
  for (let start = 0; start < pcm.length; start += chunkBytes) {
    const end = Math.min(pcm.length, start + chunkBytes)
    chunks.push({ start, end, startSec: start / bytesPerSecond, endSec: end / bytesPerSecond })
  }
  return chunks
}

function timeLabel(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0))
  return String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(value % 60).padStart(2, '0')
}

function upstreamErrorDetail(data) {
  const value = data?.error?.message ?? data?.error ?? data?.message
  return typeof value === 'string' ? value.trim().slice(0, 200) : ''
}

function deepSeekAsrError(status, detail = '') {
  const messages = {
    400: '音频格式不符合要求（需要 16 位 PCM WAV 或 Ogg Opus）。',
    401: 'DeepSeek API Key 无效或未配置，请检查「模型配置」。',
    403: 'DeepSeek 语音识别没有权限，请检查 API Key。',
    404: 'DeepSeek 语音识别接口不存在，请确认「模型配置」里的地址是 DeepSeek 的服务，或改用本地模型。',
    408: '音频上传超时，请检查网络后重试。',
    413: '音频文件超过 8 MiB。',
    429: '语音识别请求太多，请稍后再试。',
    503: 'DeepSeek 语音识别服务繁忙，请稍后再试。',
    504: '语音识别超时，请稍后再试。',
  }
  const error = Error((messages[status] || '语音识别失败（HTTP ' + status + '）。') + (detail ? ' ' + detail : ''))
  error.status = status
  error.retryable = DEEPSEEK_ASR_RETRY_STATUS.has(status)
  return error
}

/** OpenAI 兼容的语音转写地址：POST {base}/audio/transcriptions（multipart：file + model）。 */
export function openAiAsrEndpoint(apiBase) {
  const url = new URL(String(apiBase || '').trim().replace(/\/+$/, ''))
  if (!/\/audio\/transcriptions\/?$/i.test(url.pathname)) {
    url.pathname = (url.pathname === '/' ? '/v1' : url.pathname.replace(/\/$/, '')) + '/audio/transcriptions'
  }
  return url.href
}

function openAiAsrError(status, detail = '') {
  const messages = {
    400: '语音识别服务没有接受这段音频（HTTP 400）。',
    401: 'API Key 无效或未配置，请检查「模型配置」。',
    403: '当前 API Key 没有语音识别的权限。',
    404: '这个地址下没有语音转写接口（HTTP 404），请检查接口类型或地址。',
    413: '音频文件过大。',
    429: '语音识别请求太多或额度不足，请稍后再试。',
    503: '语音识别服务繁忙，请稍后再试。',
    504: '语音识别超时，请稍后再试。',
  }
  const error = Error((messages[status] || '语音识别失败（HTTP ' + status + '）。') + (detail ? ' ' + detail : ''))
  error.status = status
  error.retryable = DEEPSEEK_ASR_RETRY_STATUS.has(status)
  return error
}

async function askOpenAiAsr(wav, { endpoint, apiKey, model, fetchImpl, timeoutMs, retryDelays, signal }) {
  const delays = Array.isArray(retryDelays) ? retryDelays : DEEPSEEK_ASR_RETRY_DELAYS
  let last
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    signal?.throwIfAborted()
    let response
    let raw
    try {
      const form = new FormData()
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav')
      form.append('model', model)
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + apiKey },
        body: form,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      })
      raw = await response.text()
      signal?.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      last = Error(timedOut ? '语音识别请求超时，请检查网络后重试。' : '连不上语音识别服务，请检查网络后重试。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch {}
    if (!response.ok) {
      last = openAiAsrError(response.status, upstreamErrorDetail(data))
      if (last.retryable && attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    if (!data || typeof data.text !== 'string') {
      last = Error('语音识别服务返回了无法读取的结果。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    return data.text.trim()
  }
  throw last || Error('语音识别失败。')
}

function fieldValue(source, field) {
  return String(field || '').split('.').filter(Boolean).reduce((value, key) => value?.[key], source)
}

export function buildCustomAsrRequest(template, { apiBase, apiKey, model, wav }) {
  const audio = wav.toString('base64')
  const vars = { audio, model, format: 'wav' }
  const fill = (text) => String(text).replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (key === 'key') return apiKey
    if (!Object.prototype.hasOwnProperty.call(vars, key)) throw Error('语音识别模板里有不认识的变量 ' + match)
    return vars[key]
  })
  const path = template.path || ''
  const endpoint = /^https?:\/\//i.test(path) ? path : String(apiBase).replace(/\/+$/, '') + (path.startsWith('/') ? path : '/' + path)
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  for (const [name, value] of Object.entries(template.headers || {})) headers[name] = fill(value)
  return { endpoint, headers, body: JSON.stringify(template.body, (key, value) => typeof value === 'string' ? fill(value) : value) }
}

async function askCustomAsr(wav, { template, apiBase, apiKey, model, fetchImpl, timeoutMs, retryDelays, signal }) {
  const delays = Array.isArray(retryDelays) ? retryDelays : DEEPSEEK_ASR_RETRY_DELAYS
  const prepared = buildCustomAsrRequest(template, { apiBase, apiKey, model, wav })
  let last
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    signal?.throwIfAborted()
    let response
    let raw
    try {
      response = await fetchImpl(prepared.endpoint, {
        method: 'POST', headers: prepared.headers, body: prepared.body,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      })
      raw = await response.text()
      signal?.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      last = Error(timedOut ? '语音识别请求超时，请检查网络后重试。' : '连不上语音识别服务，请检查网络后重试。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch {}
    if (!response.ok) {
      const detail = String(upstreamErrorDetail(data) || raw || '').replaceAll(apiKey, '***').slice(0, 200)
      last = Error('语音识别服务返回 HTTP ' + response.status + (detail ? '：' + detail : ''))
      last.status = response.status
      last.retryable = DEEPSEEK_ASR_RETRY_STATUS.has(response.status)
      if (last.retryable && attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    const text = fieldValue(data, template.field || 'text')
    if (typeof text !== 'string') {
      last = Error('语音识别服务返回了无法读取的结果，请检查模板里的 field。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    return text.trim()
  }
  throw last || Error('语音识别失败。')
}

async function transcribeChunked(input, options, prepareChunk) {
  options.signal?.throwIfAborted()
  const pcm = pcmBytes(input)
  const chunks = splitSpeechPcm(pcm, options.chunkSeconds ?? DEEPSEEK_ASR_CHUNK_SECONDS)
  const texts = []
  const segments = []
  for (const [index, chunk] of chunks.entries()) {
    options.signal?.throwIfAborted()
    const wav = pcmToWav(pcm.subarray(chunk.start, chunk.end))
    let text
    try {
      text = (await prepareChunk(wav)).trim()
    } catch (error) {
      options.signal?.throwIfAborted()
      if (chunks.length === 1) throw error
      throw Error('第 ' + (index + 1) + ' 段（' + timeLabel(chunk.startSec) + '–' + timeLabel(chunk.endSec)
        + '）识别失败：' + error.message)
    }
    if (!text) continue
    texts.push(text)
    segments.push({ start: chunk.startSec, end: chunk.endSec, text })
  }
  const text = texts.join('\n')
  if (!text && !options.allowSilence) throw Error('这段音频里没有识别到人声。')
  return { text, segments }
}

/** OpenAI 兼容的语音转写：multipart 上传 WAV 和语音识别模型名，按 110 秒分段。 */
export async function transcribeOpenAiSpeech(input, options = {}) {
  const config = options.config
  if (!config?.apiBase || !config?.apiKey) throw Error('请先填写语音识别服务的 API 地址和 Key。')
  if (!config.model) throw Error('请填写语音识别模型（OpenAI 兼容接口需要，如 whisper-1）。')
  const endpoint = openAiAsrEndpoint(config.apiBase)
  return transcribeChunked(input, options, wav => askOpenAiAsr(wav, {
    endpoint, apiKey: config.apiKey, model: config.model,
    fetchImpl: options.fetch || fetch, timeoutMs: options.timeoutMs ?? DEEPSEEK_ASR_TIMEOUT_MS,
    retryDelays: options.retryDelays, signal: options.signal,
  }))
}

/** 自定义模板的语音识别：JSON 请求体里用 {{audio}} 带 base64 WAV。 */
export async function transcribeCustomSpeech(input, options = {}) {
  const config = options.config
  if (!config?.apiBase || !config?.apiKey) throw Error('请先填写语音识别服务的 API 地址和 Key。')
  const template = validateAsrTemplate(config.template || '')
  return transcribeChunked(input, options, wav => askCustomAsr(wav, {
    template, apiBase: config.apiBase, apiKey: config.apiKey, model: config.model || '',
    fetchImpl: options.fetch || fetch, timeoutMs: options.timeoutMs ?? DEEPSEEK_ASR_TIMEOUT_MS,
    retryDelays: options.retryDelays, signal: options.signal,
  }))
}

async function askDeepSeekAsr(wav, { endpoint, apiKey, fetchImpl, timeoutMs, retryDelays, signal }) {
  const delays = Array.isArray(retryDelays) ? retryDelays : DEEPSEEK_ASR_RETRY_DELAYS
  let last
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    signal?.throwIfAborted()
    let response
    let raw
    try {
      const form = new FormData()
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav')
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + apiKey },
        body: form,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      })
      raw = await response.text()
      signal?.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      last = Error(timedOut ? '语音识别请求超时，请检查网络后重试。'
        : '连不上 DeepSeek 语音识别服务，请检查网络后重试。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch {}
    if (!response.ok) {
      last = deepSeekAsrError(response.status, upstreamErrorDetail(data))
      if (last.retryable && attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    if (!data || typeof data.text !== 'string') {
      last = Error('DeepSeek 语音识别返回了无法读取的结果。')
      if (attempt < delays.length) { await waitForRetry(delays[attempt], undefined, { signal }); continue }
      throw last
    }
    return data.text.trim()
  }
  throw last || Error('语音识别失败。')
}

/**
 * 用 DeepSeek 的语音识别 API 转写 16k 单声道 16 位 PCM。
 * 接口单次最多 120 秒且没有时间轴，所以按 110 秒切段、逐段请求，再把文本用换行连起来；
 * 每段的时间轴是这一段的起止时间。
 */
export async function transcribeDeepSeekSpeech(input, options = {}) {
  options.signal?.throwIfAborted()
  const pcm = pcmBytes(input)
  const config = options.config || resolveApiConfig()
  if (!isConfigured(config)) {
    throw Error('请先在「模型配置」里填写对话模型的 API 地址和 Key，或在「语音识别」里改用本机模型 / 其他 API。')
  }
  const endpoint = deepSeekAsrEndpoint(config.apiBase)
  const fetchImpl = options.fetch || fetch
  const chunks = splitSpeechPcm(pcm, options.chunkSeconds ?? DEEPSEEK_ASR_CHUNK_SECONDS)
  const texts = []
  const segments = []
  for (const [index, chunk] of chunks.entries()) {
    options.signal?.throwIfAborted()
    const wav = pcmToWav(pcm.subarray(chunk.start, chunk.end))
    let text
    try {
      text = await askDeepSeekAsr(wav, {
        endpoint,
        apiKey: config.apiKey,
        fetchImpl,
        timeoutMs: options.timeoutMs ?? DEEPSEEK_ASR_TIMEOUT_MS,
        retryDelays: options.retryDelays,
        signal: options.signal,
      })
    } catch (error) {
      options.signal?.throwIfAborted()
      if (chunks.length === 1) throw error
      throw Error('第 ' + (index + 1) + ' 段（' + timeLabel(chunk.startSec) + '–' + timeLabel(chunk.endSec)
        + '）识别失败：' + error.message)
    }
    if (!text) continue
    texts.push(text)
    segments.push({ start: chunk.startSec, end: chunk.endSec, text })
  }
  const text = texts.join('\n')
  // 长视频中间可能有一整段静音，是否全片无人声留给拼接方判断。
  if (!text && !options.allowSilence) throw Error('这段音频里没有识别到人声。')
  return { text, segments }
}

function ttsBilledChars(text) {
  let count = 0
  for (const char of text) count += /\p{Script=Han}/u.test(char) ? 2 : 1
  return count
}

function deepSeekTtsError(status, detail = '') {
  const messages = {
    400: '没有可朗读的文本，或文本未通过内容审核。',
    401: 'DeepSeek API Key 无效或未配置，请检查「模型配置」。',
    403: 'DeepSeek 语音合成没有权限，请检查 API Key。',
    404: 'DeepSeek 语音合成接口不存在，请确认「模型配置」里的地址是 DeepSeek 的服务。',
    429: '语音合成请求太多，请稍后再试。',
    503: 'DeepSeek 语音合成服务繁忙，请稍后再试。',
    504: '语音合成超时，请稍后再试。',
  }
  const error = Error((messages[status] || '语音合成失败（HTTP ' + status + '）。') + (detail ? ' ' + detail : ''))
  error.status = status
  error.retryable = DEEPSEEK_TTS_RETRY_STATUS.has(status)
  return error
}

function prepareDeepSeekTts(text, options = {}, format = 'wav') {
  const value = typeof text === 'string' ? text.trim() : ''
  if (!value) throw Error('没有可朗读的文本。')
  const voice = options.voice ?? 'stella'
  if (!DEEPSEEK_TTS_VOICES.has(voice)) throw Error('不支持这个语音音色。')
  if (ttsBilledChars(value) > 10000) throw Error('一次最多合成 10000 个计费字符（汉字算 2 个）。')
  const config = options.config || resolveTtsConfig().effective
  const body = JSON.stringify({ model: config.model, text: value, voice_id: voice, format, filter_markdown: true })
  if (Buffer.byteLength(body, 'utf8') > 64 * 1024) throw Error('语音合成请求体超过 64 KiB。')
  if (!isConfigured(config)) throw Error('请先在「模型配置」里填写 API 地址和 Key。')
  return { value, voice, body, endpoint: deepSeekTtsEndpoint(config.apiBase), apiKey: config.apiKey }
}

async function fetchDeepSeekTtsResponse(prepared, options = {}) {
  const { body, endpoint, apiKey } = prepared
  const fetchImpl = options.fetch || fetch
  const timeoutMs = options.timeoutMs ?? DEEPSEEK_TTS_TIMEOUT_MS
  const retry = Array.isArray(options.retryDelays) ? options.retryDelays : DEEPSEEK_TTS_RETRY_DELAYS
  let last
  for (let attempt = 0; attempt <= retry.length; attempt++) {
    let response
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: prepared.headers || { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
        redirect: 'error',
        body,
        signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      last = Error(timedOut ? '语音合成请求超时，请检查网络后重试。'
        : '连不上语音合成服务，请检查网络后重试。')
      if (attempt < retry.length) { await sleep(retry[attempt]); continue }
      throw last
    }
    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      let data = null
      try { data = raw ? JSON.parse(raw) : null } catch {}
      if (prepared.headers) {
        const detail = String(data?.error?.message || upstreamErrorDetail(data) || '').replaceAll(apiKey, '***').slice(0,300)
        throw Error('语音服务返回 ' + response.status + ' ' + (/not granted/.test(detail) ? '当前密钥未获该资源授权。' : '') + detail)
      }
      last = deepSeekTtsError(response.status, upstreamErrorDetail(data))
      if (last.retryable && attempt < retry.length) { await sleep(retry[attempt]); continue }
      throw last
    }
    return response
  }
  throw last || Error('语音合成失败。')
}

/**
 * DeepSeek 语音合成。一次请求返回整段 WAV；默认音色 `stella`（女声），可选 `tide`（男声）。
 * 接口一次最多 10,000 个计费字符（汉字算 2 个）和 64 KiB 请求体。
 */
export async function synthesizeDeepSeekSpeech(text, options = {}) {
  const prepared = prepareDeepSeekTts(text, options, 'wav')
  const response = await fetchDeepSeekTtsResponse(prepared, {
    ...options,
    timeoutMs: options.timeoutMs ?? DEEPSEEK_TTS_TIMEOUT_MS,
  })
  let audio
  try {
    audio = Buffer.from(await response.arrayBuffer())
  } catch {
    // 音频已经开始返回后中途断开：再请求一次可能重复计费，直接让用户重试。
    throw Error('语音合成中途失败，请重试。')
  }
  if (!audio.length) throw Error('语音合成没有返回音频。')
  if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF') throw Error('语音合成返回的不是 WAV 音频。')
  return audio
}

/**
 * DeepSeek 语音合成（流式 PCM，24 kHz / 16 位 / 单声道）。
 * `POST /v1/tools/tts` 的响应本身就是边合成边流式返回的；这个入口只拿响应体的
 * Node 可读流，不在主程序里攒成整段音频，接收端可以直接边收边转给扩展。
 */
export async function streamDeepSeekSpeech(text, options = {}) {
  const prepared = prepareDeepSeekTts(text, options, 'pcm')
  const response = await fetchDeepSeekTtsResponse(prepared, {
    ...options,
    timeoutMs: options.timeoutMs ?? DEEPSEEK_TTS_STREAM_TIMEOUT_MS,
  })
  const contentType = String(response.headers.get('content-type') || '')
  if (contentType && !/^audio\//i.test(contentType) && !/octet-stream/i.test(contentType)) {
    try { await response.body?.cancel() } catch {}
    throw Error('语音合成返回的不是音频。')
  }
  if (!response.body) throw Error('语音合成没有返回音频。')
  return Readable.fromWeb(response.body)
}

async function otherSpeech(text, options, config) {
  if (!text?.trim()) throw Error('没有可朗读的文本。')
  const p = providerRequest(config,text.trim())
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEEPSEEK_TTS_STREAM_TIMEOUT_MS)
  const combined = options.signal ? AbortSignal.any([options.signal,signal]) : signal
  const r = await fetchDeepSeekTtsResponse({...p,apiKey:config.apiKey},{...options,signal:combined,retryDelays:[]})
  const body = await providerAudio(r,p,options.fetch || fetch,combined)
  if (!body) throw Error('语音合成没有返回音频。')
  return Readable.fromWeb(body)
}

/** 接收端用这个入口：音色取用户在设置里选的，没传就默认女声。 */
export async function synthesizeSpeech(text, options = {}) {
  const config = options.config || resolveTtsConfig().effective
  if (config.apiBase && speechType(config) !== 'deepseek') {
    const stream = await otherSpeech(text,options,config)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const pcm = Buffer.concat(chunks)
    if (!pcm.length || pcm.length%2) throw Error('语音数据不完整。')
    return pcmToWav(pcm,24000)
  }
  const { ttsVoice } = await readSpeechConfig()
  return synthesizeDeepSeekSpeech(text, { ...options, voice: options.voice || ttsVoice })
}

/** 接收端流式朗读入口：音色取设置，返回原始 PCM 的 Node 可读流。 */
export async function streamSpeech(text, options = {}) {
  const config = options.config || resolveTtsConfig().effective
  if (config.apiBase && speechType(config) !== 'deepseek') {
    const stream = await otherSpeech(text,options,config)
    return stream
  }
  const { ttsVoice } = await readSpeechConfig()
  return streamDeepSeekSpeech(text, { ...options, voice: options.voice || ttsVoice })
}

/** 接收端只认这个入口：按用户设置的识别方式走 DeepSeek API 或本地模型。 */
export async function transcribeSpeech(buffer, videoProvider, signal) {
  signal?.throwIfAborted()
  const speech = await readSpeechConfig()
  signal?.throwIfAborted()
  // 分段之间用户可能改了设置，不能把本来只在本机识别的后半段发送到云端。
  if (videoProvider !== undefined && videoProvider !== speech.provider) {
    throw Error('语音识别方式已变更，请重新发起视频代读。')
  }
  if (speech.provider === 'local') return transcribeLocalSpeech(buffer, signal)
  const asr = resolveAsrConfig(speech, resolveApiConfig())
  if (!asr.configured) throw Error(asr.missing || '语音识别方式还没配置完整')
  const options = { allowSilence: !!videoProvider, signal, config: asr.config }
  if (asr.config.protocol === 'deepseek') return transcribeDeepSeekSpeech(buffer, options)
  if (asr.config.protocol === 'openai') return transcribeOpenAiSpeech(buffer, options)
  return transcribeCustomSpeech(buffer, options)
}
