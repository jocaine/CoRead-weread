/**
 * 翻译/识图：后台发给模型用的请求地址与请求体（后台专用，2026-12-27 从共享模块搬回）。
 * 前端只把内容 POST 给 /translate/chat，不再自己拼模型请求。
 */

export function normalizeApiBase(base) {
  return String(base ?? '').trim().replace(/\/+$/, '')
}

export function chatCompletionsUrl(apiBase) {
  return normalizeApiBase(apiBase) + '/chat/completions'
}

/**
 * 组一次 chat/completions 的请求体。
 * jsonMode → response_format=json_object；noThinking → thinking={"type":"disabled"}。
 * 不认 thinking 字段的上游会让请求 400，调用方会去掉这个字段重发一次。
 */
export function buildChatBody({
  model, content, system = '', maxTokens = 8192, temperature = 0.2, jsonMode = true, noThinking = true,
}) {
  const messages = []
  const sys = String(system ?? '').trim()
  if (sys) messages.push({ role: 'system', content: sys })
  messages.push({ role: 'user', content })

  const body = {
    model,
    temperature,
    max_tokens: maxTokens,
    messages,
  }
  if (jsonMode) body.response_format = { type: 'json_object' }
  if (noThinking) body.thinking = { type: 'disabled' }
  return body
}
