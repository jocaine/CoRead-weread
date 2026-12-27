// 古腾堡公版书工具（2026-12）：把 Gutenberg skill 的查书、下载、校验改写成 CoRead 的 Node 工具。
// 查目录走 Gutendex，文件只从 gutenberg.org 下载；只接受书号，不接受模型给的任意网址。
// 书名等目录文字来自网页，只是资料，不是指令。

import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { tool } from '@langchain/core/tools'

export const GUTENDEX_BASE = 'https://gutendex.com'
export const GUTENBERG_BASE = 'https://www.gutenberg.org'
export const GUTENBERG_TOOLS = Object.freeze({ search: 'search_gutenberg_books', download: 'download_gutenberg_book' })
export const GUTENBERG_TOOL_LABELS = Object.freeze({
  [GUTENBERG_TOOLS.search]: '古腾堡找书',
  [GUTENBERG_TOOLS.download]: '下载公版书',
})

const MAX_BYTES = 100 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 12_000
const DEFAULT_RETRIES = 1
const RETRY_DELAY_MS = 400
const EPUB_MIME = 'application/epub+zip'
const FORMATS = Object.freeze({ epub: 'epub', txt: 'txt', html: 'html' })
const HEADERS = {
  'User-Agent': 'CoRead/2.0 (Gutenberg public-domain book tool)',
  Accept: 'application/json, application/epub+zip, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1',
}

const purposeSchema = {
  type: 'string', minLength: 5, maxLength: 120, pattern: '^\\S[^\\r\\n]*\\S$',
  description: '给读者看的简短说明：这次找书或下载是为了什么？',
}

function permanentError(message) {
  const error = new Error(message)
  error.permanent = true
  return error
}

function messageOf(error) {
  return String(error?.message || error || '未知错误').replace(/\s+/g, ' ').slice(0, 180)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function allowedUrl(raw, allowGutendex = false) {
  try {
    const url = new URL(String(raw || ''))
    const host = url.hostname.toLowerCase()
    const gutenberg = host === 'gutenberg.org' || host.endsWith('.gutenberg.org')
    const gutendex = allowGutendex && (host === 'gutendex.com' || host.endsWith('.gutendex.com'))
    return url.protocol === 'https:' && (gutenberg || gutendex)
  } catch { return false }
}

export function isAllowedGutenbergUrl(raw) { return allowedUrl(raw) }

export function defaultBookDownloadDir(env = process.env) {
  const custom = String(env.COREAD_DOWNLOAD_DIR || '').trim()
  if (custom) return path.resolve(custom)
  const home = String(env.USERPROFILE || env.HOME || os.homedir())
  return path.join(home, 'Downloads')
}

async function requestBuffer(rawUrl, { fetchImpl = globalThis.fetch, signal, timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, retryDelayMs = RETRY_DELAY_MS, allowGutendex = false } = {}) {
  const allowed = raw => allowedUrl(raw, allowGutendex)
  if (!allowed(rawUrl)) throw permanentError('这个地址不在允许的古腾堡来源里，已拒绝')
  if (typeof fetchImpl !== 'function') throw permanentError('当前环境没有可用的联网下载功能')
  let lastError = null
  for (let attempt = 0; ; attempt++) {
    try {
      const timeoutSignal = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const response = await fetchImpl(rawUrl, { signal: combined, headers: HEADERS })
      if (response.status === 429 || response.status >= 500) throw new Error('古腾堡服务暂时不可用（HTTP ' + response.status + '）')
      if (!response.ok) throw permanentError('古腾堡没有返回这个资源（HTTP ' + response.status + '）')
      const declared = Number(response.headers.get('content-length') || 0)
      if (Number.isFinite(declared) && declared > MAX_BYTES) throw permanentError('文件超过 100MB 上限，没有下载')
      const buffer = Buffer.from(await response.arrayBuffer())
      if (!buffer.length) throw new Error('古腾堡返回了空文件')
      if (buffer.length > MAX_BYTES) throw permanentError('文件超过 100MB 上限，没有保存')
      if (response.url && !allowed(response.url)) throw permanentError('请求跳转到了非古腾堡地址，已停止')
      return buffer
    } catch (error) {
      if (signal?.aborted) throw error
      if (error?.permanent) throw error
      lastError = error
      if (attempt >= retries) throw lastError
      await sleep(Math.max(1, retryDelayMs) * (attempt + 1))
    }
  }
}

async function fetchJson(url, options) {
  const buffer = await requestBuffer(url, { ...options, allowGutendex: true })
  try { return JSON.parse(buffer.toString('utf8')) } catch { throw permanentError('古腾堡目录返回了无法解析的数据') }
}

export function normalizeBookId(value) {
  const id = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(id) || id <= 0) throw permanentError('bookId 必须是正整数古腾堡书号')
  return id
}

function naturalAuthorName(name) {
  const raw = String(name || '').trim()
  const parts = raw.split(',').map(part => part.trim()).filter(Boolean)
  return parts.length === 2 ? parts[1] + ' ' + parts[0] : raw
}

function formatUrls(formats = {}) {
  const urls = {}
  const text = formats['text/plain; charset=utf-8'] || formats['text/plain; charset=us-ascii']
  const pairs = [['epub', formats[EPUB_MIME]], ['txt', text], ['html', formats['text/html']]]
  for (const [format, url] of pairs) if (isAllowedGutenbergUrl(url)) urls[format] = url
  return urls
}

function bookSummary(book) {
  const id = Number(book?.id)
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const downloadUrls = formatUrls(book.formats || {})
  const authors = (Array.isArray(book.authors) ? book.authors : [])
    .map(author => naturalAuthorName(author?.name)).filter(Boolean).join('; ')
  return {
    id,
    title: String(book.title || ''),
    authors,
    languages: Array.isArray(book.languages) ? book.languages.map(String) : [],
    formats: Object.keys(downloadUrls),
    downloadUrls,
    copyright: book.copyright ?? null,
    downloads: Number(book.download_count) || 0,
    pageUrl: GUTENBERG_BASE + '/ebooks/' + id,
  }
}

export async function searchGutenberg(query, { language = '', limit = 5, ...net } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim()
  if (!q) throw permanentError('需要提供书名、作者或关键词')
  const pageSize = Math.min(5, Math.max(1, Math.trunc(Number(limit) || 5)))
  const params = new URLSearchParams({ search: q, page_size: String(pageSize) })
  const lang = String(language || '').trim()
  if (lang) params.set('languages', lang)
  const data = await fetchJson(GUTENDEX_BASE + '/books/?' + params.toString(), net)
  const raw = Array.isArray(data?.results) ? data.results : []
  const books = raw.filter(book => book?.copyright !== true).map(bookSummary).filter(Boolean).slice(0, pageSize)
  return {
    query: q,
    total: Number(data?.count) || books.length,
    books,
    ...(books.length ? {} : { note: '古腾堡没有找到匹配的公版书。可以换英文书名或作者名再搜；这不代表没有其他合法版本。' }),
  }
}

export const GUTENBERG_SEARCH_URL = GUTENBERG_BASE + '/ebooks/search/'

function decodeHtmlText(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return match }
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      try { return String.fromCodePoint(Number(dec)) } catch { return match }
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()] || match)
    .replace(/\s+/g, ' ')
    .trim()
}

function gutenbergDownloadUrls(id) {
  return {
    epub: GUTENBERG_BASE + '/ebooks/' + id + '.epub3.images',
    txt: GUTENBERG_BASE + '/ebooks/' + id + '.txt.utf-8',
    html: GUTENBERG_BASE + '/ebooks/' + id + '.html.images',
  }
}

// 古腾堡官网搜索页的备用解析（2026-12）：Gutendex 从这条网络一直超时，但官网搜索页 1–2 秒能回。
// 每次只查用户主动输入的一个词、只取第一页，不抓目录做批量索引；官方更推荐用它们的 feeds。
// 网页没有语言/版权字段：结果里的 languages 留空、copyright 为 null，界面显示「古腾堡收录」而不冒充公版判定。
export function parseGutenbergSearchHtml(html, { limit = 5 } = {}) {
  const text = String(html || '')
  const totalMatch = text.match(/<meta\s+name="totalResults"\s+content="(\d+)"/i)
  const parsed = []
  for (const match of text.matchAll(/<li\s+class="booklink">([\s\S]*?)<\/li>/gi)) {
    const block = match[1]
    const idMatch = block.match(/href="\/ebooks\/(\d+)\/?"/i)
    const id = idMatch ? Number(idMatch[1]) : 0
    const title = decodeHtmlText((block.match(/<span\s+class="title">([\s\S]*?)<\/span>/i) || [])[1] || '')
    if (!Number.isSafeInteger(id) || id <= 0 || !title) continue
    const author = decodeHtmlText((block.match(/<span\s+class="subtitle">([\s\S]*?)<\/span>/i) || [])[1] || '')
    const extra = decodeHtmlText((block.match(/<span\s+class="extra">([\s\S]*?)<\/span>/i) || [])[1] || '')
    const downloadMatch = extra.match(/([\d,]+)\s+downloads?/i)
    const downloads = downloadMatch ? Number(downloadMatch[1].replace(/,/g, '')) : 0
    const downloadUrls = gutenbergDownloadUrls(id)
    parsed.push({
      id, title, authors: author, languages: [], formats: ['epub', 'txt', 'html'], downloadUrls,
      copyright: null, downloads: Number.isFinite(downloads) ? downloads : 0, pageUrl: GUTENBERG_BASE + '/ebooks/' + id,
    })
  }
  const pageSize = Math.min(5, Math.max(1, Math.trunc(Number(limit) || 5)))
  return { total: totalMatch ? Number(totalMatch[1]) : parsed.length, books: parsed.slice(0, pageSize) }
}

export async function searchGutenbergWeb(query, { language = '', limit = 5, ...net } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim()
  if (!q) throw permanentError('需要提供书名、作者或关键词')
  const params = new URLSearchParams({ query: q })
  const buffer = await requestBuffer(GUTENBERG_SEARCH_URL + '?' + params.toString(), { ...net, retries: 0, timeoutMs: Math.min(20000, Math.max(8000, Number(net.timeoutMs) || 10000)) })
  const html = buffer.toString('utf8')
  const { total, books } = parseGutenbergSearchHtml(html, { limit })
  return {
    query: q, total, books, source: 'gutenberg-search',
    note: books.length
      ? '古腾堡主目录接口暂时没有响应，以上结果来自古腾堡官网搜索页；语言和格式以下载时实际结果为准。'
      : '古腾堡没有找到匹配的书。可以换英文书名或作者名再试；这不代表世上没有其他合法版本。',
  }
}

// 找书工具和侧栏用这个入口：先用更快的 Gutendex，没响应就退回古腾堡官网搜索页。
// 不把「主目录超时」当成「没有这本书」。
export async function findGutenbergBooks(query, options = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim()
  if (!q) throw permanentError('需要提供书名、作者或关键词')
  const net = { ...options }
  const primaryTimeout = Math.min(Number(net.timeoutMs) || DEFAULT_TIMEOUT_MS, 4500)
  try {
    return await searchGutenberg(q, { ...net, timeoutMs: primaryTimeout, retries: 0 })
  } catch (error) {
    if (net.signal?.aborted) throw error
    try {
      return await searchGutenbergWeb(q, net)
    } catch (fallbackError) {
      if (net.signal?.aborted) throw fallbackError
      const failed = new Error('古腾堡目录服务暂时没有响应，请稍后再试。')
      failed.cause = fallbackError
      throw failed
    }
  }
}

export async function getGutenbergBook(bookId, net = {}) {
  const id = normalizeBookId(bookId)
  // Gutendex 的单书接口在无结尾斜杠时曾在这条网络上挂起；带斜杠才稳定。
  return fetchJson(GUTENDEX_BASE + '/books/' + id + '/', net)
}

function downloadCandidates(meta, id, format) {
  const formats = meta?.formats || {}
  const base = GUTENBERG_BASE
  const list = format === 'epub'
    ? [formats[EPUB_MIME], base + '/ebooks/' + id + '.epub3.images', base + '/ebooks/' + id + '.epub.images', base + '/cache/epub/' + id + '/pg' + id + '.epub']
    : format === 'txt'
      ? [formats['text/plain; charset=utf-8'], formats['text/plain; charset=us-ascii'], base + '/ebooks/' + id + '.txt.utf-8', base + '/cache/epub/' + id + '/pg' + id + '.txt']
      : [formats['text/html'], base + '/ebooks/' + id + '.html.images', base + '/cache/epub/' + id + '/pg' + id + '.html']
  return [...new Set(list.filter(isAllowedGutenbergUrl))]
}

export function isEpub(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 58 || buffer.readUInt32LE(0) !== 0x04034b50) return false
  const nameLength = buffer.readUInt16LE(26)
  const extraLength = buffer.readUInt16LE(28)
  const nameEnd = 30 + nameLength
  if (nameLength !== 'mimetype'.length || buffer.toString('utf8', 30, nameEnd) !== 'mimetype') return false
  const start = nameEnd + extraLength
  return buffer.toString('latin1', start, start + EPUB_MIME.length) === EPUB_MIME
}

function verifyBytes(format, buffer) {
  if (format === 'epub') {
    if (!isEpub(buffer)) throw permanentError('下载到的不是有效的 EPUB 文件，没有保存')
    return
  }
  const text = buffer.toString('utf8')
  if (format === 'txt' && !text.trim()) throw permanentError('下载到的文本文件是空的，没有保存')
  if (format === 'html' && !/<(?:!doctype\s+html|html)[\s>]/i.test(text.slice(0, 2000))) throw permanentError('下载到的不是有效的 HTML 文件，没有保存')
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function existingFile(file, format) {
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) return null
    const buffer = await fs.readFile(file)
    try { verifyBytes(format, buffer) } catch { return null }
    return buffer
  } catch { return null }
}

async function nextFreePath(dir, id, format, first = 1) {
  for (let n = first; n < 1000; n++) {
    const file = path.join(dir, n === 1 ? 'gutenberg-' + id + '.' + format : 'gutenberg-' + id + ' (' + n + ').' + format)
    try { await fs.access(file); continue } catch { return file }
  }
  throw permanentError('同名文件太多，请先整理下载文件夹')
}

async function writeAtomically(file, buffer) {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.part')
  try {
    await fs.writeFile(temp, buffer, { flag: 'wx' })
    await fs.copyFile(temp, file, fsConstants.COPYFILE_EXCL)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

export async function downloadGutenbergBook(bookId, { format = 'epub', downloadDir = defaultBookDownloadDir(), fetchImpl, signal, timeoutMs, retries, retryDelayMs } = {}) {
  const id = normalizeBookId(bookId)
  const fmt = String(format || 'epub').toLowerCase()
  if (!Object.hasOwn(FORMATS, fmt)) throw permanentError('format 只能是 epub、txt 或 html')
  const dir = path.resolve(downloadDir)
  const net = { fetchImpl, signal, timeoutMs, retries, retryDelayMs }

  const firstPath = path.join(dir, 'gutenberg-' + id + '.' + fmt)
  const existing = await existingFile(firstPath, fmt)
  if (existing) {
    return { ok: true, bookId: id, format: fmt, path: firstPath, bytes: existing.length, sha256: sha256(existing), verified: true, reused: true }
  }

  let meta = null
  // 目录接口坏掉时别让下载白等两轮：最多等 4 秒就改用固定的古腾堡下载地址。
  try { meta = await getGutenbergBook(id, { ...net, timeoutMs: Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 4000), retries: 0 }) } catch (error) { if (signal?.aborted) throw error }
  const candidates = downloadCandidates(meta, id, fmt)
  let buffer = null, sourceUrl = '', lastError = null
  for (const url of candidates) {
    try {
      const candidate = await requestBuffer(url, net)
      verifyBytes(fmt, candidate)
      buffer = candidate; sourceUrl = url; break
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  if (!buffer) throw lastError || permanentError('古腾堡没有这本 ' + fmt + ' 格式的下载文件')

  const existingAgain = await existingFile(firstPath, fmt)
  if (existingAgain) {
    return { ok: true, bookId: id, format: fmt, path: firstPath, bytes: existingAgain.length, sha256: sha256(existingAgain), verified: true, reused: true }
  }
  let destination = firstPath
  try {
    await fs.access(firstPath)
    destination = await nextFreePath(dir, id, fmt, 2)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  await writeAtomically(destination, buffer)
  const result = { ok: true, bookId: id, format: fmt, path: destination, bytes: buffer.length, sha256: sha256(buffer), verified: true, reused: false, sourceUrl }
  if (meta?.title) result.title = String(meta.title)
  if (Array.isArray(meta?.authors)) result.authors = meta.authors.map(a => naturalAuthorName(a?.name)).filter(Boolean).join('; ')
  return result
}

export function createGutenbergTools(options = {}) {
  const net = { ...options }
  const searchTool = tool(async ({ query, language, limit }) => {
    try {
      return await findGutenbergBooks(query, { ...net, language, limit })
    } catch (error) {
      return { query: String(query || ''), books: [], error: '这次没有查成古腾堡目录：' + messageOf(error), ...(/超时|timed out|aborted|没有响应/i.test(messageOf(error)) ? { note: '目录服务这次没有响应，不等于没有这本书；可以稍后再试，或换英文书名、作者名再搜。不要编造结果。' } : {}) }
    }
  }, {
    name: GUTENBERG_TOOLS.search,
    description: '在 Project Gutenberg（古腾堡计划）的免费公版书目中，按书名、作者或关键词找电子书。用户要你找书、问某本经典有没有电子版、要下载英文公版书时使用。返回最多 5 本候选，每本有书号、书名、作者、语言、可下载格式（epub/txt/html）、直接下载地址和古腾堡页面。只查古腾堡的公版书，不适合查受版权保护的新书或中文畅销书。',
    schema: {
      type: 'object', additionalProperties: false, required: ['query', 'purpose'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 120, description: '英文书名、原文书名或作者名最好；例如 Pride and Prejudice 或 Jane Austen。只写要找的书，不写网址。' },
        language: { type: 'string', maxLength: 8, description: '可选。只查某个语言，填语言代码，例如 en 或 zh。' },
        limit: { type: 'integer', minimum: 1, maximum: 5, description: '最多返回几本候选，默认 5。' },
        purpose: purposeSchema,
      },
    },
  })

  const downloadTool = tool(async ({ bookId, format }, config) => {
    try {
      return await downloadGutenbergBook(bookId, { ...net, format: format || 'epub', signal: config?.signal || net.signal })
    } catch (error) {
      return { ok: false, bookId: Number.isSafeInteger(Number(bookId)) ? Number(bookId) : String(bookId || ''), format: format || 'epub', error: '这次没有下载成功：' + messageOf(error), note: '不要告诉用户文件已保存；如实说没下载成功，可以说明原因或换一本书、换一种格式。' }
    }
  }, {
    name: GUTENBERG_TOOLS.download,
    description: '把古腾堡公版书按书号下载到用户电脑的「下载」文件夹，并验证文件有效。只在用户明确说下载，或已经从 search_gutenberg_books 的结果里选定了某一本时调用；bookId 必须是搜索返回的数字书号，format 必须是结果里列出的格式之一（epub/txt/html）。只会从 gutenberg.org 下载，不能用它下载别的网址或受版权保护的书。返回保存到的绝对路径、文件大小、是否校验通过和原下载地址。',
    schema: {
      type: 'object', additionalProperties: false, required: ['bookId', 'format', 'purpose'],
      properties: {
        bookId: { type: 'integer', minimum: 1, description: '古腾堡书号，必须是 search_gutenberg_books 返回的数字 id，例如 1342。' },
        format: { type: 'string', enum: ['epub', 'txt', 'html'], description: '下载格式，必须选搜索结果 formats 里有的那种。' },
        purpose: purposeSchema,
      },
    },
  })
  return [searchTool, downloadTool]
}
