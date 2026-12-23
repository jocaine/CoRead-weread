import { resolveApiConfig } from '../../lib/api-config.js'
import { isFatalConfigError } from '../../lib/error-classify.js'

// 同一批测试共用一把钥匙。服务已拒绝余额或授权时，剩余样例在本机直接结束。
let stopped

// 是否深度思考由各条代读流程决定，和主程序一致。测试只记调用量和成品，不保存思考内容。
export function evaluationModel() {
  const { apiKey, apiBase, model } = resolveApiConfig()
  if (!apiKey || new URL(apiBase).origin !== 'https://api.deepseek.com' || model !== 'deepseek-v4-flash')
    throw Error('本组实测需要配置 DeepSeek V4 Flash')
  const calls = []
  async function complete({ kind, system, messages, thinking, maxTokens, tools, toolChoice, returnMessage }) {
    if (stopped) throw stopped
    const start = Date.now()
    const response = await fetch(apiBase + '/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(120000), redirect: 'error',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, temperature: 0, max_tokens: maxTokens,
        thinking: { type: thinking ? 'enabled' : 'disabled' },
        ...(tools?.length ? { tools, tool_choice: toolChoice || 'auto' } : { tool_choice: 'none' }),
        messages: [{ role: 'system', content: system }, ...messages] }),
    })
    if (!response.ok) {
      const error = Object.assign(Error('模型请求失败 ' + response.status), { status: response.status })
      if (isFatalConfigError(error)) stopped = error
      throw error
    }
    const { choices, usage } = await response.json()
    calls.push({ kind, ms: Date.now() - start, prompt: usage.prompt_tokens, completion: usage.completion_tokens,
      cached: usage.prompt_cache_hit_tokens || 0 })
    if (choices[0].finish_reason === 'length') throw Error(kind + ' 输出不完整')
    return returnMessage ? choices[0].message : choices[0].message.content
  }
  const result = value => {
    const sum = key => calls.reduce((n, call) => n + call[key], 0)
    return { output: JSON.stringify(value), metadata: { model, calls },
      tokenUsage: { prompt: sum('prompt'), completion: sum('completion'), total: sum('prompt') + sum('completion') } }
  }
  return { complete, result }
}
