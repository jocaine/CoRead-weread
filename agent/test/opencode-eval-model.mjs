// 视频推荐提示词评测用的 OpenCode Console 模型适配器。
// 只走本机 opencode-console 的登录态和 opencode-go 的 DeepSeek V4.1 Flash，不读取 CoRead 自己的 DeepSeek key。
import { randomUUID } from 'node:crypto'
import { readOpenCodeToken } from '../scripts/backfill-reader-index.mjs'

export const OPEN_CODE_MODEL = 'opencode-go/deepseek-v4.1-flash'
const BASE_URL = 'https://opencode.ai/inference/anthropic'
const PLUGIN = 'opencode-console/0.1.18'

// investigateReader 发的是 OpenAI 风格的 messages（带 tool_calls / tool 角色）。
// Anthropic 的 messages 接口需要把工具请求放进 assistant 的 tool_use 块、把工具回传放进 user 的 tool_result 块。
export function toAnthropicMessages(messages) {
  const out = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      const blocks = []
      if (message.content) blocks.push({ type: 'text', text: String(message.content) })
      for (const call of message.tool_calls || []) {
        let input = {}
        try { input = typeof call.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : (call.function?.arguments || {}) } catch { input = {} }
        blocks.push({ type: 'tool_use', id: call.id, name: call.function?.name, input })
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks })
    } else if (message.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: message.tool_call_id, content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content) }
      const previous = out.at(-1)
      if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content.every(block => block.type === 'tool_result')) previous.content.push(block)
      else out.push({ role: 'user', content: [block] })
    } else if (message.role === 'user') {
      const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
      if (Array.isArray(content) && content.length) out.push({ role: 'user', content })
    } else if (message.role !== 'system') {
      out.push({ role: 'user', content: [{ type: 'text', text: String(message.content ?? '') }] })
    }
  }
  return out
}

function toAnthropicTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined
  return tools.map(tool => {
    const fn = tool.function || tool
    return { name: fn.name, description: fn.description || '', input_schema: fn.parameters || fn.input_schema || { type: 'object', properties: {} } }
  })
}

export function createOpenCodeComplete({ model = OPEN_CODE_MODEL, baseUrl = BASE_URL, maxTokens = 8192, timeoutMs = 120000, fetchImpl = fetch, onUsage } = {}) {
  const sessionId = randomUUID()
  let token = ''
  async function send(body, signal) {
    const started = Date.now()
    const response = await fetchImpl(baseUrl.replace(/\/$/, '') + '/v1/messages', {
      method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        'x-api-key': token || (token = readOpenCodeToken()),
        'anthropic-version': '2023-06-01',
        'x-opencode-plugin': PLUGIN,
        'x-opencode-session': sessionId,
      },
      body: JSON.stringify(body),
    })
    const raw = await response.text()
    let data
    try { data = raw ? JSON.parse(raw) : undefined } catch { data = undefined }
    const ms = Date.now() - started
    if (!response.ok) return { ok: false, status: response.status, detail: data?.error?.message || data?.message || raw.slice(0, 300) || response.statusText }
    if (!data || !Array.isArray(data.content)) throw Error('OpenCode 返回了无法识别的响应体')
    const usage = data.usage || {}
    onUsage?.({ input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0,
      hit: Number(usage.cache_read_input_tokens) || 0, cacheCreation: Number(usage.cache_creation_input_tokens) || 0, ms })
    return { ok: true, data }
  }

  return async function complete({ system, messages, tools, toolChoice, signal } = {}) {
    const body = {
      model, max_tokens: maxTokens, thinking: { type: 'disabled' },
      system, messages: toAnthropicMessages(messages),
    }
    const anthropicTools = toAnthropicTools(tools)
    if (anthropicTools?.length) {
      body.tools = anthropicTools
      if (toolChoice === 'none') body.tool_choice = { type: 'none' }
      else if (toolChoice === 'required' || toolChoice === 'any') body.tool_choice = { type: 'any' }
      else body.tool_choice = { type: 'auto' }
    }
    let result = await send(body, signal)
    if (!result.ok && result.status === 401) {
      token = ''
      result = await send(body, signal)
    }
    if (!result.ok) throw Error('OpenCode 返回 HTTP ' + result.status + '：' + result.detail)
    const { data } = result
    if (data.stop_reason === 'max_tokens') throw Error('模型输出被截断，未采用不完整结果')
    let text = ''
    let reasoning = ''
    const toolCalls = []
    for (const block of data.content) {
      if (block?.type === 'text') text += block.text || ''
      else if (block?.type === 'thinking') reasoning += block.thinking || ''
      else if (block?.type === 'tool_use') toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } })
    }
    if (!text.trim() && !toolCalls.length) throw Error('模型没有返回正文文本或工具调用')
    return { role: 'assistant', content: text.trim(), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }
  }
}
