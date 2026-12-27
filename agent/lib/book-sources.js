// 找书（2026-12 用户定调）：内置只保留两个书源——苦瓜书盘（PRESET_SOURCES）与 Z-Library（zlib.js 专用适配器）。
// 书格/古腾堡/全网找书/电子书下载宝库全部撤下；找书面板也不再展示书源管理/自定义入口。
// 下面仍保留自定义书源的解析/校验函数（旧接口与单测在用），但 searchAllSources 只跑上面两个源。
//
// 一个自定义书源长这样（字段说明见 normalizeCustomSource 的校验错误文案）：
//   {
//     "id": "my-source",
//     "label": "我的书源",
//     "search": {
//       "url": "https://example.com/search?q={q}",
//       "charset": "utf-8",
//       "items": "<a[^>]*href=\"(?<pageUrl>[^\"]+)\"[^>]*>(?<title>[^<]+)</a>"
//     },
//     "detail": {
//       "url": "https://example.com{pageUrl}",
//       "items": "<a[^>]*href=\"(?<download>[^\"]+\.epub)\"[^>]*>(?<format>EPUB)</a>"
//     }
//   }
//
// 正则里可用的命名分组：id / title / author / pageUrl / download / format / size。
// 搜索 URL 模板可用 {q}（已 URL 编码）、{q_raw}（原文）、{page}。
// 详情/下载 URL 模板可用 {id}（已编码）、{title}（已编码）、{pageUrl}（原样）、{format}。

import fs from 'fs'
import path from 'path'
import { CONFIG_DIR } from './paths.js'
import { bookMatchRank } from './gutenberg-zh.js'
import { searchZlibBooks } from './zlib.js'
import { publicReadingUrl } from './reading-source.js'
import { writeFileAtomic } from './atomic-write.js'

export const CUSTOM_SOURCES_FILE = path.join(CONFIG_DIR, 'book-sources.json')

// 2026-12 用户定调：内置只保留苦瓜书盘（PRESET_SOURCES）和 Z-Library（专用适配器）；
// 其余书格/古腾堡/全网找书/电子书下载宝库全部撤销，面板也不再展示书源管理文字。
export const BUILTIN_SOURCE_LIST = Object.freeze([])
export const ADAPTER_SOURCE_LIST = Object.freeze([
  Object.freeze({ id: 'zlib', label: 'Z-Library', builtin: true }),
])
// 保留这两个历史内置 id，供自定义书源校验时拒绝撞名（它们已不参与搜索）。
const BUILTIN_IDS = new Set(['shuge', 'gutenberg-zh'])
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/
const MAX_CUSTOM_SOURCES = 40
const MAX_PAGE_BYTES = 3 * 1024 * 1024

export const MAX_IMPORT_BYTES = 300 * 1024 * 1024

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 CoRead/2.0'

function whereOf(index) {
  return '第 ' + (Number(index) + 1) + ' 个书源'
}

function normalizeHeaders(raw, where, field = 'headers') {
  const out = {}
  if (raw == null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error(where + '：' + field + ' 应该是对象')
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9-]{1,40}$/.test(key)) throw Error(where + '：' + field + ' 里有不合法的头名称「' + key + '」')
    if (typeof value !== 'string') throw Error(where + '：' + field + '.' + key + ' 应该是字符串')
    out[key] = value.slice(0, 500)
    if (++count > 20) throw Error(where + '：' + field + ' 太多了（最多 20 个）')
  }
  return out
}

function normalizeCharset(raw, where) {
  const charset = String(raw == null ? 'utf-8' : raw).trim().toLowerCase() || 'utf-8'
  try { new TextDecoder(charset) } catch { throw Error(where + '：不支持 charset「' + charset + '」（可用 utf-8、gbk、gb18030、big5 等）') }
  return charset
}

function normalizeUrlTemplate(raw, where, field, placeholder) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) throw Error(where + '：缺少 ' + field)
  if (!/^https?:\/\//i.test(text) && !/^\{(pageUrl|id)\}/.test(text)) throw Error(where + '：' + field + ' 必须以 http:// 或 https:// 开头')
  if (placeholder && !text.includes(placeholder)) throw Error(where + '：' + field + ' 里需要用 ' + placeholder + ' 占位')
  return text
}

function normalizeItems(raw, where, field) {
  const src = String(raw == null ? '' : raw).trim()
  if (!src) throw Error(where + '：缺少 ' + field + '（正则表达式）')
  try { new RegExp(src, 'g') } catch (e) { throw Error(where + '：' + field + ' 正则写错了（' + e.message + '）') }
  if (field === 'search.items' && !src.includes('(?<title>')) throw Error(where + '：' + field + ' 正则里至少要有 (?<title>…) 命名分组')
  if (field !== 'search.items' && !src.includes('(?<download>') && !src.includes('(?<title>') && !src.includes('(?<pageUrl>')) {
    throw Error(where + '：' + field + ' 正则里至少要有 (?<download>…) 或 (?<title>…) 命名分组')
  }
  return src
}

function normalizeSearch(raw, where) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(where + '：缺少 search')
  const method = String(raw.method || 'GET').trim().toUpperCase()
  if (method !== 'GET' && method !== 'POST') throw Error(where + '：search.method 只能是 GET 或 POST')
  const out = {
    url: normalizeUrlTemplate(raw.url, where, 'search.url'),
    method,
    headers: normalizeHeaders(raw.headers, where, 'search.headers'),
    charset: normalizeCharset(raw.charset, where),
    items: normalizeItems(raw.items, where, 'search.items'),
  }
  if (raw.body != null && String(raw.body) !== '') {
    if (method !== 'POST') throw Error(where + '：只有 POST 书源才需要 search.body')
    out.body = String(raw.body).slice(0, 2000)
  }
  if (!out.url.includes('{q}') && !String(out.body || '').includes('{q}')) {
    throw Error(where + '：search.url（GET）或 search.body（POST）里需要用 {q} 占位')
  }
  if (raw.baseUrl != null && String(raw.baseUrl).trim()) {
    const base = String(raw.baseUrl).trim()
    if (!/^https?:\/\//i.test(base)) throw Error(where + '：search.baseUrl 必须以 http:// 或 https:// 开头')
    out.baseUrl = base
  }
  return out
}

function normalizeDetail(raw, where) {
  if (raw == null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error(where + '：detail 应该是对象')
  return {
    url: normalizeUrlTemplate(raw.url, where, 'detail.url'),
    headers: normalizeHeaders(raw.headers, where, 'detail.headers'),
    charset: normalizeCharset(raw.charset, where),
    items: normalizeItems(raw.items, where, 'detail.items'),
    ...(raw.baseUrl != null && String(raw.baseUrl).trim() ? { baseUrl: String(raw.baseUrl).trim() } : {}),
  }
}

function normalizeDownload(raw, where) {
  if (raw == null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error(where + '：download 应该是对象')
  const out = { headers: normalizeHeaders(raw.headers, where, 'download.headers') }
  if (raw.url != null && String(raw.url).trim()) {
    out.url = normalizeUrlTemplate(raw.url, where, 'download.url')
  }
  if (raw.hosts != null) {
    if (!Array.isArray(raw.hosts)) throw Error(where + '：download.hosts 应该是数组')
    out.hosts = raw.hosts.map(h => String(h || '').trim().toLowerCase()).filter(Boolean).slice(0, 20)
  }
  return out
}

/** 校验并规整一个自定义书源定义；部分字段缺失或写错时抛中文错误（界面直接展示）。 */
export function normalizeCustomSource(raw, index = 0, { requireDownload = true } = {}) {
  const where = whereOf(index)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(where + '：应该是一个对象')
  const id = String(raw.id == null ? '' : raw.id).trim().toLowerCase()
  if (!CUSTOM_ID_RE.test(id)) throw Error(where + '：id 只能用小写字母、数字、-、_，2–32 位')
  if (BUILTIN_IDS.has(id)) throw Error(where + '：id「' + id + '」是内置书源保留的，换一个')
  const label = String(raw.label == null ? '' : raw.label).trim()
  if (!label || label.length > 40) throw Error(where + '：label 要有 1–40 个字')
  const search = normalizeSearch(raw.search, where)
  const detail = normalizeDetail(raw.detail, where)
  const download = normalizeDownload(raw.download, where)
  if (requireDownload && !detail && !download?.url && !search.items.includes('(?<download>')) {
    throw Error(where + '：至少要能拿到下载地址——在 search.items / detail.items 里加 (?<download>…)，或给 download.url（可用 {id}、{title}、{pageUrl}）')
  }
  return {
    id, label, enabled: raw.enabled !== false,
    search, ...(detail ? { detail } : {}), ...(download ? { download } : {}),
  }
}

/** 解析书源文件内容（JSON 文本或已解析对象）：数组或 { sources: [...] }。 */
export function parseCustomSources(input) {
  let data = input
  if (typeof input === 'string') {
    const text = input.trim()
    if (!text) return []
    try { data = JSON.parse(text) } catch (e) { throw Error('不是有效的 JSON：' + e.message) }
  }
  if (data == null) return []
  const list = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray(data.sources) ? data.sources : null)
  if (!list) throw Error('书源文件应该是一个数组，或 { "sources": [...] }')
  if (list.length > MAX_CUSTOM_SOURCES) throw Error('自定义书源最多 ' + MAX_CUSTOM_SOURCES + ' 个')
  const out = []
  const seen = new Set()
  list.forEach((item, index) => {
    const source = normalizeCustomSource(item, index)
    if (seen.has(source.id)) throw Error(whereOf(index) + '：id「' + source.id + '」和前面的书源重复了')
    seen.add(source.id)
    out.push(source)
  })
  return out
}

/** 读 data\\config\\book-sources.json；文件不存在 = 没有自定义书源（正常）。格式不对不抛错，交给调用方提示。 */
export function loadCustomSources({ file = CUSTOM_SOURCES_FILE } = {}) {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return { sources: [], error: '', raw: '', exists: false } }
  try {
    return { sources: parseCustomSources(raw), error: '', raw, exists: true }
  } catch (e) {
    return { sources: [], error: String((e && e.message) || e), raw, exists: true }
  }
}

/** 保存自定义书源（先整体校验，通过才原子替换文件）。空文本 = 清空自定义书源。 */
export function saveCustomSourcesRaw(input, { file = CUSTOM_SOURCES_FILE } = {}) {
  const sources = parseCustomSources(input)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify({ sources }, null, 2) + '\n'
  if (!writeFileAtomic(file, text)) throw Error('写入书源文件失败（data\\config\\book-sources.json）')
  return { sources, raw: text }
}

// ── 内置扩展书源（2026-12）──────────────────────────────────────────────────
// 原则（2026-12 用户定调）：内置只收「能下载电子书文件」的站点，不做在线阅读/视频。
// 下面这些由 CoRead 自己维护，用户直接搜就能拿到书目 + 下载地址/下载页；
// 走和自定义书源完全相同的「搜索页/详情页 + 正则」引擎。站点是公开第三方站点
// （不保证一直可用），下线或不匹配时该源报「没有响应/0 条」，其余源照常出结果。
// 需要临时停用/修改，可在 data\\config\\book-sources.json 写同 id 的定义覆盖预设。
export const PRESET_SOURCES = Object.freeze([
  normalizeCustomSource({
    id: 'kgbook',
    label: '苦瓜书盘',
    search: {
      url: 'https://kgbook.com/e/search/index.php',
      method: 'POST',
      headers: { Referer: 'https://kgbook.com/' },
      // 只按书名 + 作者搜（不能带 booksay 简介：搜「活着」会混进《最后的耍猴人》这类正文提到活着但书名无关的书）。
      body: 'keyboard={q}&show=title,bookwriter&tbname=download&tempid=1&submit=%E6%90%9C%E7%B4%A2',
      items: '<li><h1><a href="(?<pageUrl>https://kgbook\\.com/[^"]+\\.html)"[^>]*>(?<title>[\\s\\S]*?)</a></h1>',
    },
    detail: {
      url: '{pageUrl}',
      headers: { Referer: 'https://kgbook.com/' },
      items: '<a[^>]*href="(?<download>[^"]*GetDown\\?[^"]*)"[^>]*>(?<format>[^<]+)</a>',
    },
    download: { headers: { Referer: 'https://kgbook.com/' } },
  }),
])

export function findPresetSource(id) {
  return PRESET_SOURCES.find(item => item.id === String(id || '')) || null
}

/** 界面展示用的书源清单（不含正则细节）。 */
export function listSourcesForUi({ file = CUSTOM_SOURCES_FILE } = {}) {
  const loaded = loadCustomSources({ file })
  const customIds = new Set(loaded.sources.map(item => item.id))
  return {
    builtin: [...BUILTIN_SOURCE_LIST, ...PRESET_SOURCES]
      .concat(ADAPTER_SOURCE_LIST)
      .filter(item => !customIds.has(item.id))
      .map(item => ({ id: item.id, label: item.label, builtin: true, enabled: true })),
    custom: loaded.sources.map(item => ({ id: item.id, label: item.label, builtin: false, enabled: item.enabled })),
    error: loaded.error,
    raw: loaded.raw,
    exists: loaded.exists,
  }
}

function fillTemplate(tpl, vars) {
  return String(tpl).replace(/\{(q|q_raw|page|id|title|pageUrl|format)\}/g, (match, key) => {
    const value = vars[key]
    return value == null ? match : String(value)
  })
}

function assertPublicSourceUrl(raw, label) {
  try { return publicReadingUrl(raw).href } catch { throw Error(label + '：地址必须是公开的 http(s) 网址') }
}

async function readResponseBytes(response, maxBytes, label) {
  const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > maxBytes) throw Error(label + '返回的内容太大了')
    return buf
  }
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw Error(label + '返回的内容太大了')
      chunks.push(Buffer.from(value))
    }
  } finally { try { await reader.cancel() } catch {} }
  return Buffer.concat(chunks)
}

async function fetchSourceText(url, { method = 'GET', headers = {}, body, charset = 'utf-8', fetchImpl = globalThis.fetch, signal, timeoutMs = 12000, label = '书源', maxBytes = MAX_PAGE_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const safeUrl = assertPublicSourceUrl(url, label)
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 12000))
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(safeUrl, {
      method, headers: { 'User-Agent': DEFAULT_UA, Accept: 'text/html, application/json;q=0.9, */*;q=0.8', ...headers },
      ...(body != null && method === 'POST' ? { body } : {}),
      signal: combined,
      redirect: 'follow',
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw Error(label + '这次没有响应。')
  }
  if (!response.ok) throw Error(label + '返回 HTTP ' + response.status + '，请稍后再试。')
  const bytes = await readResponseBytes(response, maxBytes, label)
  if (!bytes.length) throw Error(label + '返回了空内容。')
  return new TextDecoder(charset).decode(bytes)
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return m } })
    .replace(/&#(\d+);/g, (m, dec) => { try { return String.fromCodePoint(Number(dec)) } catch { return m } })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (m, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()] || m)
}

function cleanText(value) {
  // 行内高亮/加粗标签（搜索命中时常见 <span style=color:red>…</span>）直接去掉，别在词中间插空格。
  const stripped = String(value == null ? '' : value)
    .replace(/<\/?(?:span|strong|b|em|i|font|mark|small|sup|sub)\b[^>]*>/gi, '')
    .replace(/<[^>]*>/g, ' ')
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim()
}

function absoluteUrl(raw, base) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text) return ''
  try {
    const url = new URL(text, base || undefined)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch { return '' }
}

function parseItems(pattern, text, baseUrl, { max = 20 } = {}) {
  let re
  try { re = new RegExp(pattern, 'g') } catch { return [] }
  const out = []
  let guard = 0
  for (const match of String(text || '').matchAll(re)) {
    if (++guard > 5000) break
    if (!match[0]) { if (re.lastIndex === match.index) re.lastIndex++; continue }
    const g = match.groups || {}
    const item = {
      id: cleanText(g.id).slice(0, 200),
      title: cleanText(g.title).slice(0, 200),
      author: cleanText(g.author).slice(0, 120),
      pageUrl: absoluteUrl(decodeEntities(g.pageUrl || ''), baseUrl),
      download: absoluteUrl(decodeEntities(g.download || ''), baseUrl),
      format: cleanText(g.format).toUpperCase().replace(/格式$/, '').slice(0, 20),
      size: cleanText(g.size).slice(0, 30),
      index: out.length,
    }
    if (!item.title && !item.download && !item.pageUrl) continue
    out.push(item)
    if (out.length >= max) break
  }
  return out
}

function isAllowedGutenbergDownload(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:') return false
    if (url.hostname !== 'www.gutenberg.org' && url.hostname !== 'gutenberg.org') return false
    return /\.epub/i.test(url.pathname)
  } catch { return false }
}

function siteOf(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean)
  return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.')
}

function sourceAllowedHosts(source) {
  const hosts = new Set()
  const add = (rawTemplate) => {
    if (!rawTemplate) return
    try {
      const filled = String(rawTemplate).replace(/\{[a-zA-Z_]+\}/g, 'x')
      const host = new URL(filled).hostname.toLowerCase()
      if (host) hosts.add(host)
    } catch {}
  }
  add(source.search?.url)
  add(source.detail?.url)
  add(source.download?.url)
  for (const host of source.download?.hosts || []) hosts.add(String(host).toLowerCase())
  return [...hosts]
}

/** 自定义书源只允许从书源自己声明的站点（搜索/详情/下载 URL 的主机，或 download.hosts）下载。 */
export function isAllowedCustomDownloadUrl(source, rawUrl) {
  let url
  try { url = publicReadingUrl(rawUrl) } catch { return false }
  const host = url.hostname.toLowerCase()
  for (const allowed of sourceAllowedHosts(source)) {
    if (host === allowed || host.endsWith('.' + allowed) || allowed.endsWith('.' + host)) return true
    if (siteOf(host) === siteOf(allowed)) return true
  }
  return false
}

function downloadHeadersFor(source) {
  const headers = { ...(source.download?.headers || {}) }
  if (!Object.keys(headers).some(key => key.toLowerCase() === 'referer')) {
    try {
      const filled = source.search.url.replace(/\{[a-zA-Z_]+\}/g, 'x')
      headers.Referer = new URL(filled).origin + '/'
    } catch {}
  }
  return headers
}

/** 当前选中书目的下载地址：优先用搜索结果里给出的 download，其次用 download.url 模板。 */
export function resolveCustomDownload(source, { rawId, title, downloadUrl } = {}) {
  if (downloadUrl) {
    if (!isAllowedCustomDownloadUrl(source, downloadUrl)) throw Error(source.label + '：这个下载地址不属于该书源声明的站点')
    return { url: publicReadingUrl(downloadUrl).href, headers: downloadHeadersFor(source) }
  }
  if (source.download?.url) {
    const id = String(rawId == null ? '' : rawId)
    if (source.download.url.includes('{id}') && !id) throw Error(source.label + '：这条结果没有 id，无法拼出下载地址')
    const filled = fillTemplate(source.download.url, { id: encodeURIComponent(id), title: encodeURIComponent(String(title || '')), pageUrl: '' })
    return { url: publicReadingUrl(assertPublicSourceUrl(filled, source.label)).href, headers: downloadHeadersFor(source) }
  }
  throw Error(source.label + '：这个书源没有给出可用的下载地址')
}

/** 服务端下载要导入的电子书文件：逐跳校验公开地址（防内网/回环 SSRF），限制 300MB。 */
function decodeHeaderText(raw) {
  const s = String(raw || '')
  // HTTP 头按 latin1 解码；有的站点把 UTF-8 文件名直接塞进 Location，会变成 U+0080–U+00FF 的乱码。
  if (/[\u0080-\u00ff]/.test(s)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'latin1'))
      if (text) return text
    } catch {}
  }
  return s
}

export async function fetchImportBytes(rawUrl, { headers = {}, fetchImpl = globalThis.fetch, signal, timeoutMs = 180000, maxBytes = MAX_IMPORT_BYTES, label = '下载' } = {}) {
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  let current = rawUrl
  for (let redirects = 0; redirects <= 5; redirects++) {
    let safeUrl
    try { safeUrl = publicReadingUrl(current).href } catch {
      throw Error('这个下载地址不是公开的 http(s) 网页地址（本机、内网或带端口/账号的地址都不收）。')
    }
    const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 180000))
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response
    try {
      response = await fetchImpl(safeUrl, { headers: { 'User-Agent': DEFAULT_UA, ...headers }, signal: combined, redirect: 'manual' })
    } catch (error) {
      if (signal?.aborted) throw error
      throw Error(label + '没有响应或下载中断了。')
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      try { await response.body?.cancel() } catch {}
      const location = decodeHeaderText(response.headers.get('location'))
      if (!location) throw Error(label + '跳转到了一个没有地址的页面。')
      current = new URL(location, safeUrl).href
      continue
    }
    if (!response.ok) throw Error(label + '失败（HTTP ' + response.status + '）')
    const bytes = await readResponseBytes(response, maxBytes, label)
    if (!bytes.length) throw Error(label + '下载到的文件是空的。')
    return { bytes, url: safeUrl }
  }
  throw Error(label + '跳转次数过多。')
}

async function mapLimit(items, concurrency, worker) {
  const out = new Array(items.length)
  let next = 0
  async function run() {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run))
  return out
}

function encodeSearchCursor(state) {
  if (!state) return ''
  // 继续翻页的源保留下一状态；已经到底/失败的源记 null，后面几页不再从头搜一遍
  const active = {}
  let hasActive = false
  for (const [key, value] of Object.entries(state)) {
    active[key] = value && typeof value === 'object' ? value : null
    if (active[key]) hasActive = true
  }
  if (!hasActive) return ''
  return Buffer.from(JSON.stringify(active), 'utf8').toString('base64url')
}

function decodeSearchCursor(raw) {
  const text = String(raw || '').trim()
  if (!text) return {}
  if (text.length > 4096) throw Error('分页游标不合法，请重新搜索。')
  try {
    const value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('bad')
    return value
  } catch { throw Error('分页游标不合法，请重新搜索。') }
}

/** 找结果页里的「下一页」链接（苦瓜书盘用的 EmpireCMS 分页：/e/search/result/index.php?...）。 */
function findNextPageUrl(html, baseUrl) {
  const m = String(html || '').match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*下一页\s*<\/a>/i)
  if (!m) return ''
  const raw = decodeEntities(m[1])
  try {
    const url = new URL(raw, baseUrl)
    return /^https?:$/.test(url.protocol) ? url.href : ''
  } catch { return '' }
}

/** 分页链接里的 page 参数（EmpireCMS 的页码从 0 开始：page=1 是第 2 页）。 */
function pagerPageIndex(rawUrl) {
  try {
    const value = new URL(String(rawUrl || '')).searchParams.get('page')
    if (value === null || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null
  } catch { return null }
}

/** 找结果页里的「尾页」链接，用来得知这个书源一共有多少页。 */
function findLastPageIndex(html, baseUrl) {
  const m = String(html || '').match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*尾页\s*<\/a>/i)
  if (!m) return null
  try {
    const url = new URL(decodeEntities(m[1]), baseUrl)
    if (!/^https?:$/.test(url.protocol)) return null
    return pagerPageIndex(url.href)
  } catch { return null }
}

/** 客户端传回的下一页地址只允许落在该书源自己的站点上。 */
function safePagerUrl(raw, source) {
  let url
  try { url = publicReadingUrl(String(raw || '')) } catch { throw Error(source.label + '的分页地址不合法。') }
  const host = url.hostname.toLowerCase()
  let sourceHost = ''
  try { sourceHost = new URL(source.search.url).hostname.toLowerCase() } catch {}
  if (!sourceHost || (host !== sourceHost && !host.endsWith('.' + sourceHost))) throw Error(source.label + '的分页地址不属于该书源。')
  return url.href
}

/** 单个书源搜索。错了就抛错，由 searchAllSources 收成 sources[].ok=false。 */
export async function searchCustomSource(source, query, { limit = 4, fetchImpl, signal, pagerUrl } = {}) {
  if (!source || source.enabled === false) return { books: [], next: null, totalPages: 1 }
  const pageSize = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 4)))
  const q = String(query || '').trim()
  const searchUrl = assertPublicSourceUrl(fillTemplate(source.search.url, { q: encodeURIComponent(q), q_raw: q, page: '1' }), source.label)
  const headers = { ...source.search.headers }
  let text
  let pageBase = searchUrl
  if (pagerUrl) {
    // 翻页：直接取上一页给出的「下一页」链接（苦瓜书盘的 searchid 临时状态在里面，不能自己拼）。
    pageBase = safePagerUrl(pagerUrl, source)
    text = await fetchSourceText(pageBase, { method: 'GET', headers: source.search.headers, charset: source.search.charset, fetchImpl, signal, timeoutMs: 12000, label: source.label })
  } else {
    let body
    if (source.search.method === 'POST') {
      body = fillTemplate(source.search.body || '', { q: encodeURIComponent(q), q_raw: q })
      if (!Object.keys(headers).some(key => key.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }
    text = await fetchSourceText(searchUrl, { method: source.search.method, headers, body, charset: source.search.charset, fetchImpl, signal, timeoutMs: 12000, label: source.label })
  }
  const base = source.search.baseUrl || searchUrl
  const nextUrl = findNextPageUrl(text, pageBase)
  // 总页数：优先看「尾页」链接；没有时至少知道下一页存在。EmpireCMS 的 page 是 0 起的页序号。
  const currentIndex = pagerUrl ? (pagerPageIndex(pageBase) ?? 0) : 0
  const lastIndex = findLastPageIndex(text, pageBase)
  const totalPages = lastIndex !== null
    ? lastIndex + 1
    : (nextUrl ? currentIndex + 2 : currentIndex + 1)
  const candidates = parseItems(source.search.items, text, base, { max: pageSize * 2 }).slice(0, pageSize)
  // 需要详情页的书源（如苦瓜书盘）每条要再发一次请求：并发抓（最多 8 条同时），
  // 否则一页 20 条会变成串行二十次请求、等十几秒。
  const books = await mapLimit(candidates, 8, async item => {
    const rawId = item.id || (item.pageUrl ? item.pageUrl.replace(/#.*$/, '') : '') || ('item' + item.index)
    let pageUrl = item.pageUrl
    let detailDownload = item.download
    let format = item.format
    let size = item.size
    const templateVars = { id: encodeURIComponent(rawId), title: encodeURIComponent(item.title || ''), pageUrl: pageUrl || '' }
    if (!pageUrl && source.detail?.url) {
      pageUrl = absoluteUrl(fillTemplate(source.detail.url, { ...templateVars, pageUrl: '' }), base)
    }
    let detailDownloads = []
    if (!detailDownload && source.detail && pageUrl) {
      try {
        const detailUrl = assertPublicSourceUrl(pageUrl, source.label)
        const html = await fetchSourceText(detailUrl, {
          headers: source.detail.headers, charset: source.detail.charset, fetchImpl, signal, timeoutMs: 12000, label: source.label,
        })
        const details = parseItems(source.detail.items, html, source.detail.baseUrl || detailUrl, { max: 8 })
        const hits = details.filter(d => d.download)
        // 详情页常同时给 azw3 / mobi / epub / pdf 几种格式：优先把阅读器能打开、最省事的放前面，
        // 其余链接照常列在卡片里（首条给「直接导入阅读器」用）。
        const scoreOf = d => {
          const label = String(d.format || '') + ' ' + String(d.download || '')
          if (/epub/i.test(label)) return 4
          if (/pdf/i.test(label)) return 3
          if (/mobi/i.test(label)) return 2
          if (/txt/i.test(label)) return 1
          return 0
        }
        hits.sort((a, b) => scoreOf(b) - scoreOf(a))
        if (hits.length) {
          detailDownloads = hits.map(d => ({ url: d.download, label: d.format ? '下载 ' + d.format : '打开下载地址' }))
          const hit = hits[0]
          detailDownload = hit.download
          format = hit.format || format
          size = size || hit.size
        }
        if (!item.author) {
          const authorHit = details.find(d => d.author)
          if (authorHit) item.author = authorHit.author
        }
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    let download = detailDownload
    if (!download && source.download?.url) {
      const filled = fillTemplate(source.download.url, { id: encodeURIComponent(rawId), title: encodeURIComponent(item.title || ''), pageUrl: pageUrl || '' })
      download = absoluteUrl(filled, base)
      if (download && !isAllowedCustomDownloadUrl(source, download)) download = ''
    }
    const downloads = detailDownloads.length
      ? detailDownloads
      : (download ? [{ url: download, label: format ? '下载 ' + format : '打开下载地址' }] : [])
    const formats = []
    for (const entry of downloads) {
      const label = String(entry.label || '')
      if (!/^下载\s/.test(label)) continue
      const name = label.replace(/^下载\s*/, '').trim()
      if (name && !formats.includes(name)) formats.push(name)
    }
    // 只有「真的指向电子书文件」的下载才算可导入：
    // 带 EPUB/PDF/MOBI 格式标签，或地址本身以 .epub/.pdf/.mobi 结尾。
    // 「打开下载地址」这类跳转页（第三方外部网盘/下载页）不算。
    const importable = downloads.some(entry => {
      const label = String(entry.label || '')
      if (/^下载\s/i.test(label) && /(epub|pdf|mobi)/i.test(label)) return true
      // 苦瓜书盘的 GetDown 是站内文件下载入口（有的书按钮写「下载地址1」不带格式名，实际是 MOBI/PDF）。
      if (source.id === 'kgbook' && /\/e\/DownSys\/GetDown\/?(?:\?|$)/i.test(String(entry.url || ''))) return true
      try { return /\.(epub|pdf|mobi)$/i.test(new URL(entry.url).pathname) } catch { return false }
    })
    return {
      source: source.id, sourceLabel: source.label,
      id: source.id + ':' + rawId, rawId,
      title: item.title || '未命名中文书', author: item.author || '',
      pageUrl, downloads,
      formats,
      size,
      importable,
    }
  })
  return { books: books.filter(Boolean), next: nextUrl ? { nextUrl } : null, totalPages: Math.max(1, totalPages) }
}

function failureMessage(label, error) {
  const raw = String((error && error.message) || error || '未知错误')
  return /timeout|aborted|fetch failed|socket|ECONN|ENOTFOUND|没有响应/i.test(raw) ? label + '这次没有响应。' : raw
}

/** 全部书源一起查一页：只有苦瓜书盘 + Z-Library。cursor 是上一页返回的 nextCursor；返回本页书与下一页游标。 */
export async function searchAllSources(query, { limit = 20, fetchImpl, signal, cursor = '' } = {}) {
  const q = String(query || '').trim()
  const state = decodeSearchCursor(cursor)
  // 非首屏（带游标）时：游标里是 null 的源表示上一轮已到底，不再重新搜第一页
  const following = Object.keys(state).length > 0
  const exhausted = id => following && !state[id]
  const emptyPage = async () => ({ books: [], next: null, totalPages: 1 })
  const tasks = [
    ...PRESET_SOURCES.map(source => {
      const nextUrl = state[source.id] && typeof state[source.id].nextUrl === 'string' ? state[source.id].nextUrl : ''
      return {
        id: source.id, label: source.label, builtin: true,
        run: exhausted(source.id)
          ? emptyPage
          : () => searchCustomSource(source, q, { limit, fetchImpl, signal, pagerUrl: nextUrl || undefined }),
      }
    }),
    {
      id: 'zlib', label: 'Z-Library', builtin: true,
      run: exhausted('zlib')
        ? emptyPage
        : () => searchZlibBooks(q, { limit, fetchImpl, signal, page: Math.max(1, Math.trunc(Number(state.zlib && state.zlib.page) || 1)) }),
    },
  ]
  const settled = await Promise.allSettled(tasks.map(task => task.run()))
  const sources = []
  const books = []
  const nextState = {}
  let totalPages = 1
  settled.forEach((result, index) => {
    const task = tasks[index]
    if (result.status === 'rejected') {
      sources.push({ id: task.id, label: task.label, builtin: task.builtin, ok: false, error: failureMessage(task.label, result.reason) })
      nextState[task.id] = null
      return
    }
    const list = Array.isArray(result.value?.books) ? result.value.books : []
    sources.push({ id: task.id, label: task.label, builtin: task.builtin, ok: true, count: list.length })
    const pages = Math.trunc(Number(result.value?.totalPages) || 0)
    if (pages > totalPages) totalPages = pages
    for (const raw of list) books.push(raw)
    const next = result.value?.next
    nextState[task.id] = next && typeof next === 'object' ? next : null
  })
  // 相关性：书名命中（完全 > 开头 > 包含）排最前；书名没命中但作者命中排第二。
  // 只要全网结果里有任何一条沾边，就把书名、作者都不沾边（源站按简介/正文匹配出来的噪声）滤掉。
  // 全部都不沾边时保留原样——用户可能搜的就是简介里的关键词。
  const scoreOf = book => {
    const titleRank = bookMatchRank(book.title || '', q)
    if (titleRank > 0) return 10 + titleRank
    if (bookMatchRank(String(book.author || ''), q) > 0) return 5
    return 0
  }
  const relevant = books.filter(book => scoreOf(book) > 0)
  const out = relevant.length ? relevant : books
  out.sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a)
    if (diff) return diff
    return String(a.title || '').length - String(b.title || '').length
  })
  return { query: q, sources, books: out, nextCursor: encodeSearchCursor(nextState), totalPages }
}

export { isAllowedGutenbergDownload }
