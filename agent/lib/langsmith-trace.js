/**
 * LangSmith 开发期追踪（2026-12-21）
 *
 * 目标：开一个开关，就能在 LangSmith 网页里看到 CoRead 真实运行时每次模型调用的完整
 * system + messages（即 AI 写的提示词和注入的材料）以及模型返回；平时关着，不发任何数据。
 *
 * 怎么接的：
 *   1. 当前程序的模型调用都走全局 fetch 的 /chat/completions，且 CoRead 只传 URL + init.body；
 *      这里在原 fetch 外面包一层，不改任何调用点，也不依赖某家模型 SDK。普通 JSON 和 SSE 流式
 *      响应都能记；请求头（Authorization / API Key）不记。
 *   2. 每次调用建一条 LangSmith run（run_type=llm，OpenAI messages 格式，带 ls_provider /
 *      ls_model_name 与 usage_metadata）；如果当前已经有 LangGraph/LangChain 的父 run（自动追踪
 *      生效时），就用 parent.createChild 挂到它下面，网页里能看到“图节点 → 模型调用”的层级。
 *   3. 开关和参数复用 data/config/env：LANGSMITH_TRACING=true、LANGSMITH_API_KEY=...。目的地二选一：
 *      Agent 型工作区用 LANGSMITH_AGENT_ID + LANGSMITH_AGENT_ENVIRONMENT（如 coread / local）；
 *      项目型工作区用 LANGSMITH_PROJECT（默认 coread-dev）。两者不能同时生效。可用 LANGSMITH_ENDPOINT
 *      指定区域/自建地址（当前用户配置为 AWS 区域 + Agent 型）。只有显式写 LANGSMITH_TRACING=true
 *      且拿得到 key 才会启用；缺 key/寻址不完整时只打一行提示，不影响主程序。
 *
 * 隐私：开启后提示词和返回**会上传到 LangSmith 云端**（或你配置的自建地址），里面可能含阅读原文、
 * 用户提问和画像。默认关闭；排查完请在配置里设为 false 并重启，或在 LangSmith 里删除项目数据。
 * 网络失败/服务端异常全部吞掉，不重试、不阻塞回答；开追踪不能把聊天拖挂。
 */
import { Client, RunTree } from 'langsmith'
import { getCurrentRunTree } from 'langsmith/traceable'
import { readEnvFile } from './api-config.js'
import { ENV_FILE } from './paths.js'

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on'])
const DEFAULT_ENDPOINT = 'https://api.smith.langchain.com'
const DEFAULT_PROJECT = 'coread-dev'

function firstNonEmpty(env, fileEnv, names) {
  for (const name of names) {
    const fromProcess = env?.[name]
    if (fromProcess !== undefined && String(fromProcess).trim() !== '') return String(fromProcess).trim()
    const fromFile = fileEnv?.[name]
    if (fromFile !== undefined && String(fromFile).trim() !== '') return String(fromFile).trim()
  }
  return ''
}

/**
 * 解析 LangSmith 配置。优先级：进程环境变量 > data/config/env 文件 > 默认值。
 * 只有显式开启且配置了 key 才 enabled。
 * @returns {{enabled: boolean, requested: boolean, reason: string, apiKey: string, project: string, endpoint: string}}
 */
export function resolveLangSmithConfig(env = process.env, envFile = ENV_FILE) {
  let fileEnv = {}
  try { fileEnv = readEnvFile(envFile) } catch {}
  const flagRaw = firstNonEmpty(env, fileEnv, ['LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGSMITH_TRACING_V2'])
  const requested = TRUE_VALUES.has(flagRaw.toLowerCase())
  const apiKey = firstNonEmpty(env, fileEnv, ['LANGSMITH_API_KEY', 'LANGCHAIN_API_KEY'])
  const agentId = firstNonEmpty(env, fileEnv, ['LANGSMITH_AGENT_ID'])
  const agentEnvironmentRaw = firstNonEmpty(env, fileEnv, ['LANGSMITH_AGENT_ENVIRONMENT'])
  const agentEnvironment = agentEnvironmentRaw.toLowerCase()
  const endpoint = firstNonEmpty(env, fileEnv, ['LANGSMITH_ENDPOINT', 'LANGCHAIN_ENDPOINT', 'LANGCHAIN_BASE_URL']) || DEFAULT_ENDPOINT
  // Agent 型工作区：用 LANGSMITH_AGENT_ID + LANGSMITH_AGENT_ENVIRONMENT 定位；
  // 这时不能同时带项目名（SDK 会报冲突 / 把记录送错地方）。
  const addressing = (agentId || agentEnvironment) ? 'agent' : 'project'
  const project = addressing === 'project' ? (firstNonEmpty(env, fileEnv, ['LANGSMITH_PROJECT', 'LANGCHAIN_PROJECT']) || DEFAULT_PROJECT) : ''
  let reason = ''
  if (!requested) reason = 'off'
  else if (!apiKey) reason = 'missing-key'
  else if (addressing === 'agent' && (!agentId || !agentEnvironment)) reason = 'incomplete-agent'
  else if (addressing === 'agent' && !/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(agentId)) reason = 'invalid-agent-id'
  else if (addressing === 'agent' && !['local', 'development', 'staging', 'production'].includes(agentEnvironment)) reason = 'invalid-agent-environment'
  const enabled = reason === ''
  return { enabled, requested, reason, apiKey, addressing, agentId, agentEnvironment, project, endpoint }
}

export function providerOfModel(model) {
  const m = String(model || '').toLowerCase()
  if (m.includes('deepseek')) return 'deepseek'
  if (m.startsWith('claude') || m.includes('anthropic')) return 'anthropic'
  if (m.startsWith('gemini') || m.includes('google')) return 'google_vertexai'
  if (m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.includes('openai')) return 'openai'
  return 'custom'
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input = usage.prompt_tokens ?? usage.input_tokens
  const output = usage.completion_tokens ?? usage.output_tokens
  const total = usage.total_tokens ?? ((Number.isFinite(input) && Number.isFinite(output)) ? input + output : undefined)
  const out = {}
  if (Number.isFinite(input)) out.input_tokens = input
  if (Number.isFinite(output)) out.output_tokens = output
  if (Number.isFinite(total)) out.total_tokens = total
  const cacheRead = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_token_details?.cache_read
  if (Number.isFinite(cacheRead)) out.input_token_details = { cache_read: cacheRead }
  return Object.keys(out).length ? out : null
}

function messageOutputs(message, usage) {
  const msg = message && typeof message === 'object' ? message : {}
  const assistant = { role: 'assistant', content: typeof msg.content === 'string' ? msg.content : '' }
  if (msg.reasoning_content) assistant.reasoning_content = String(msg.reasoning_content)
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) assistant.tool_calls = msg.tool_calls
  return { messages: [assistant], ...(normalizeUsage(usage) ? { usage_metadata: normalizeUsage(usage) } : {}) }
}

/** 把非流式 /chat/completions 的 JSON 响应整理成 LangSmith 认识的 LLM 输出。 */
export function outputsFromJsonResponse(raw) {
  let data = null
  try { data = JSON.parse(String(raw)) } catch {}
  if (!data || typeof data !== 'object') return { outputs: { raw: String(raw).slice(0, 20000) }, error: '', status: 0 }
  const msg = data.choices?.[0]?.message
  if (msg && typeof msg === 'object') {
    return { outputs: messageOutputs(msg, data.usage), error: '', status: 0, finishReason: data.choices?.[0]?.finish_reason || '' }
  }
  return { outputs: { raw: String(raw).slice(0, 20000) }, error: data.error?.message || '', status: 0 }
}

/**
 * 解析 OpenAI 兼容的 SSE 流（DeepSeek 同款）。只重建正文、思考、工具调用参数与 usage；
 * 不认识的行忽略，不影响调用方。
 */
export function parseSseForTrace(raw) {
  let content = '', reasoning = '', usage = null, finishReason = ''
  const calls = []
  for (const line of String(raw).split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith('data:')) continue
    const payload = s.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let parsed
    try { parsed = JSON.parse(payload) } catch { continue }
    if (parsed.usage) usage = parsed.usage
    const choice = parsed.choices?.[0]
    if (!choice) continue
    if (choice.finish_reason) finishReason = choice.finish_reason
    const delta = choice.delta || {}
    if (typeof delta.content === 'string') content += delta.content
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : calls.length
        if (!calls[idx]) calls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } }
        if (tc.id) calls[idx].id = tc.id
        if (tc.type) calls[idx].type = tc.type
        if (tc.function?.name) calls[idx].function.name += tc.function.name
        if (typeof tc.function?.arguments === 'string') calls[idx].function.arguments += tc.function.arguments
      }
    }
  }
  const assistant = { role: 'assistant', content }
  if (reasoning) assistant.reasoning_content = reasoning
  const toolCalls = calls.filter(Boolean)
  if (toolCalls.length) assistant.tool_calls = toolCalls
  const u = normalizeUsage(usage)
  return { messages: [assistant], ...(u ? { usage_metadata: u } : {}), ...(finishReason ? { finish_reason: finishReason } : {}) }
}

function chatRequestOf(input, init) {
  let url = ''
  try {
    if (typeof input === 'string') url = input
    else if (input instanceof URL) url = input.href
    else if (input && typeof input === 'object' && typeof input.url === 'string') url = input.url
  } catch {}
  if (!url || !/\/chat\/completions(?:[?#]|$)/.test(url)) return null
  if (String(init?.method || 'GET').toUpperCase() !== 'POST') return null
  if (typeof init?.body !== 'string') return null
  let request = null
  try { request = JSON.parse(init.body) } catch { return null }
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) return null
  return { url, request }
}

/**
 * 造一个包了追踪的 fetch。导出出来是为了能用本地假 LangSmith 服务做端到端测试。
 * @param {{apiKey:string,project:string,endpoint:string}} config
 * @param {{baseFetch?:Function, getParent?:Function, client?:object, RunTreeClass?:Function, track?:Function, useStreamingEvents?:boolean}} deps
 */
export function createLangSmithTracer(config, deps = {}) {
  const baseFetch = deps.baseFetch || globalThis.fetch
  const getParent = deps.getParent || (() => { try { return getCurrentRunTree(true) } catch { return undefined } })
  const RunTreeClass = deps.RunTreeClass || RunTree
  const client = deps.client || new Client({ apiKey: config.apiKey, apiUrl: config.endpoint })
  const pending = new Set()
  const track = (p) => {
    const tracked = Promise.resolve(p).catch(() => {})
    pending.add(tracked)
    tracked.finally(() => pending.delete(tracked))
    return tracked
  }

  const finishRun = (run, state, outputs, errorText) => {
    const done = Promise.resolve(state.posting).then(async () => {
      try {
        await run.end(outputs, errorText || undefined, Date.now(), undefined, errorText ? 'error' : undefined)
        await run.patchRun()
      } catch {}
    })
    track(done)
  }

  const startRun = (url, request) => {
    const model = String(request.model || '')
    const parent = getParent()
    const runConfig = {
      name: `${request.stream ? '流式模型调用' : '模型调用'} · ${model || '未知模型'}`,
      run_type: 'llm',
      client,
      tracingEnabled: true,
      inputs: {
        messages: request.messages,
        ...(Array.isArray(request.tools) && request.tools.length ? { tools: request.tools } : {}),
      },
      metadata: {
        ls_provider: providerOfModel(model),
        ls_model_name: model,
        coread_stream: !!request.stream,
        ...(request.max_tokens !== undefined ? { coread_max_tokens: request.max_tokens } : {}),
        ...(request.temperature !== undefined ? { coread_temperature: request.temperature } : {}),
        ...(request.thinking !== undefined ? { coread_thinking: request.thinking } : {}),
      },
      tags: ['coread', 'llm'],
    }
    if (config.addressing === 'agent') {
      runConfig.address = { kind: 'AGENT', id: config.agentId, environment: config.agentEnvironment }
    } else {
      runConfig.project_name = config.project
    }
    let run
    try { run = parent ? parent.createChild(runConfig) : new RunTreeClass(runConfig) } catch { return null }
    const posting = Promise.resolve().then(() => run.postRun()).catch(() => {})
    return { run, posting }
  }

  const wrappedFetch = async (input, init) => {
    const parsed = chatRequestOf(input, init)
    if (!parsed) return baseFetch(input, init)
    let state = null
    try { state = startRun(parsed.url, parsed.request) } catch {}
    let resp
    try {
      resp = await baseFetch(input, init)
    } catch (e) {
      if (state) {
        const message = String(e?.message || e)
        finishRun(state.run, state, { error: message }, message)
      }
      throw e
    }
    if (!state || typeof resp?.clone !== 'function') return resp
    try {
      const clone = resp.clone()
      const contentType = String(resp.headers?.get?.('content-type') || '')
      const streaming = contentType.includes('text/event-stream') || parsed.request.stream === true
      track((async () => {
        let raw = ''
        try { raw = await clone.text() } catch (e) {
          finishRun(state.run, state, { error: String(e?.message || e) }, String(e?.message || e))
          return
        }
        if (!resp.ok) {
          const err = `LLM API ${resp.status}`
          const text = String(raw || '').slice(0, 4000)
          finishRun(state.run, state, { error: text, status: resp.status }, err)
          return
        }
        if (streaming || contentType.includes('text/event-stream')) {
          finishRun(state.run, state, parseSseForTrace(raw), '')
          return
        }
        const built = outputsFromJsonResponse(raw)
        finishRun(state.run, state, built.outputs, built.error || '')
      })())
    } catch {}
    return resp
  }

  return {
    client,
    wrappedFetch,
    async waitForIdle() { while (pending.size) await Promise.allSettled([...pending]) },
  }
}

let installed = null
let originalFetchInstalled = null

/**
 * 启动时调用一次：按配置决定是否包全局 fetch，并把 LangSmith 需要的 env 补给 LangGraph/LangChain
 * 自动追踪（编译后的图节点、边会自动出现在同一条 trace 里；模型调用由上面的 fetch 包装挂到当前节点下）。
 * 幂等；返回 { enabled, requested, reason, project, endpoint, apiKeySet }（永不包含 key 本身）。
 */
export function installLangSmithTracing({ env = process.env, envFile = ENV_FILE } = {}) {
  if (installed) return installed
  const config = resolveLangSmithConfig(env, envFile)
  if (!config.enabled) {
    installed = { enabled: false, requested: config.requested, reason: config.reason, addressing: config.addressing, agentId: config.agentId, agentEnvironment: config.agentEnvironment, project: config.project, endpoint: config.endpoint, apiKeySet: !!config.apiKey }
    return installed
  }
  const originalFetch = globalThis.fetch
  const tracer = createLangSmithTracer(config, { baseFetch: originalFetch })
  globalThis.fetch = tracer.wrappedFetch
  originalFetchInstalled = originalFetch
  // 让 LangGraph/LangChain 的自动追踪也生效；这些环境变量只影响本进程，不写回文件。
  process.env.LANGSMITH_TRACING = 'true'
  if (!process.env.LANGSMITH_API_KEY) process.env.LANGSMITH_API_KEY = config.apiKey
  if (!process.env.LANGSMITH_ENDPOINT) process.env.LANGSMITH_ENDPOINT = config.endpoint
  if (!process.env.LANGCHAIN_TRACING_V2) process.env.LANGCHAIN_TRACING_V2 = 'true'
  if (!process.env.LANGCHAIN_ENDPOINT) process.env.LANGCHAIN_ENDPOINT = config.endpoint
  if (config.addressing === 'agent') {
    process.env.LANGSMITH_AGENT_ID = config.agentId
    process.env.LANGSMITH_AGENT_ENVIRONMENT = config.agentEnvironment
    delete process.env.LANGSMITH_PROJECT
    delete process.env.LANGCHAIN_PROJECT
    delete process.env.LANGCHAIN_SESSION
  } else {
    if (!process.env.LANGSMITH_PROJECT) process.env.LANGSMITH_PROJECT = config.project
    if (!process.env.LANGCHAIN_PROJECT) process.env.LANGCHAIN_PROJECT = config.project
    delete process.env.LANGSMITH_AGENT_ID
    delete process.env.LANGSMITH_AGENT_ENVIRONMENT
  }
  installed = { enabled: true, requested: true, reason: '', addressing: config.addressing, agentId: config.agentId, agentEnvironment: config.agentEnvironment, project: config.project, endpoint: config.endpoint, apiKeySet: true, tracer }
  return installed
}

/** 测试/停机清理用：恢复原 fetch，清空已安装状态。 */
export function uninstallLangSmithTracingForTests() {
  if (originalFetchInstalled && globalThis.fetch === installed?.tracer?.wrappedFetch) globalThis.fetch = originalFetchInstalled
  originalFetchInstalled = null
  installed = null
}
