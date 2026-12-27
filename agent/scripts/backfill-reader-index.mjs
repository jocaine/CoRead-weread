#!/usr/bin/env node
/**
 * 把已有会意节点逐个补进读者库。默认只核对有多少节点没做，不调用模型也不写文件。
 *
 *   node agent/scripts/backfill-reader-index.mjs
 *   node agent/scripts/backfill-reader-index.mjs --apply --model opencode-go/glm-5.3
 *   node agent/scripts/backfill-reader-index.mjs --apply --node n_d_1 --index test/scratch/sample.json
 *
 * 模型调用走本机 OpenCode Console 的登录态：读它的 CLI 打印的短期访问令牌，
 * 再把请求发到它的 Anthropic 兼容推理入口。不读取、也不使用 CoRead 自己的模型配置。
 *
 * 每完成一个节点就原子写回一次索引，所以中途断了再次运行会跳过已完成的节点。
 * 一个节点失败不会挡住别的节点；失败节点不会写成空结果，收尾会列出以便重跑。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DATA_BACKUPS_DIR, GRAPH_FILE, READER_INDEX_FILE } from '../lib/paths.js'
import {
  READER_ASPECTS,
  deriveReaderMaterials,
  emptyReaderIndex,
  readReaderIndex,
  replaceReaderNode,
  writeReaderIndex,
  collectNodeExcerpts,
} from '../lib/reader-index.js'

const DEFAULT_MODEL = 'opencode-go/glm-5.3'
const DEFAULT_BASE_URL = 'https://opencode.ai/inference/anthropic'
const DEFAULT_MAX_TOKENS = 4096
const MAX_TOKENS_CEILING = 16384
const DEFAULT_ATTEMPTS = 5
const DEFAULT_TIMEOUT_MS = 180_000

export class OpenCodeApiError extends Error {
  constructor(message, { status, retryable = false, retryAfterMs, code } = {}) {
    super(message)
    this.name = 'OpenCodeApiError'
    this.status = status
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
    this.code = code
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export { collectNodeExcerpts }

export function emptyAspects() {
  return Object.fromEntries(READER_ASPECTS.map(aspect => [aspect.id, []]))
}

/** 默认从本机安装的 opencode-console 取令牌；也可用环境变量显式给令牌或指定 CLI。 */
export function openCodeConsoleCli() {
  if (process.env.OPENCODE_CONSOLE_CLI) return process.env.OPENCODE_CONSOLE_CLI
  const exe = process.platform === 'win32' ? 'opencode-console.exe' : 'opencode-console'
  const local = path.join(os.homedir(), '.local', 'share', 'opencode-console', 'cli', exe)
  return fs.existsSync(local) ? local : exe
}

export function readOpenCodeToken({ cli = openCodeConsoleCli(), env = process.env, spawn = spawnSync } = {}) {
  if (env.OPENCODE_CONSOLE_TOKEN) return env.OPENCODE_CONSOLE_TOKEN
  const result = spawn(cli, ['token', '--json'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
  if (result.error) throw new OpenCodeApiError(`无法运行 OpenCode Console 的令牌命令（${cli}）：${result.error.message}`)
  if (result.status !== 0) {
    throw new OpenCodeApiError(`OpenCode Console 的令牌命令失败（退出码 ${result.status}）：${(result.stderr || result.stdout || '').trim().slice(0, 300)}`)
  }
  let parsed
  try { parsed = JSON.parse(result.stdout) } catch {
    throw new OpenCodeApiError('OpenCode Console 的令牌命令没有返回 JSON')
  }
  const token = typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : ''
  if (!token) throw new OpenCodeApiError('OpenCode Console 没有可用的访问令牌，请先确认本机已登录')
  return token
}

function createTokenSource(options = {}) {
  let cached = ''
  return {
    async get() {
      if (!cached) cached = readOpenCodeToken(options)
      return cached
    },
    invalidate() { cached = '' },
  }
}

function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 120_000)) : undefined
}

/**
 * 生成 deriveReaderMaterials 需要的 callLLM：发一次 Anthropic 兼容请求，返回正文文本。
 * 失败时抛出带 retryable 标记的 OpenCodeApiError，让外层按错误类型决定是否重试。
 */
export function createOpenCodeCallLLM({
  model = DEFAULT_MODEL,
  baseUrl = DEFAULT_BASE_URL,
  tokenSource = createTokenSource(),
  fetchImpl = fetch,
  sessionId = randomUUID(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onUsage,
  headers: extraHeaders,
} = {}) {
  let refreshedForAuth = false
  return async function callLLM(prompt, maxTokens) {
    const token = await tokenSource.get()
    let response
    try {
      response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': token,
          'anthropic-version': '2023-06-01',
          'x-opencode-plugin': 'opencode-console/0.1.18',
          'x-opencode-session': sessionId,
          ...(extraHeaders || {}),
        },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          thinking: { type: 'disabled' },
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? `请求超过 ${timeoutMs} ms` : (error?.cause?.message || error?.message || String(error))
      throw new OpenCodeApiError(`调用 OpenCode 失败：${reason}`, { retryable: true, code: 'network' })
    }

    const raw = await response.text()
    let payload
    try { payload = raw ? JSON.parse(raw) : undefined } catch { payload = undefined }
    if (!response.ok) {
      const detail = payload?.error?.message || payload?.message || raw.slice(0, 300) || response.statusText
      if (response.status === 401 && !refreshedForAuth) {
        refreshedForAuth = true
        tokenSource.invalidate?.()
        throw new OpenCodeApiError(`OpenCode 登录态失效：${detail}`, { status: 401, retryable: true, code: 'auth' })
      }
      throw new OpenCodeApiError(`OpenCode 返回 HTTP ${response.status}：${detail}`, {
        status: response.status,
        retryable: response.status === 401 || response.status === 408 || response.status === 429 || response.status >= 500,
        retryAfterMs: retryAfterMs(response.headers),
      })
    }
    if (!payload || !Array.isArray(payload.content)) {
      throw new OpenCodeApiError('OpenCode 返回了无法识别的响应体', { retryable: true, code: 'bad-response' })
    }
    const usage = payload.usage || {}
    onUsage?.({
      input: Number(usage.input_tokens) || 0,
      output: Number(usage.output_tokens) || 0,
      cacheRead: Number(usage.cache_read_input_tokens) || 0,
      cacheWrite: Number(usage.cache_creation_input_tokens) || 0,
      listCost: Number(usage.opencode?.list_cost) || 0,
      billingSource: usage.opencode?.billing_source,
    })
    const text = payload.content.filter(block => block?.type === 'text').map(block => block.text || '').join('').trim()
    if (payload.stop_reason === 'max_tokens') {
      throw new OpenCodeApiError('模型输出达到 max_tokens 上限，内容可能不完整', { retryable: false, code: 'truncated' })
    }
    if (!text) throw new OpenCodeApiError('模型没有返回正文文本', { retryable: true, code: 'empty-output' })
    return text
  }
}

function errorIsRetryable(error) {
  if (error instanceof OpenCodeApiError) return error.retryable
  // 模型返回了不完整或不是 JSON 的正文：重新生成一次，不把临时性输出问题写进读者库。
  return true
}

function describeError(error) {
  return String(error?.message || error).replace(/\s+/g, ' ').slice(0, 500)
}

/**
 * 对一个节点生成材料；截断时提高输出上限，普通错误按退避重试。
 * 所有重试都失败会抛出最后一次错误，由调用方决定跳过还是中止。
 */
export async function deriveNodeMaterials(node, {
  callLLM,
  maxTokens = DEFAULT_MAX_TOKENS,
  attempts = DEFAULT_ATTEMPTS,
  baseDelayMs = 1500,
  onRetry,
} = {}) {
  const excerpts = collectNodeExcerpts(node)
  if (!excerpts.length) return { aspects: emptyAspects(), calls: 0 }
  let limit = maxTokens
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const aspects = await deriveReaderMaterials(excerpts, { callLLM, maxTokens: limit })
      return { aspects, calls: attempt }
    } catch (error) {
      lastError = error
      if (attempt >= attempts) break
      const truncated = error?.code === 'truncated'
      if (truncated) {
        if (limit >= MAX_TOKENS_CEILING) break
        limit = Math.min(limit * 2, MAX_TOKENS_CEILING)
        onRetry?.({ attempt, error, nextMaxTokens: limit })
        continue
      }
      if (!errorIsRetryable(error)) break
      const delay = error?.retryAfterMs ?? Math.min(baseDelayMs * (2 ** (attempt - 1)), 30_000)
      onRetry?.({ attempt, error, delayMs: delay })
      await sleep(delay + Math.floor(Math.random() * 400))
    }
  }
  throw lastError
}

function parseArgs(argv) {
  const options = {
    apply: false, indexFile: READER_INDEX_FILE, graphFile: GRAPH_FILE,
    model: DEFAULT_MODEL, baseUrl: DEFAULT_BASE_URL, nodeIds: [], limit: Infinity,
    concurrency: 3, force: false, maxTokens: DEFAULT_MAX_TOKENS, attempts: DEFAULT_ATTEMPTS,
  }
  const args = [...argv]
  const value = flag => {
    const next = args.shift()
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} 需要一个值`)
    return next
  }
  while (args.length) {
    const arg = args.shift()
    if (arg === '--apply') options.apply = true
    else if (arg === '--force') options.force = true
    else if (arg === '--index') options.indexFile = path.resolve(value(arg))
    else if (arg === '--graph') options.graphFile = path.resolve(value(arg))
    else if (arg === '--model') options.model = value(arg)
    else if (arg === '--base-url') options.baseUrl = value(arg)
    else if (arg === '--node') options.nodeIds.push(value(arg))
    else if (arg === '--limit') {
      const n = Number(value(arg))
      if (!Number.isInteger(n) || n <= 0) throw new Error('--limit 必须是正整数')
      options.limit = n
    } else if (arg === '--concurrency') {
      const n = Number(value(arg))
      if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('--concurrency 必须是 1 到 16 的整数')
      options.concurrency = n
    } else if (arg === '--max-tokens') {
      const n = Number(value(arg))
      if (!Number.isInteger(n) || n < 256) throw new Error('--max-tokens 必须是不小于 256 的整数')
      options.maxTokens = n
    } else if (arg === '--attempts') {
      const n = Number(value(arg))
      if (!Number.isInteger(n) || n < 1) throw new Error('--attempts 必须是正整数')
      options.attempts = n
    } else throw new Error(`未识别的参数 ${arg}`)
  }
  return options
}

function loadGraph(file) {
  const graph = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(graph?.nodes)) throw new Error(`会意图结构不完整：${file}`)
  return graph
}

function backupIndex(file, backupDir = DATA_BACKUPS_DIR) {
  if (!fs.existsSync(file)) return undefined
  fs.mkdirSync(backupDir, { recursive: true })
  const backup = path.join(backupDir, `reader-index-before-backfill-${Date.now()}.json`)
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL)
  return backup
}

const aspectCounts = aspects => Object.fromEntries(READER_ASPECTS.map(aspect => [aspect.id, aspects?.[aspect.id]?.length || 0]))
const totalEntries = aspects => READER_ASPECTS.reduce((sum, aspect) => sum + (aspects?.[aspect.id]?.length || 0), 0)

/**
 * 可按 nodeIds 只做一部分节点；默认把所有「不在索引里」的节点补上，--force 则全部重做。
 */
export async function backfillReaderIndex({
  graphFile = GRAPH_FILE,
  indexFile = READER_INDEX_FILE,
  apply = false,
  model = DEFAULT_MODEL,
  baseUrl = DEFAULT_BASE_URL,
  nodeIds = [],
  limit = Infinity,
  concurrency = 3,
  force = false,
  maxTokens = DEFAULT_MAX_TOKENS,
  attempts = DEFAULT_ATTEMPTS,
  backupDir = DATA_BACKUPS_DIR,
  callLLM,
  log = () => {},
  onProgress = () => {},
} = {}) {
  const graph = loadGraph(graphFile)
  let index = fs.existsSync(indexFile) ? readReaderIndex(indexFile) : emptyReaderIndex()
  // 节点在索引里就算做过：模型可以合法地认为九个方面都没有足够依据，那也是一个完成结果。
  const existing = new Set(force ? [] : index.nodes.map(node => node.nodeId))
  const requested = new Set(nodeIds)
  const known = new Set(graph.nodes.map(node => node.id))
  const missingNodes = [...requested].filter(id => !known.has(id))
  if (missingNodes.length) throw new Error(`会意图里找不到节点：${missingNodes.join(', ')}`)
  const candidates = graph.nodes.filter(node => !requested.size || requested.has(node.id))
  const pending = candidates.filter(node => !existing.has(node.id)).slice(0, Number.isFinite(limit) ? limit : undefined)
  const summary = {
    mode: apply ? 'apply' : 'check', model, graphFile, indexFile,
    totalGraphNodes: graph.nodes.length, existing: candidates.length - candidates.filter(node => !existing.has(node.id)).length,
    pending: pending.length, succeeded: 0, failed: 0, skippedEmptyInput: 0, entries: 0, materialsByAspect: Object.fromEntries(READER_ASPECTS.map(a => [a.id, 0])),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, listCost: 0 },
  }
  if (!apply) return { ...summary, nodeIds: pending.map(node => node.id) }
  if (!pending.length) return { ...summary, done: true, failedNodes: [] }

  const backup = backupIndex(indexFile, backupDir)
  const usage = summary.usage
  let activeCallLLM = callLLM
  if (!activeCallLLM) {
    const tokenSource = createTokenSource()
    activeCallLLM = createOpenCodeCallLLM({
      model, baseUrl, tokenSource,
      onUsage: item => {
        usage.input += item.input
        usage.output += item.output
        usage.cacheRead += item.cacheRead
        usage.cacheWrite += item.cacheWrite
        usage.listCost += item.listCost
      },
    })
  }

  const failedNodes = []
  let cursor = 0
  let finished = 0
  async function worker() {
    while (cursor < pending.length) {
      const node = pending[cursor++]
      const startedAt = Date.now()
      try {
        const excerpts = collectNodeExcerpts(node)
        let result
        if (!excerpts.length) {
          result = { aspects: emptyAspects(), calls: 0 }
          summary.skippedEmptyInput++
        } else {
          result = await deriveNodeMaterials(node, {
            callLLM: activeCallLLM, maxTokens, attempts,
            onRetry: info => log({ nodeId: node.id, retry: info.attempt, error: describeError(info.error), ...(info.nextMaxTokens ? { nextMaxTokens: info.nextMaxTokens } : { delayMs: info.delayMs }) }),
          })
        }
        index = replaceReaderNode(index, { nodeId: node.id, closedAt: node.closedAt, closedAtEstimated: node.closedAtEstimated === true, aspects: result.aspects })
        index = writeReaderIndex(index, indexFile)
        summary.succeeded++
        summary.entries += totalEntries(result.aspects)
        for (const aspect of READER_ASPECTS) summary.materialsByAspect[aspect.id] += result.aspects[aspect.id].length
        finished++
        const line = {
          progress: `${finished}/${pending.length}`, nodeId: node.id, ok: true,
          excerpts: excerpts.length, calls: result.calls, entries: totalEntries(result.aspects),
          aspects: aspectCounts(result.aspects), ms: Date.now() - startedAt,
        }
        log(line)
        onProgress(line)
      } catch (error) {
        finished++
        summary.failed++
        const failure = { nodeId: node.id, ok: false, error: describeError(error), status: error?.status, code: error?.code, ms: Date.now() - startedAt }
        failedNodes.push(failure)
        log({ progress: `${finished}/${pending.length}`, ...failure })
        onProgress(failure)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()))
  return { ...summary, done: failedNodes.length === 0, backup, failedNodes }
}

function isMain() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
}

if (isMain()) {
  const options = parseArgs(process.argv.slice(2))
  const log = line => process.stdout.write(JSON.stringify(line) + '\n')
  try {
    const result = await backfillReaderIndex({ ...options, log })
    if (!options.apply) {
      console.log(JSON.stringify({ ...result, nodeIds: undefined, note: '仅核对，未调用模型、未写文件；加 --apply 才会生成并写入' }, null, 2))
    } else {
      console.log(JSON.stringify({ done: result.done, result: { ...result, failedNodes: result.failedNodes.length ? result.failedNodes : undefined } }, null, 2))
    }
    if (options.apply && !result.done) process.exitCode = 1
  } catch (error) {
    console.error(`读者库回填失败：${describeError(error)}`)
    process.exitCode = 1
  }
}
