/**
 * 翻译 / 识图的模型调用（本机服务侧）。
 *
 * 2026-12 起，扩展不再自己拿 API Key 直连模型域名：它把要翻译的内容 POST 给
 * receiver 的 /translate/chat，由这里请求上游。
 *
 * 同一个接口按内容选模型（2026-12-27）：
 *   - 纯文字（划词翻译、连接测试等）→ 对话模型（resolveApiConfig）；
 *   - 带图片（框选翻译、框选识别、图片文字识别）→ 识图模型
 *     （visionBase/visionKey/visionModel，未填的项沿用对话模型）。
 *
 * 这样做的两个直接结果：
 *   1. 扩展不需要为模型域名申请 host permission，工具箱里不再有“授权访问模型域名”；
 *   2. API Key 只留在本机 data/config 一处，扩展的存储里与请求体里都不再出现 Key。
 *
 * 本模块每次调用前重读配置（与以前一样，改完配置无需重启）；不打印、不返回 Key。
 */
import { resolveApiConfig, resolveVisionConfig, API_CONFIG_FILE, ENV_FILE } from './api-config.js'
import { buildChatBody, chatCompletionsUrl } from '../../extension/translate-protocol.js'
import { translationSystem } from './translate-prompt.js'

// 这两个时限是本机服务自己的策略，必须由后台自带：便携包随包发的是
// 已发行的扩展（其 translate-protocol.js 还没有这两个导出），后台不能反过来
// 依赖工作区里未发行的扩展常量，否则 receiver 一启动就因缺少导出而退出。
// 数值与扩展侧约定一致：普通 60 秒，本机服务最多接受调用方要到 300 秒。
const TRANSLATE_CHAT_TIMEOUT_MS = 60_000
const TRANSLATE_CHAT_MAX_TIMEOUT_MS = 300_000

/** 单次上游请求的时限。扩展侧另有更长的接收时限，避免它先于这里放弃。 */
export const TRANSLATE_UPSTREAM_TIMEOUT_MS = TRANSLATE_CHAT_TIMEOUT_MS

/** 同一次请求最多接受的内容块（正常只有「文字」或「文字 + 一张图」两块）。 */
const MAX_CONTENT_PARTS = 8

/** 把扩展发来的 content 收成已知形状：字符串，或 text / image_url 的内容块数组。 */
function sanitizeContent(content) {
  if (typeof content === 'string') return content.trim() ? content : null
  if (!Array.isArray(content) || content.length === 0 || content.length > MAX_CONTENT_PARTS) return null
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') return null
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const url = part.image_url.url
      // 截图走 data:image/…；也允许模型服务能从公网取的图片地址。其它一律不收。
      if (!/^data:image\/[A-Za-z0-9.+-]+;base64,/i.test(url) && !/^https?:\/\//i.test(url)) return null
      parts.push({ type: 'image_url', image_url: { url } })
    } else {
      return null
    }
  }
  return parts
}

/**
 * 校验扩展提交的请求。只收本接口需要的五个字段，其余忽略。
 * @returns {{ok: true, value: object} | {ok: false, error: string}}
 */
export function validateTranslateChatInput(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: '请求内容无效' }
  const content = sanitizeContent(data.content)
  if (!content) return { ok: false, error: '待翻译内容为空或格式不对' }
  const system = data.system == null ? '' : String(data.system)
  if (system.length > 20_000) return { ok: false, error: '系统提示过长' }
  let maxTokens = 8192
  if (data.maxTokens != null) {
    const n = Number(data.maxTokens)
    if (!Number.isFinite(n)) return { ok: false, error: 'maxTokens 无效' }
    maxTokens = Math.min(32768, Math.max(1, Math.trunc(n)))
  }
  // 可选：调用方要求的等待上限（毫秒）。旧版扩展不传，按默认 60 秒；
  // 新版精译传 180 秒。上限写死在本机服务，扩展不能让它无限等。
  let timeoutMs = TRANSLATE_CHAT_TIMEOUT_MS
  if (data.timeoutMs != null) {
    const n = Number(data.timeoutMs)
    if (!Number.isFinite(n)) return { ok: false, error: 'timeoutMs 无效' }
    timeoutMs = Math.min(TRANSLATE_CHAT_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(n)))
  }
  return {
    ok: true,
    value: {
      content,
      system,
      maxTokens,
      jsonMode: data.jsonMode !== false,
      noThinking: data.noThinking !== false,
      timeoutMs,
      // 截图 / 识图流程（含它解析失败后的纯文字重试）显式要求用识图模型。
      // 旧扩展不传：带图的请求仍会命中下面的 hasImage；只有它没图的失败重试会落回对话模型。
      ...(data.vision === true ? { vision: true } : {}),
    },
  }
}

/**
 * 把 Node fetch 的失败讲成人能看懂的诊断。与浏览器那句笼统的 Failed to fetch 不同，
 * Node 会把真正的原因放在 err.cause.code 里（ENOTFOUND / ECONNREFUSED / 证书错误…）。
 * @returns {{code: string, message: string, detail: string}}
 */
export function classifyNodeFetchError(err, target = '', configPage = '') {
  const name = String(err?.name ?? '')
  const cause = err?.cause
  const causeCode = String(cause?.code || err?.code || '')
  const msg = String(err?.message ?? err ?? '')
  const where = target ? '，请求地址 ' + target : ''
  const detail = [name, causeCode, msg, cause?.message, target ? 'target=' + target : ''].filter(Boolean).join(' | ')
  if (name === 'AbortError' || causeCode === 'ABORT_ERR' || /abort/i.test(msg)) {
    return { code: 'TIMEOUT', message: '模型服务在时限内未响应（超时），请重试或更换模型', detail }
  }
  const known = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ENETDOWN|EACCES|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/
  if (known.test(causeCode) || name === 'TypeError') {
    return {
      code: 'NETWORK',
      message: '无法连接模型服务' + where + (causeCode ? '（' + causeCode + '）' : '')
        + (configPage ? `。请检查「模型配置 → ${configPage}」里的 API 地址与这台电脑的网络`
          : '。请检查「模型配置」里的 API 地址与这台电脑的网络'),
      detail,
    }
  }
  return { code: 'UNKNOWN', message: '请求失败：' + msg + where, detail }
}

/**
 * 纯文字用对话模型，带图片的请求用识图模型，发一次上游请求。
 * @param {object} data 扩展提交的 { content, system, maxTokens, jsonMode, noThinking }
 * @param {object} [deps] 测试注入：fetchImpl / env / configFile / envFile / timeoutMs
 * @returns {Promise<{ok: true, status: number, body: string} | {ok: false, error: {code: string, message: string, detail?: string}}>}
 */
export async function runTranslateChat(data, deps = {}) {
  const v = validateTranslateChatInput(data)
  if (!v.ok) return { ok: false, error: { code: 'BAD_REQUEST', message: v.error } }
  const {
    fetchImpl = fetch,
    env = process.env,
    configFile = API_CONFIG_FILE,
    envFile = ENV_FILE,
    timeoutMs = v.value.timeoutMs,
  } = deps

  const hasImage = Array.isArray(v.value.content) && v.value.content.some(part => part.type === 'image_url')
  const usesVisionModel = v.value.vision === true || hasImage
  const configPage = usesVisionModel ? '识图' : '对话'
  const configLabel = usesVisionModel ? '识图模型' : '对话模型'
  const effective = usesVisionModel
    ? resolveVisionConfig(env, configFile, envFile).effective
    : resolveApiConfig(env, configFile, envFile)
  if (!effective.apiBase || !effective.apiKey) {
    return { ok: false, error: { code: 'NOT_CONFIGURED', message: `尚未配置${configLabel}。请在侧栏「⋯ → 模型配置」的「${configPage}」页填写地址与 Key` } }
  }
  const target = chatCompletionsUrl(effective.apiBase)
  const payload = buildChatBody({ model: effective.model, ...v.value, system: translationSystem(v.value) })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetchImpl(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + effective.apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    let body = ''
    try { body = await resp.text() } catch (e) {
      return { ok: false, error: classifyNodeFetchError(e, target, configPage) }
    }
    return { ok: true, status: Number(resp.status) || 0, body }
  } catch (e) {
    return { ok: false, error: classifyNodeFetchError(e, target, configPage) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 工具箱状态需要的非敏感信息：配没配、用哪个模型。不含地址与 Key。
 * configured / model 对应纯文字翻译实际用的对话模型；识图模型另报。
 */
export function translateStatus(env = process.env, configFile = API_CONFIG_FILE, envFile = ENV_FILE) {
  const chat = resolveApiConfig(env, configFile, envFile)
  const effective = resolveVisionConfig(env, configFile, envFile).effective
  const configured = !!(chat.apiBase && chat.apiKey)
  return {
    configured,
    model: chat.model || '',
    baseModel: chat.model || '',
    visionConfigured: !!(effective.apiBase && effective.apiKey),
    visionModel: effective.model || '',
    syncError: configured ? '' : '尚未配置对话模型',
  }
}
