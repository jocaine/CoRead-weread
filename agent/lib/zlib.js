// Z-Library 镜像检索与下载（2026-12）
//
// 不翻墙路径：国内可达的 Z-Library 镜像最终会跳到带 JS 浏览器检查的域名
// （当前实测 zh.fuckanthropic.ru）。那个检查不是 Cloudflare 人机，而是一个
// SHA1 工作量题：页内常量 C + 递增 i，找到 sha1(C+i) 第 15/16 字节为 0xb0/0x0b，
// 然后带上 c_token=C+i 与 c_time Cookie 重新请求即可通过（实测 ~120ms）。
//
// 搜索：GET <mirror>/s/<query> → HTML 里 <z-bookcard id=... href="/book/..." download="/dl/TOKEN"
//       extension="epub" filesize="2.09 MB" year="..." language="..." ...>，书卡内
//       <div slot="title">、<div slot="author">；download 是可直接下载的相对地址。
// 下载：GET <mirror>/dl/TOKEN → 302 到 cdl.ncdn.ec 的公开 CDN → 电子书文件（实测匿名可用）。
// 匿名每日大概 5 次额度；用完后返回的不是文件（HTML 提示），由调用方报错提示。
//
// 镜像会换域名：候选列表下面维护，先并发试通一个；下载地址只接受这些镜像主机 + /dl/TOKEN。

import { createHash } from 'crypto'
import { publicReadingUrl } from './reading-source.js'

export const ZLIB_MIRRORS = [
  'https://zh.fuckanthropic.ru',
  'https://z-lib.by',
  'https://zlib.ch',
  'https://zlib.re',
  'https://zh.z-lib.rest',
  'https://intl.su',
]
export const ZLIB_MIRROR_HOSTS = new Set(ZLIB_MIRRORS.map(base => new URL(base).hostname.toLowerCase()))
export const ZLIB_MAX_BYTES = 300 * 1024 * 1024
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 CoRead/2.0'
const CHALLENGE_CACHE = new Map()

export function makeZlibSession() {
  return { base: '', jar: new Map(), verifiedAt: 0 }
}
const defaultSession = makeZlibSession()

function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return m } })
    .replace(/&#(\d+);/g, (m, dec) => { try { return String.fromCodePoint(Number(dec)) } catch { return m } })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (m, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()] || m)
}

function cleanText(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function cookieHeader(jar) {
  return [...jar].map(([k, v]) => k + '=' + v).join('; ')
}

function absorbCookies(jar, response) {
  let list = []
  try {
    list = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean)
  } catch {}
  for (const raw of list) {
    const text = String(raw || '')
    const kv = text.split(';')[0]
    const idx = kv.indexOf('=')
    if (idx <= 0) continue
    const name = kv.slice(0, idx).trim()
    const value = kv.slice(idx + 1).trim()
    if (value === 'null' || /expires=\s*thu,\s*01\s*jan\s*1970/i.test(text) || /max-age=0\b/i.test(text)) jar.delete(name)
    else jar.set(name, value)
  }
}

/** 解 Z-Library 镜像的浏览器检查：找 i 使 sha1(C+i) 的字节 14/15 为 0xb0/0x0b，写 c_token/c_time Cookie。 */
export function solveZlibChallenge(text, jar) {
  const match = String(text || '').match(/a0_0x2a54=\[\s*'([0-9A-Fa-f]+)'/)
  if (!match) return false
  const C = match[1]
  // 页面脚本是 const n1 = parseInt('0x' + c[0])：从常量首字符取要检查的字节下标（首字符不同则下标不同，不是固定 14）。
  const offset = parseInt(C[0], 16)
  if (!Number.isInteger(offset) || offset < 0 || offset > 18) return false
  let found = CHALLENGE_CACHE.get(C)
  const check = n => {
    const digest = createHash('sha1').update(C + n).digest()
    return digest[offset] === 0xb0 && digest[offset + 1] === 0x0b
  }
  if (found === undefined || !check(found)) {
    found = -1
    for (let n = 0; n < 5_000_000; n++) {
      if (check(n)) { found = n; break }
    }
    if (found < 0) return false
    CHALLENGE_CACHE.set(C, found)
  }
  jar.set('c_token', C + found)
  jar.set('c_time', '1.234')
  return true
}

function isMirrorHost(host) {
  return ZLIB_MIRROR_HOSTS.has(String(host || '').toLowerCase())
}

/** 只接受我们配置的 Z-Library 镜像的 /dl/TOKEN 地址。 */
export function isZlibDownloadUrl(raw) {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    if (!isMirrorHost(url.hostname)) return false
    return /^\/dl\/[A-Za-z0-9_-]+$/.test(url.pathname)
  } catch { return false }
}

function decodeAttr(attrs, name) {
  const m = String(attrs || '').match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"', 'i'))
  return m ? decodeEntities(m[1]) : ''
}

/** 解析 Z-Library 搜索结果页里的 <z-bookcard>。 */
export function parseZlibSearch(html, pageUrl, { limit = 4 } = {}) {
  const pageSize = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 4)))
  const out = []
  const seen = new Set()
  for (const m of String(html || '').matchAll(/<z-bookcard\b([^>]*)>([\s\S]*?)<\/z-bookcard>/gi)) {
    if (out.length >= pageSize) break
    const attrs = m[1]
    const inner = m[2]
    if (decodeAttr(attrs, 'deleted') === '1') continue
    const dl = decodeAttr(attrs, 'download')
    if (!dl) continue
    let downloadUrl = ''
    let pageLink = ''
    try {
      downloadUrl = new URL(dl, pageUrl).href
      const href = decodeAttr(attrs, 'href')
      pageLink = href ? new URL(href, pageUrl).href : ''
    } catch { continue }
    if (!isZlibDownloadUrl(downloadUrl)) continue
    const title = cleanText((inner.match(/<div[^>]*slot=["']title["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1])
    if (!title) continue
    const author = cleanText((inner.match(/<div[^>]*slot=["']author["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1])
    const ext = decodeAttr(attrs, 'extension').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)
    const token = dl.split('/').pop()
    if (!token || seen.has(token)) continue
    seen.add(token)
    const formats = ext ? [ext.toUpperCase()] : []
    const importable = ['epub', 'pdf', 'mobi'].includes(ext)
    out.push({
      source: 'zlib', sourceLabel: 'Z-Library',
      id: 'zlib:' + token, rawId: token,
      title: title.slice(0, 200),
      author: author.slice(0, 120),
      pageUrl: pageLink,
      downloads: [{ url: downloadUrl, label: ext ? '下载 ' + ext.toUpperCase() : '下载文件' }],
      formats,
      size: decodeAttr(attrs, 'filesize').slice(0, 24),
      importable,
    })
  }
  return out
}

/** 搜索页自己报的总页数（pagerOptions.pagesTotal）；没有时退回到页面里出现过的最大页码。 */
function parseZlibTotalPages(html, currentPage = 1) {
  const text = String(html || '')
  const current = Math.max(1, Math.trunc(Number(currentPage) || 1))
  const m = text.match(/pagesTotal\s*[:=]\s*(\d+)/i)
  let total = m ? Number(m[1]) : 0
  if (!Number.isFinite(total) || total < 1) {
    total = current
    for (const hit of text.matchAll(/[?&]page=(\d+)/g)) {
      const n = Number(hit[1])
      if (Number.isFinite(n) && n > total) total = n
    }
  }
  return Math.min(500, Math.max(current, Math.trunc(total) || current))
}

async function rawRequest(session, url, { fetchImpl, signal, timeoutMs, accept, withCookies }) {
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 20000))
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Accept: accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }
  if (withCookies && session.jar.size) headers.Cookie = cookieHeader(session.jar)
  let response
  try {
    response = await fetchImpl(url, { redirect: 'manual', headers, signal: combined })
  } catch (error) {
    if (signal?.aborted) throw error
    throw Error('Z-Library 这次没有响应。')
  }
  if (withCookies) absorbCookies(session.jar, response)
  const buf = Buffer.from(await response.arrayBuffer())
  return { status: response.status, location: response.headers.get('location'), headers: response.headers, buf }
}

async function fetchWithChallenge(session, url, { fetchImpl, signal, timeoutMs, accept, withCookies = true, maxBytes = ZLIB_MAX_BYTES } = {}) {
  let current = url
  for (let hop = 0; hop < 8; hop++) {
    const page = await rawRequest(session, current, { fetchImpl, signal, timeoutMs, accept, withCookies })
    if (page.buf.length > maxBytes) throw Error('Z-Library 返回的文件太大了。')
    if (page.status === 503) {
      // 常量在页面脚本靠后的位置（前面是一整段 SHA1 实现），要读足够长的前缀。
      const text = page.buf.toString('utf8', 0, Math.min(page.buf.length, 65536))
      if (/Checking your browser/.test(text) && withCookies && solveZlibChallenge(text, session.jar)) continue
      throw Error('Z-Library 这次没有响应。')
    }
    if ([301, 302, 303, 307, 308].includes(page.status) && page.location) {
      let next = ''
      try { next = new URL(page.location, current).href } catch { throw Error('Z-Library 返回了不合法的跳转地址。') }
      let safe = ''
      try { safe = publicReadingUrl(next).href } catch { throw Error('Z-Library 返回了不安全的跳转地址。') }
      current = safe
      // Cookie 只发给镜像主机；转到 CDN 后不带。
      withCookies = isMirrorHost(new URL(current).hostname)
      continue
    }
    return { ...page, url: current }
  }
  throw Error('Z-Library 跳转次数过多。')
}

/** 搜索 Z-Library：先试当前/首选镜像（避免其他镜像空页抢答），失败再并发试其余候选。 */
export async function searchZlibBooks(query, { limit = 4, page = 1, fetchImpl = globalThis.fetch, signal, timeoutMs = 12000, mirrors = ZLIB_MIRRORS, session = defaultSession } = {}) {
  const q = String(query || '').trim()
  if (!q) throw Error('需要提供书名、作者或关键词')
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const pageSize = Math.min(20, Math.max(1, Math.trunc(Number(limit) || 4)))
  const pageNo = Math.max(1, Math.min(500, Math.trunc(Number(page) || 1)))
  const list = Array.isArray(mirrors) && mirrors.length ? mirrors : ZLIB_MIRRORS
  async function attempt(base) {
    const local = makeZlibSession()
    local.base = base
    const url = base.replace(/\/+$/, '') + '/s/' + encodeURIComponent(q) + (pageNo > 1 ? '?page=' + pageNo : '')
    const res = await fetchWithChallenge(local, url, { fetchImpl, signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
    if (res.status < 200 || res.status >= 300) throw Error('HTTP ' + res.status)
    const html = res.buf.toString('utf8')
    const books = parseZlibSearch(html, res.url, { limit: pageSize })
    const totalPages = parseZlibTotalPages(html, pageNo)
    local.base = new URL(res.url).origin
    local.verifiedAt = Date.now()
    return { books, next: pageNo < totalPages ? { page: pageNo + 1 } : null, totalPages, session: local }
  }
  const primary = session.base && list.includes(session.base) ? session.base : list[0]
  let winner = null
  try {
    winner = await attempt(primary)
  } catch (firstError) {
    if (signal?.aborted) throw firstError
    const rest = list.filter(base => base !== primary)
    const settled = rest.length ? await Promise.allSettled(rest.map(attempt)) : []
    const hit = settled.find(item => item.status === 'fulfilled')
    if (hit) winner = hit.value
  }
  if (!winner) {
    throw Error('Z-Library 这次没有响应。')
  }
  session.base = winner.session.base
  session.jar = winner.session.jar
  session.verifiedAt = winner.session.verifiedAt
  return { books: winner.books, next: winner.next, totalPages: winner.totalPages }
}

/** 服务端下载 Z-Library 的 /dl/TOKEN：自动过验证并跟随 302 到公开 CDN，返回文件字节。 */
export async function fetchZlibDownloadBytes(downloadUrl, { fetchImpl = globalThis.fetch, signal, timeoutMs = 60000, session = defaultSession, maxBytes = ZLIB_MAX_BYTES } = {}) {
  if (!isZlibDownloadUrl(downloadUrl)) throw Error('Z-Library 下载地址不合法。')
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const host = new URL(downloadUrl).hostname.toLowerCase()
  if (session.base && new URL(session.base).hostname.toLowerCase() !== host) {
    // 换镜像了：Cookie 本来就是各镜像自己的，清掉重新过验证即可。
    session.jar = new Map()
    session.base = new URL(downloadUrl).origin
  }
  const page = await fetchWithChallenge(session, downloadUrl, { fetchImpl, signal, timeoutMs, accept: 'application/octet-stream,*/*', withCookies: true, maxBytes })
  if (page.status < 200 || page.status >= 300) throw Error('Z-Library 下载失败（HTTP ' + page.status + '）。')
  const type = String(page.headers.get('content-type') || '').toLowerCase()
  if (type.includes('text/html')) {
    // 匿名每日额度用完/需要登录时，镜像会重定向到说明页而不是文件。
    throw Error('Z-Library 这次没有给出电子书文件：可能今日匿名下载额度已用完，请明天再试或登录 Z-Library 账号。')
  }
  return { bytes: page.buf, finalUrl: page.url }
}
