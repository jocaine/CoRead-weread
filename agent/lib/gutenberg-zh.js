// 古腾堡计划（Project Gutenberg）中文公版书源（2026-12）
// 用古腾堡官方的 OPDS 目录接口（search.opds / 单书 .opds），不用 HTML 搜索页抓取。
// 只返回带 (Chinese) 语言标记的条目；EPUB 是书名页面里官方列出的下载文件。
// 简体查询先用 OpenCC 转成繁体再查，因为古腾堡的中文书目大多用繁体题名。

import * as OpenCC from 'opencc-js'

export const GUTENBERG_BASE = 'https://www.gutenberg.org'
export const GUTENBERG_OPDS_BASE = GUTENBERG_BASE + '/ebooks/'

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 CoRead/2.0',
  Accept: 'application/atom+xml, application/xml, text/xml',
}

let _toTraditional = null

export function toTraditionalSearchQuery(value) {
  const text = String(value || '')
  if (!_toTraditional) _toTraditional = OpenCC.Converter({ from: 'cn', to: 'tw' })
  return _toTraditional(text)
}

export function normalizeBookMatch(value) {
  return toTraditionalSearchQuery(String(value || '')).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

export function bookMatchRank(title, query) {
  const t = normalizeBookMatch(title)
  const q = normalizeBookMatch(query)
  if (!t || !q) return 0
  if (t === q) return 3
  if (t.startsWith(q)) return 2
  if (t.includes(q)) return 1
  return 0
}

function decodeXml(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return match } })
    .replace(/&#(\d+);/g, (match, dec) => { try { return String.fromCodePoint(Number(dec)) } catch { return match } })
    .replace(/&(amp|lt|gt|quot|apos);/g, (match, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name] || match)
}

function stripTags(value) {
  return decodeXml(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function attr(attrs, name) {
  const m = String(attrs || '').match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*([\"\'])([\\s\\S]*?)\\1', 'i'))
  return m ? decodeXml(m[2]) : ''
}

function formatBytes(length) {
  const n = Number(length)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '') + 'G'
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + 'M'
  if (n >= 1024) return Math.round(n / 1024) + 'K'
  return n + 'B'
}

function isAllowedGutenbergUrl(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:') return false
    return url.hostname === 'www.gutenberg.org' || url.hostname === 'gutenberg.org'
  } catch { return false }
}

async function fetchGutenbergText(url, { fetchImpl = globalThis.fetch, signal, timeoutMs = 18000 } = {}) {
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 18000))
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(url, { headers: HEADERS, signal: combined })
  } catch (error) {
    if (signal?.aborted) throw error
    throw Error('古腾堡这次没有响应，请稍后再试。')
  }
  if (!response.ok) throw Error('古腾堡返回 HTTP ' + response.status + '，请稍后再试。')
  const text = await response.text()
  if (!text) throw Error('古腾堡返回了空内容。')
  return text
}

async function fetchGutenbergWithRetry(url, options = {}) {
  let last
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await fetchGutenbergText(url, options) } catch (error) {
      if (options.signal?.aborted) throw error
      last = error
    }
  }
  throw last
}

/** 解析古腾堡 OPDS 搜索结果，只保留标了 (Chinese) 的书。 */
export function parseGutenbergSearchOpds(xml, query = '') {
  const feed = String(xml || '')
  const entries = []
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  let index = 0
  for (const m of feed.matchAll(entryRe)) {
    const block = m[1]
    const idMatch = block.match(/<id>\s*https?:\/\/(?:www\.)?gutenberg\.org\/ebooks\/(\d+)\.opds\s*<\/id>/i)
    if (!idMatch) { index++; continue }
    const rawTitle = stripTags((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
    if (!/\(Chinese\)\s*$/i.test(rawTitle)) { index++; continue }
    const title = rawTitle.replace(/\s*\(Chinese\)\s*$/i, '').trim()
    if (!title) { index++; continue }
    const author = stripTags((block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i) || [])[1] || '')
    entries.push({ id: idMatch[1], title, author, index, rank: bookMatchRank(title, query) })
    index++
  }
  entries.sort((a, b) => b.rank - a.rank || a.index - b.index)
  return entries.map(({ index: _index, ...item }) => item)
}

function epubLabel(rawTitle) {
  const title = String(rawTitle || '').replace(/\s+/g, ' ').trim()
  if (/no images/i.test(title)) return 'EPUB（无插图）'
  if (/epub3/i.test(title)) return 'EPUB3（含插图）'
  if (/images/i.test(title)) return 'EPUB（含插图）'
  return 'EPUB'
}

function epubPriority(rawTitle) {
  const title = String(rawTitle || '')
  if (/epub3/i.test(title) && /images/i.test(title)) return 0
  if (/images/i.test(title) && !/noimages|no images/i.test(title)) return 1
  if (/epub/i.test(title) && !/noimages|no images/i.test(title)) return 2
  return 3
}

/** 解析单书 OPDS：标题、作者、官方 EPUB 下载链接（最多两条）和大小。 */
export function parseGutenbergDetailOpds(xml, id, { fallbackTitle = '', fallbackAuthor = '' } = {}) {
  const bookId = String(id || '').trim()
  if (!/^\d+$/.test(bookId)) throw Error('古腾堡书目编号不合法。')
  const feed = String(xml || '')
  const entryBlock = (feed.match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/i) || [])[1] || feed
  let title = stripTags((entryBlock.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
  title = title.replace(/\s*\(Chinese\)\s*$/i, '').trim()
  if (!title || /^Project Gutenberg/i.test(title)) title = fallbackTitle
  const author = fallbackAuthor || stripTags((entryBlock.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i) || [])[1] || '')

  const epubCandidates = []
  for (const m of feed.matchAll(/<link\b([^>]*?)>/gi)) {
    const attrs = m[1]
    const type = attr(attrs, 'type')
    const rel = attr(attrs, 'rel')
    const href = attr(attrs, 'href')
    if (type !== 'application/epub+zip' || rel !== 'http://opds-spec.org/acquisition') continue
    if (!isAllowedGutenbergUrl(href)) continue
    const rawTitle = attr(attrs, 'title')
    epubCandidates.push({ url: href, label: epubLabel(rawTitle), rawTitle, length: attr(attrs, 'length'), priority: epubPriority(rawTitle), order: epubCandidates.length })
  }
  epubCandidates.sort((a, b) => a.priority - b.priority || a.order - b.order)
  const picked = []
  for (const item of epubCandidates) {
    if (picked.some(p => p.label === item.label)) continue
    picked.push(item)
    if (picked.length >= 2) break
  }
  const downloads = picked.map(({ url, label }) => ({ url, label }))
  return {
    source: 'gutenberg-zh', sourceLabel: '古腾堡 · 中文公版书', id: 'gutenberg-' + bookId, gutenbergId: bookId,
    title, author, pageUrl: GUTENBERG_BASE + '/ebooks/' + bookId,
    downloads, formats: downloads.length ? ['EPUB'] : [],
    size: picked.length ? formatBytes(picked[0].length) : '',
  }
}

export async function getGutenbergBook(id, { fetchImpl, signal, timeoutMs = 18000, fallbackTitle = '', fallbackAuthor = '' } = {}) {
  const bookId = String(id || '').trim()
  if (!/^\d+$/.test(bookId)) throw Error('古腾堡书目编号不合法。')
  const xml = await fetchGutenbergWithRetry(GUTENBERG_OPDS_BASE + bookId + '.opds', { fetchImpl, signal, timeoutMs })
  return parseGutenbergDetailOpds(xml, bookId, { fallbackTitle, fallbackAuthor })
}

export async function searchGutenbergChinese(query, { limit = 4, fetchImpl, signal, timeoutMs = 18000, detailTimeoutMs = 18000 } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim()
  if (!q) throw Error('需要提供中文书名、作者或关键词')
  const pageSize = Math.min(8, Math.max(1, Math.trunc(Number(limit) || 4)))
  const variants = [...new Set([toTraditionalSearchQuery(q), q])].filter(Boolean)
  let items = []
  let lastError = null
  for (const variant of variants) {
    try {
      const xml = await fetchGutenbergWithRetry(GUTENBERG_OPDS_BASE + 'search.opds/?query=' + encodeURIComponent(variant), { fetchImpl, signal, timeoutMs })
      items = parseGutenbergSearchOpds(xml, q)
      if (items.length) break
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  if (!items.length && lastError) throw lastError
  items = items.slice(0, pageSize)
  const books = await Promise.all(items.map(async item => {
    try {
      const detail = await getGutenbergBook(item.id, { fetchImpl, signal, timeoutMs: detailTimeoutMs, fallbackTitle: item.title, fallbackAuthor: item.author })
      return { ...detail, title: item.title || detail.title, author: item.author || detail.author }
    } catch (error) {
      if (signal?.aborted) throw error
      return {
        source: 'gutenberg-zh', sourceLabel: '古腾堡 · 中文公版书', id: 'gutenberg-' + item.id, gutenbergId: item.id,
        title: item.title, author: item.author || '', pageUrl: GUTENBERG_BASE + '/ebooks/' + item.id,
        downloads: [], formats: [], size: '',
      }
    }
  }))
  return { query: q, source: 'gutenberg-zh', total: books.length, books }
}
