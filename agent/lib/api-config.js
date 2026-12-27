import { validateSpeechOptions } from './tts-provider.js'
/**
 * 模型配置（2026-10）：插件侧栏「⋯ → 模型配置」写入，agent 与脚本读取。
 *
 * 真源两级，插件优先：
 *   1. data\config\api-config.json —— 侧栏经 receiver 写入（本机单用户工具，字段明文）。
 *      文件里一旦出现某字段，该字段就以文件为准（**即使是空串**）——避免用户在插件里
 *      清空 key 后又被 .env 的旧值「复活」，保证界面显示与实际取值永远一致。
 *   2. COREAD_* 配置 —— 先看进程环境变量，再看 data\config\env 文件本身。
 *      receiver 启动时不带环境变量文件，靠这里兜底解析，让「到底配没配」在插件界面里显示一致。
 *
 * 位置由 lib/paths.js 决定（唯一真源）：2026-10 目录重构后落在 <包根>\data\config\，
 * 与阅读数据分开一格——因为这里面有**密钥明文**，备份分享时要能单独剔除。
 *
 * 调用方在每次 LLM 请求前 resolveApiConfig()：在插件里改完配置无需重启 agent。
 * 本模块只读写本机文件，不发网络请求，也不打印任何 key。
 */

import fs from 'fs'
import path from 'path'
import { API_CONFIG_FILE, ENV_FILE } from './paths.js'

export { API_CONFIG_FILE, ENV_FILE }
// 兜底模型（用户什么都没配时会用它，但**没有任何 Key 时也调不通**）。
// 2026-10-21 从 'gpt-4o' 改成 DeepSeek：产品的推荐服务商换成了 DeepSeek，
// 留着 gpt-4o 会在"未配置"的弹窗里显示成一个看起来像已配置的值（用户报的就是这个）。
export const DEFAULT_MODEL = 'deepseek-flash'
export const CONFIG_KEYS = ['apiBase', 'apiKey', 'model']
/**
 * 向量（embedding）配置的三个字段（2026-10-30）。
 *
 * 为什么要单独一组：聊天模型和向量模型可以是两家服务商——目前确实就是（聊天 DeepSeek，
 * 向量阿里云百炼；DeepSeek 没有 embedding 接口）。两者不能共用 apiBase/apiKey。
 *
 * 注意这里**故意不带默认值**：没配就是没配（`resolveEmbedConfig().configured === false`），
 * 上层据此走"不做语义检索"的分支。给个看起来像已配置的默认地址，只会让人以为配好了却调不通。
 */
export const EMBED_KEYS = ['embedBase', 'embedKey', 'embedModel']

/**
 * 识图模型（2026-12）：只给带图片的请求用——框选翻译、框选识别、图片文字识别。
 * 划词翻译是纯文字，走对话模型（resolveApiConfig），不读这一组。
 *
 * 语义与旧的「工具箱里三个覆盖项」一致：自己填的项优先，空着的项沿用对话模型。
 * 搬进模型配置后仍然是同一份文件、同一套优先级，只是不再让用户去工具箱里找。
 *
 * 这里**故意允许空值**：空 = 沿用对话模型，不是「没配置」。真正的「能不能用」
 * 由 resolveVisionConfig().configured 按合并后的值判断。
 */
export const VISION_KEYS = ['visionBase', 'visionKey', 'visionModel']
// 语音合成模型覆盖项。空值表示沿用对话模型。
export const TTS_KEYS = ['ttsBase', 'ttsKey', 'ttsModel']

/**
 * 读插件写入的配置文件；不存在/坏 JSON 都当空对象（调用方回退 .env）。
 */
export function readApiConfigFile(file = API_CONFIG_FILE) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {}
  } catch { return {} }
}

/**
 * 解析 agent/.env（极简 dotenv 子集：KEY=VALUE，可选 export 前缀与成对引号）。
 * 注释行、空行、非 KEY= 的行一律跳过；值只做去引号，不做变量展开。
 */
export function readEnvFile(envFile = ENV_FILE) {
  const out = {}
  let raw = ''
  try { raw = fs.readFileSync(envFile, 'utf8') } catch { return out }
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!m) continue
    let v = m[2]
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
      v = v.slice(1, -1)
    }
    out[m[1]] = v
  }
  return out
}

/**
 * 校验插件提交的配置；通过时返回规范化后的值（apiBase 去掉尾斜杠）。
 * @returns {{ok: true, value: {apiBase: string, apiKey: string, model: string}} | {ok: false, error: string}}
 */
export function validateApiConfigInput(data) {
  const apiBase = String(data?.apiBase ?? '').trim().replace(/\/+$/, '')
  const apiKey = String(data?.apiKey ?? '').trim()
  const model = String(data?.model ?? '').trim()

  if (!apiBase) return { ok: false, error: '请填写 API 地址' }
  let url = null
  try { url = new URL(apiBase) } catch { return { ok: false, error: 'API 地址不是合法的 URL' } }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'API 地址只支持 http / https' }
  }
  if (!apiKey) return { ok: false, error: '请填写 API Key' }
  if (!model) return { ok: false, error: '请填写模型名' }

  return { ok: true, value: { apiBase, apiKey, model } }
}

/**
 * 校验「识图」配置。三项都可以留空（留空 = 沿用对话模型），
 * 只要填了 API 地址就要求是 http(s) 的合法 URL。
 * @returns {{ok: true, value: {visionBase: string, visionKey: string, visionModel: string}} | {ok: false, error: string}}
 */
export function validateVisionConfigInput(data) {
  const visionBase = String(data?.visionBase ?? data?.apiBase ?? '').trim().replace(/\/+$/, '')
  const visionKey = String(data?.visionKey ?? data?.apiKey ?? '').trim()
  const visionModel = String(data?.visionModel ?? data?.model ?? '').trim()

  if (visionBase) {
    let url = null
    try { url = new URL(visionBase) } catch { return { ok: false, error: '识图模型的 API 地址不是合法的 URL' } }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, error: '识图模型的 API 地址只支持 http / https' }
    }
  }
  return { ok: true, value: { visionBase, visionKey, visionModel } }
}

/**
 * 落盘插件配置（apiBase/apiKey/model 三个字段整体覆盖）。
 * POSIX 下按 0600 写（只有本用户可读）；Windows 上 mode 基本被忽略。
 *
 * **本函数不认识的字段原样保留**（2026-10-30 修）：原来的写法只写三个字段，等于整份覆盖，
 * 于是侧栏「模型配置」只要点一次保存，同文件里的 embedBase/embedKey/embedModel
 * 就会被无声抹掉——密钥丢了不报错、下次提问才失败。那三个字段的**读**语义不变
 * （文件里有就优先，哪怕是空串），变的只是"写的时候别把别人的字段带走"。
 */
export function writeApiConfig(value, file = API_CONFIG_FILE) {
  const payload = {
    apiBase: String(value?.apiBase ?? '').trim().replace(/\/+$/, ''),
    apiKey: String(value?.apiKey ?? '').trim(),
    model: String(value?.model ?? '').trim(),
  }
  for (const [k, v] of Object.entries(readApiConfigFile(file))) {
    if (!Object.prototype.hasOwnProperty.call(payload, k)) payload[k] = v
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch {}
  return payload
}

/**
 * 落盘「识图」配置：只覆盖 visionBase/visionKey/visionModel 三个字段，
 * 同一份文件里的聊天、向量等字段原样保留。
 * 空值也写进去——否则用户清空覆盖项后，旧值或环境变量会「复活」。
 */
export function writeVisionConfig(value, file = API_CONFIG_FILE) {
  const patch = {
    visionBase: String(value?.visionBase ?? '').trim().replace(/\/+$/, ''),
    visionKey: String(value?.visionKey ?? '').trim(),
    visionModel: String(value?.visionModel ?? '').trim(),
  }
  const payload = { ...readApiConfigFile(file), ...patch }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch {}
  return payload
}

export function validateTtsConfigInput(data) {
  const ttsBase = String(data?.ttsBase ?? '').trim().replace(/\/+$/, '')
  const ttsKey = String(data?.ttsKey ?? '').trim()
  const ttsModel = String(data?.ttsModel ?? '').trim()
  if (ttsBase) {
    let url = null
    try { url = new URL(ttsBase) } catch { return { ok: false, error: '语音合成的 API 地址不是合法的 URL' } }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: '语音合成的 API 地址只支持 http / https' }
  }
  return { ok: true, value: { ttsBase, ttsKey, ttsModel } }
}

export function writeTtsConfig(value, file = API_CONFIG_FILE) {
  const patch = {
    ttsBase: String(value?.ttsBase ?? '').trim().replace(/\/+$/, ''),
    ttsKey: String(value?.ttsKey ?? '').trim(),
    ttsModel: String(value?.ttsModel ?? '').trim(),
  }
  const payload = { ...readApiConfigFile(file), ...patch }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch {}
  return payload
}
// ── 给侧栏表单用的安全视图与「留空不改 Key」更新（2026-12）────────────────────
// 以前 GET /api-config 会把明文 Key 发给扩展预填输入框；翻译改走本机服务后，
// 唯一还需要 Key 的就是这个表单。现在响应只有尾号掩码 + 是否已保存，侧栏输入框留空。
// 保存时：填了新 Key = 换新；留空 = 保留原值；勾选清除 = 写空串（文件里显式空值会压住 .env）。

/** 只给尾号，够用户认出是哪一把 Key，不泄露可用部分。 */
export function maskApiKey(key) {
  const s = String(key ?? '').trim()
  if (!s) return ''
  if (s.length <= 8) return '••••'
  return '••••' + s.slice(-4)
}

function writeConfigPayload(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
  try { fs.chmodSync(file, 0o600) } catch {}
}

function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key) }

function validateFormBase(raw, label) {
  const apiBase = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!apiBase) return { ok: false, error: '请填写 ' + label }
  let url = null
  try { url = new URL(apiBase) } catch { return { ok: false, error: label + '不是合法的 URL' } }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: label + '只支持 http / https' }
  return { ok: true, value: apiBase }
}

/**
 * GET /api-config 的响应体：生效配置的形状，但**不含任何明文 Key**。
 * hasApiKey 看生效值（含环境变量回退）；vision/tts 的 custom.hasApiKey 看覆盖项自己的值。
 */
export function apiConfigForClient(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const file = readApiConfigFile(configFile)
  const cfg = resolveApiConfig(env, configFile, envFile)
  const vision = resolveVisionConfig(env, configFile, envFile)
  const tts = resolveTtsConfig(env, configFile, envFile)
  return {
    apiBase: cfg.apiBase,
    model: cfg.model,
    configured: isConfigured(cfg),
    source: cfg.source,
    hasApiKey: !!cfg.apiKey,
    apiKeyMasked: maskApiKey(cfg.apiKey),
    vision: {
      followChat: file.visionFollowChat ?? !(vision.visionBase || vision.visionKey || vision.visionModel),
      custom: {
        apiBase: vision.visionBase,
        model: vision.visionModel,
        hasApiKey: !!vision.visionKey,
        apiKeyMasked: maskApiKey(vision.visionKey),
      },
      effective: {
        apiBase: vision.effective.apiBase,
        model: vision.effective.model,
        hasApiKey: !!vision.effective.apiKey,
        apiKeyMasked: maskApiKey(vision.effective.apiKey),
      },
      configured: vision.configured,
    },
    tts: {
      followChat: file.ttsFollowChat ?? !(tts.ttsBase || tts.ttsKey || tts.ttsModel || file.ttsSpeech),
      followVoice: file.ttsFollowVoice || '',
      custom: {
        apiBase: tts.ttsBase,
        model: tts.ttsModel,
        ...(file.ttsSpeech ? { speech: file.ttsSpeech } : {}),
        hasApiKey: !!tts.ttsKey,
        apiKeyMasked: maskApiKey(tts.ttsKey),
      },
      effective: {
        apiBase: tts.effective.apiBase,
        model: tts.effective.model,
        hasApiKey: !!tts.effective.apiKey,
        apiKeyMasked: maskApiKey(tts.effective.apiKey),
      },
      configured: tts.configured,
    },
  }
}

/** 更新对话模型配置（表单版）。apiKey 留空且未 clearApiKey = 不改动已保存的 Key。 */
export function updateApiConfigFromForm(data, { env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE } = {}) {
  const base = validateFormBase(data?.apiBase, 'API 地址')
  if (!base.ok) return base
  const model = String(data?.model ?? '').trim()
  if (!model) return { ok: false, error: '请填写模型名' }
  const newKey = typeof data?.apiKey === 'string' ? data.apiKey.trim() : ''
  const clearKey = data?.clearApiKey === true
  if (newKey && clearKey) return { ok: false, error: '不能同时填写新的 API Key 并勾选清除' }
  const existing = readApiConfigFile(configFile)
  if (!newKey && !clearKey && !resolveApiConfig(env, configFile, envFile).apiKey) {
    return { ok: false, error: '请填写 API Key' }
  }
  const payload = { ...existing, apiBase: base.value, model }
  if (newKey) payload.apiKey = newKey
  else if (clearKey) payload.apiKey = ''
  // 留空不改：已有 apiKey 就原样留在 payload；文件里本来没有（走 env）就继续没有。
  writeConfigPayload(configFile, payload)
  return { ok: true, value: { apiBase: base.value, model, keyAction: newKey ? 'set' : (clearKey ? 'clear' : 'keep') } }
}

/** 更新「识图」覆盖项（表单版）。visionKey 留空且未 clearVisionKey = 不改动已保存的覆盖 Key。 */
export function updateVisionConfigFromForm(data, { configFile = API_CONFIG_FILE } = {}) {
  if (data?.followChat === true) {
    writeConfigPayload(configFile,{...readApiConfigFile(configFile),visionFollowChat:true})
    return {ok:true,value:{visionBase:'',visionModel:'',keyAction:'keep'}}
  }
  let visionBase = String(data?.visionBase ?? '').trim().replace(/\/+$/, '')
  if (visionBase) {
    const base = validateFormBase(visionBase, '识图模型的 API 地址')
    if (!base.ok) return base
    visionBase = base.value
  }
  const visionModel = String(data?.visionModel ?? '').trim()
  const newKey = typeof data?.visionKey === 'string' ? data.visionKey.trim() : ''
  const clearKey = data?.clearVisionKey === true
  if (newKey && clearKey) return { ok: false, error: '不能同时填写新的 Key 并勾选清除' }
  const existing = readApiConfigFile(configFile)
  const payload = { ...existing, visionBase, visionModel }
  if (data.followChat === false || existing.visionFollowChat) payload.visionFollowChat = false
  if (newKey) payload.visionKey = newKey
  else if (clearKey) payload.visionKey = ''
  else if (hasOwn(existing, 'visionKey')) payload.visionKey = String(existing.visionKey ?? '').trim()
  writeConfigPayload(configFile, payload)
  return { ok: true, value: { visionBase, visionModel, keyAction: newKey ? 'set' : (clearKey ? 'clear' : 'keep') } }
}

/** 更新「语音合成」覆盖项（表单版）。ttsKey 留空且未 clearTtsKey = 不改动已保存的覆盖 Key。 */
export function updateTtsConfigFromForm(data, { configFile = API_CONFIG_FILE } = {}) {
  if (data?.followChat === true) {
    const payload = {...readApiConfigFile(configFile),ttsFollowChat:true}
    if (typeof data.speech?.voice === 'string') payload.ttsFollowVoice = data.speech.voice.trim()
    writeConfigPayload(configFile,payload)
    return {ok:true,value:{ttsBase:'',ttsModel:'',keyAction:'keep'}}
  }
  let ttsBase = String(data?.ttsBase ?? '').trim().replace(/\/+$/, '')
  if (ttsBase) {
    const base = validateFormBase(ttsBase, '语音合成的 API 地址')
    if (!base.ok) return base
    ttsBase = base.value
  }
  const ttsModel = String(data?.ttsModel ?? '').trim()
  const newKey = typeof data?.ttsKey === 'string' ? data.ttsKey.trim() : ''
  const clearKey = data?.clearTtsKey === true
  if (newKey && clearKey) return { ok: false, error: '不能同时填写新的 Key 并勾选清除' }
  const existing = readApiConfigFile(configFile)
  const payload = { ...existing, ttsBase, ttsModel }
  if (data.followChat === false || existing.ttsFollowChat) payload.ttsFollowChat = false
  if (data.speech !== undefined) {
    const secret = newKey || existing.ttsKey
    if (secret && secret.length >= 6 && JSON.stringify(data.speech).includes(secret)) return { ok:false, error:'请使用 {{key}} 引用密钥。' }
    try { payload.ttsSpeech = validateSpeechOptions(data.speech) }
    catch (e) { return { ok:false, error:e.message } }
  } else if (ttsBase !== (existing.ttsBase || '')) delete payload.ttsSpeech
  if (newKey) payload.ttsKey = newKey
  else if (clearKey) payload.ttsKey = ''
  else if (hasOwn(existing, 'ttsKey')) payload.ttsKey = String(existing.ttsKey ?? '').trim()
  writeConfigPayload(configFile, payload)
  return { ok: true, value: { ttsBase, ttsModel, keyAction: newKey ? 'set' : (clearKey ? 'clear' : 'keep') } }
}

/**
 * 生效配置 = 配置文件（若该字段存在）> 进程环境变量 > agent/.env 文件。
 * model 缺省回退 DEFAULT_MODEL（DeepSeek；旧版是 gpt-4o）。
 * configFile / envFile 可注入，便于单测不碰真实文件。
 * @returns {{apiBase: string, apiKey: string, model: string, source: 'plugin'|'env'|'none'}}
 */
export function resolveApiConfig(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const file = readApiConfigFile(configFile)
  const fileEnv = readEnvFile(envFile)
  const from = (key, envKey) => {
    if (Object.prototype.hasOwnProperty.call(file, key)) return String(file[key] ?? '').trim()
    const fromProcess = env && env[envKey] != null ? String(env[envKey]).trim() : ''
    if (fromProcess) return fromProcess
    return String(fileEnv[envKey] ?? '').trim()
  }

  const apiBase = from('apiBase', 'COREAD_API_BASE').replace(/\/+$/, '')
  const apiKey = from('apiKey', 'COREAD_API_KEY')
  const model = from('model', 'COREAD_MODEL') || DEFAULT_MODEL

  const hasFileConfig = CONFIG_KEYS.some((k) => Object.prototype.hasOwnProperty.call(file, k))
  const source = hasFileConfig ? 'plugin' : ((apiKey || apiBase) ? 'env' : 'none')
  return { apiBase, apiKey, model, source }
}

/**
 * 向量模型的生效配置（与 resolveApiConfig 同一条优先级链：配置文件 > 进程环境变量 > .env 文件）。
 *
 * 与聊天配置分开解析，因为可以是两家服务商。**不给默认值**——没配就是空，
 * `configured === false` 时上层走"没有语义检索"的分支；宁可什么都不做，
 * 也不要拿一个猜来的地址去请求（失败在用户那一轮才暴露，最难查）。
 *
 * @returns {{embedBase: string, embedKey: string, embedModel: string, configured: boolean}}
 */
export function resolveEmbedConfig(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const file = readApiConfigFile(configFile)
  const fileEnv = readEnvFile(envFile)
  const from = (key, envKey) => {
    if (Object.prototype.hasOwnProperty.call(file, key)) return String(file[key] ?? '').trim()
    const fromProcess = env && env[envKey] != null ? String(env[envKey]).trim() : ''
    if (fromProcess) return fromProcess
    return String(fileEnv[envKey] ?? '').trim()
  }

  const embedBase = from('embedBase', 'COREAD_EMBED_API_BASE').replace(/\/+$/, '')
  const embedKey = from('embedKey', 'COREAD_EMBED_API_KEY')
  const embedModel = from('embedModel', 'COREAD_EMBED_MODEL')
  return { embedBase, embedKey, embedModel, configured: !!(embedBase && embedKey && embedModel) }
}

/**
 * 识图模型的生效配置：自己填的字段 > 对话模型同名字段。
 * 与 resolveApiConfig 同一条文件优先级链（配置文件 > 进程环境变量 > .env 文件），
 * 最后才是对话模型兜底。判断「能不能用」看 effective 里地址与 key 是否齐。
 *
 * @returns {{
 *   visionBase: string, visionKey: string, visionModel: string,
 *   effective: {apiBase: string, apiKey: string, model: string}, configured: boolean
 * }}
 */
export function resolveVisionConfig(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const file = readApiConfigFile(configFile)
  const fileEnv = readEnvFile(envFile)
  const from = (key, envKey) => {
    if (Object.prototype.hasOwnProperty.call(file, key)) return String(file[key] ?? '').trim()
    const fromProcess = env && env[envKey] != null ? String(env[envKey]).trim() : ''
    if (fromProcess) return fromProcess
    return String(fileEnv[envKey] ?? '').trim()
  }

  const chat = resolveApiConfig(env, configFile, envFile)
  const visionBase = from('visionBase', 'COREAD_VISION_API_BASE').replace(/\/+$/, '')
  const visionKey = from('visionKey', 'COREAD_VISION_API_KEY')
  const visionModel = from('visionModel', 'COREAD_VISION_MODEL')
  const effective = {
    apiBase: visionBase || chat.apiBase,
    apiKey: visionKey || chat.apiKey,
    model: visionModel || chat.model,
  }
  if (file.visionFollowChat) Object.assign(effective,{apiBase:chat.apiBase,apiKey:chat.apiKey,model:chat.model})
  return { visionBase, visionKey, visionModel, effective, configured: !!(effective.apiBase && effective.apiKey) }
}

export function resolveTtsConfig(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const file = readApiConfigFile(configFile)
  const fileEnv = readEnvFile(envFile)
  const from = (key, envKey) => {
    if (Object.prototype.hasOwnProperty.call(file, key)) return String(file[key] ?? '').trim()
    const fromProcess = env && env[envKey] != null ? String(env[envKey]).trim() : ''
    if (fromProcess) return fromProcess
    return String(fileEnv[envKey] ?? '').trim()
  }
  const chat = resolveApiConfig(env, configFile, envFile)
  const ttsBase = from('ttsBase', 'COREAD_TTS_API_BASE').replace(/\/+$/, '')
  const ttsKey = from('ttsKey', 'COREAD_TTS_API_KEY')
  const ttsModel = from('ttsModel', 'COREAD_TTS_MODEL')
  const effective = { apiBase: ttsBase || chat.apiBase, apiKey: ttsKey || chat.apiKey, model: ttsModel || chat.model }
  if (file.ttsFollowChat) {
    Object.assign(effective,{apiBase:chat.apiBase,apiKey:chat.apiKey,model:chat.model})
    if (file.ttsFollowVoice) effective.speech = {type:'auto',voice:file.ttsFollowVoice}
  } else if (file.ttsSpeech) effective.speech = file.ttsSpeech
  return { ttsBase, ttsKey, ttsModel, followVoice: file.ttsFollowVoice || '', effective, configured: !!(effective.apiBase && effective.apiKey) }
}

/**
 * 「配置齐了吗」：地址 + key 是最低要求（model 有默认值）。
 * 未配置时 agent 照常运行（等插件写入），只有真正调用 LLM 时才报错。
 */
export function isConfigured(cfg) {
  return !!(cfg && cfg.apiKey && cfg.apiBase)
}
