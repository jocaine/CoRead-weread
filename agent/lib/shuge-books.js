// 书格（shuge.org）中文古籍源（2026-12）
// 公开接口：WordPress REST 搜索 /wp-json/wp/v2/search?subtype=portfolio；详情页给下载入口。
// 书格自己写明只开放公共版权领域的古籍扫描件。这里只返回书目信息和书格页面上的下载链接，
// 不代下文件、不碰网盘、不绕下载页。

export const SHUGE_BASE = 'https://www.shuge.org'

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 CoRead/2.0',
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return match } })
    .replace(/&#(\d+);/g, (match, dec) => { try { return String.fromCodePoint(Number(dec)) } catch { return match } })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()] || match)
}

function stripTags(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function normalizeForMatch(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
}

function titleMatchRank(title, query) {
  const t = normalizeForMatch(title)
  const q = normalizeForMatch(query)
  if (!t || !q) return 0
  if (t === q) return 3
  if (t.startsWith(q)) return 2
  if (t.includes(q)) return 1
  return 0
}

export function shugeSlugFromUrl(raw) {
  const m = String(raw || '').match(/\/(?:view|portfolio)\/([A-Za-z0-9_-]+)/)
  return m ? m[1] : ''
}

function isAllowedDownloadUrl(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:') return false
    if (url.hostname === 's.shuge.org') return /^\/[A-Za-z0-9_-]+$/.test(url.pathname)
    if (url.hostname === 'shuge.hanjihebi.com') return url.pathname.length > 1
    return false
  } catch { return false }
}

async function fetchShugeText(url, { fetchImpl = globalThis.fetch, signal, timeoutMs = 12000, accept = 'text/html, application/json' } = {}) {
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 12000))
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(url, { headers: { ...HEADERS, Accept: accept }, signal: combined })
  } catch (error) {
    if (signal?.aborted) throw error
    throw Error('书格这次没有响应，请稍后再试。')
  }
  if (!response.ok) throw Error('书格返回 HTTP ' + response.status + '，请稍后再试。')
  const text = await response.text()
  if (!text) throw Error('书格返回了空内容。')
  return text
}

/** 从书格搜索 JSON 里整理候选，按书名匹配度排。 */
export function parseShugeSearchResults(payload, query = '') {
  const list = Array.isArray(payload) ? payload : []
  const items = []
  list.forEach((raw, index) => {
    const id = shugeSlugFromUrl(raw?.url)
    const title = stripTags(raw?.title)
    if (!id || !title) return
    items.push({ id, slug: id, title, pageUrl: String(raw?.url || SHUGE_BASE + '/view/' + id + '/'), rank: titleMatchRank(title, query), index })
  })
  items.sort((a, b) => b.rank - a.rank || a.title.length - b.title.length || a.index - b.index)
  return items.map(({ index, rank, ...item }) => item)
}

/** 解析书格详情页：标题、下载短链（带页面上的中文标签）、文件大小和是否 PDF。 */
export function parseShugeDetailHtml(html, slug, { fallbackTitle = '' } = {}) {
  const id = String(slug || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw Error('书格书目编号不合法。')
  const text = String(html || '')
  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  let title = stripTags(titleMatch ? titleMatch[1] : '').replace(/\s*[–—|]\s*书格\s*$/i, '').trim()
  if (!title) title = stripTags(fallbackTitle)

  const downloads = []
  const add = (rawUrl, label) => {
    const url = decodeEntities(rawUrl)
    if (!isAllowedDownloadUrl(url) || downloads.some(d => d.url === url)) return
    downloads.push({ url, label: stripTags(label).slice(0, 80) || '打开下载页' })
  }
  const anchorRe = /<a\b[^>]*?href=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi
  for (const match of text.matchAll(anchorRe)) {
    if (isAllowedDownloadUrl(decodeEntities(match[2]))) add(match[2], match[3])
  }
  for (const match of text.matchAll(/https:\/\/(?:s\.shuge\.org|shuge\.hanjihebi\.com)[^\s"'<>]+/g)) add(match[0], '打开下载页')

  const plain = stripTags(text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' '))
  const sizeMatch = plain.match(/文件大小\s*[：:]\s*([0-9.,]+\s*[TGMK]B?)/i)
  const formats = /PDF/i.test(plain) ? ['PDF'] : []
  return {
    source: 'shuge', id, slug: id, title,
    pageUrl: SHUGE_BASE + '/view/' + encodeURIComponent(id) + '/',
    downloads, formats,
    size: sizeMatch ? sizeMatch[1].replace(/\s+/g, '') : '',
  }
}

export async function getShugeBook(slug, { fetchImpl, signal, timeoutMs = 20000, fallbackTitle = '' } = {}) {
  const id = String(slug || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw Error('书格书目编号不合法。')
  const url = SHUGE_BASE + '/view/' + encodeURIComponent(id) + '/'
  const html = await fetchShugeText(url, { fetchImpl, signal, timeoutMs, accept: 'text/html' })
  return parseShugeDetailHtml(html, id, { fallbackTitle })
}

export async function searchShugeBooks(query, { limit = 4, fetchImpl, signal, timeoutMs = 12000, detailTimeoutMs = 18000 } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim()
  if (!q) throw Error('需要提供中文书名、作者或关键词')
  const pageSize = Math.min(4, Math.max(1, Math.trunc(Number(limit) || 4)))
  const perPage = Math.min(20, Math.max(8, pageSize * 2))
  const url = SHUGE_BASE + '/wp-json/wp/v2/search?' + new URLSearchParams({ search: q, subtype: 'portfolio', per_page: String(perPage) }).toString()
  const text = await fetchShugeText(url, { fetchImpl, signal, timeoutMs, accept: 'application/json' })
  let payload
  try { payload = JSON.parse(text) } catch { throw Error('书格搜索返回了无法解析的数据。') }
  const items = parseShugeSearchResults(payload, q).slice(0, pageSize)
  const books = await Promise.all(items.map(async item => {
    try {
      const detail = await getShugeBook(item.id, { fetchImpl, signal, timeoutMs: detailTimeoutMs, fallbackTitle: item.title })
      return { ...detail, title: detail.title || item.title }
    } catch (error) {
      if (signal?.aborted) throw error
      return { ...item, source: 'shuge', slug: item.id, downloads: [], formats: [], size: '' }
    }
  }))
  return { query: q, source: 'shuge', total: books.length, books }
}
