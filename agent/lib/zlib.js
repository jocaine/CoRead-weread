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
// 匿名下载额度按 IP 计（所有镜像共用同一套后端）≈ 5 次/日；用完后返回的不是文件（HTML 提示）。
// 同一本书的 /dl/TOKEN 在各镜像间通用，所以下载时当前镜像失败/额度提示会自动并发试其余镜像
// （每镜像独立会话；若连续几个镜像都报额度用完就提前结束，不再逐个等超时）。
//
// 镜像会换域名：候选列表下面维护，先试当前镜像，失败再并发试其余候选；
// 每本书记为它命中的镜像（mirror 字段），界面按镜像源分组显示；
// 下载地址只接受这些镜像主机 + /dl/TOKEN。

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

// 已登录 Z-Library 的账号 Cookie（由浏览器扩展从已登录的镜像页读取后交给后端保存）。
// 核心凭证是 remix_userid + remix_userkey；少数镜像用 zlibrary_session / remind_me。
// 只发给 ZLIB_MIRROR_HOSTS 里的镜像（不发 CDN），不写日志。
const AUTH_COOKIE_RE = /^(remix_userid|remix_userkey|zlibrary_session|remind_me)$/i
let authCookies = new Map()

/** 从对象 {name:value} 或 [{name,value}] 数组里挑出账号相关 Cookie。 */
function pickAuthCookies(input) {
  const next = new Map()
  const add = (rawName, rawValue) => {
    if (next.size >= 8) return
    const name = String(rawName || '').trim()
    if (!AUTH_COOKIE_RE.test(name)) return
    const value = String(rawValue == null ? '' : rawValue).replace(/[\r\n;]/g, '').trim()
    if (!value) return
    next.set(name, value.slice(0, 2048))
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue
      if (typeof item === 'string') { const i = item.indexOf('='); if (i > 0) add(item.slice(0, i), item.slice(i + 1)) }
      else add(item.name, item.value)
    }
  } else if (input && typeof input === 'object') {
    for (const [name, value] of Object.entries(input)) add(name, value)
  }
  return next
}

/** 设置登录态 Cookie（对象 {name:value} 或 [{name,value}] 数组）。返回实际收下的 Cookie 名。 */
export function setZlibAuthCookies(input) {
  const next = pickAuthCookies(input)
  // 没有任何可识别的账号 Cookie 时保留原有登录态（避免清空/误传把已记住的丢掉）。
  if (!next.size) return []
  authCookies = next
  return [...next.keys()]
}

export function clearZlibAuthCookies() { authCookies = new Map() }
export function getZlibAuthCookies() { return Object.fromEntries(authCookies) }
export function hasZlibAuthCookies() { return authCookies.size > 0 }

/** 把扩展送来的候选登录 Cookie 规整成 [{domain, cookies:{name:value}}]。
 *  新版扩展按域名分组（同一名字在不同域可能有新有旧，不能简单合并覆盖）；也兼容旧的对象/数组。 */
export function normalizeZlibAuthCandidates(input) {
  if (Array.isArray(input) && input.some(item => item && typeof item === 'object' && item.cookies && typeof item.cookies === 'object')) {
    const out = []
    const seen = new Set()
    for (const item of input) {
      if (!item || typeof item !== 'object' || !item.cookies || typeof item.cookies !== 'object') continue
      const map = pickAuthCookies(item.cookies)
      if (!map.size) continue
      const domain = String(item.domain || '').trim().toLowerCase().slice(0, 100)
      const key = domain + '|' + [...map.entries()].map(([k, v]) => k + '=' + v).join('&')
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ domain, cookies: Object.fromEntries(map) })
    }
    return out
  }
  const map = pickAuthCookies(input)
  return map.size ? [{ domain: '', cookies: Object.fromEntries(map) }] : []
}

/** 拿候选 Cookie 去问 Z-Library 的「当前用户」接口，确认这组登录态是不是真的有效。
 *  返回 { ok, checked }：checked=false 表示接口没给出可判定的 JSON（网络/反爬），不代表凭证无效。 */
export async function checkZlibAuth(cookies, host, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const map = pickAuthCookies(cookies)
  if (!map.size || !host || typeof fetchImpl !== 'function') return { ok: false, checked: false }
  try {
    const res = await fetchImpl('https://' + String(host) + '/eapi/user/profile', {
      headers: { 'User-Agent': UA, Accept: 'application/json', Cookie: cookieHeader(map) },
      signal: AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 8000)),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    if (!json || typeof json !== 'object') return { ok: false, checked: false }
    const ok = json.success === 1 || json.success === true || !!(json.user && typeof json.user === 'object')
    return { ok, checked: true, ...(ok && json.user && json.user.id != null ? { userId: json.user.id } : {}), ...(json.error ? { error: String(json.error).slice(0, 80) } : {}) }
  } catch {
    return { ok: false, checked: false }
  }
}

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
  // 命中的镜像主机（结果页最终地址）：每条书都带上，界面按镜像源分组。
  let mirror = ''
  try { mirror = new URL(pageUrl).hostname.toLowerCase() } catch {}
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
      source: 'zlib', sourceLabel: 'Z-Library', mirror,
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
  if (withCookies) {
    // 已保存的账号 Cookie + 本次会话（挑战 c_token 等）。会话里的同名值更新时以会话为准。
    const merged = new Map(authCookies)
    for (const [k, v] of session.jar) merged.set(k, v)
    if (merged.size) headers.Cookie = cookieHeader(merged)
  }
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
  let mirror = ''
  try { mirror = new URL(winner.session.base).hostname.toLowerCase() } catch {}
  return { books: winner.books, next: winner.next, totalPages: winner.totalPages, mirror }
}

/** 服务端下载 Z-Library 的 /dl/TOKEN：自动过验证并跟随 302 到公开 CDN，返回文件字节。
 *  当前镜像返回额度提示/失败时，拿同一 token 并发试其余候选镜像（每个镜像用全新 Cookie 会话）；
 *  镜像只是入口，额度按 IP 共用——所以连续 3 个镜像都报额度用完就提前结束，
 *  并发上限 4、单个备选镜像最多等 12 秒、备选阶段总预算 24 秒，避免“正在导入”卡几分钟。 */
export async function fetchZlibDownloadBytes(downloadUrl, { fetchImpl = globalThis.fetch, signal, timeoutMs = 60000, session = defaultSession, maxBytes = ZLIB_MAX_BYTES, mirrors = ZLIB_MIRRORS } = {}) {
  if (!isZlibDownloadUrl(downloadUrl)) throw Error('Z-Library 下载地址不合法。')
  if (typeof fetchImpl !== 'function') throw Error('当前环境没有可用的联网功能。')
  const first = new URL(downloadUrl)
  const token = first.pathname.split('/').pop()
  const candidates = [first.href]
  for (const base of (Array.isArray(mirrors) ? mirrors : [])) {
    try {
      const origin = new URL(base).origin
      if (origin === first.origin) continue
      const candidate = new URL('/dl/' + token, origin).href
      if (!candidates.includes(candidate)) candidates.push(candidate)
    } catch {}
  }
  const ac = new AbortController()
  const onOuterAbort = () => ac.abort()
  if (signal) {
    if (signal.aborted) ac.abort()
    else signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  const adopt = local => {
    session.base = local.base
    session.jar = local.jar
    session.verifiedAt = Date.now()
  }
  // 每个镜像各自一份 Cookie（挑战解和登录态都分域名），不能拿上一个镜像的会话去发。
  const attempt = async (candidate, ms) => {
    const local = makeZlibSession()
    local.base = new URL(candidate).origin
    try {
      const page = await fetchWithChallenge(local, candidate, { fetchImpl, signal: ac.signal, timeoutMs: ms, accept: 'application/octet-stream,*/*', withCookies: true, maxBytes })
      const type = String(page.headers.get('content-type') || '').toLowerCase()
      if (page.status >= 200 && page.status < 300 && !type.includes('text/html')) {
        return { ok: true, bytes: page.buf, finalUrl: page.url, mirror: new URL(local.base).hostname.toLowerCase(), session: local }
      }
      // 匿名每日额度用完/需要登录时，镜像会重定向到说明页（text/html）而不是文件。
      return { ok: false, quota: type.includes('text/html'), error: Error('Z-Library 下载失败（HTTP ' + page.status + '）。') }
    } catch (error) {
      if (signal?.aborted) throw error
      return { ok: false, quota: false, error }
    }
  }
  const quotaError = () => Error('Z-Library 这次没有给出电子书文件：可能今日匿名下载额度已用完（额度按 IP 计，换镜像不会增加），请明天再试或登录 Z-Library 账号。')
  try {
    if (signal?.aborted) throw Error('Z-Library 下载已取消。')
    // 先试结果自带的镜像；它成功就结束，不打包打扰其他镜像。
    const primary = await attempt(candidates[0], timeoutMs)
    if (primary.ok) {
      adopt(primary.session)
      return { bytes: primary.bytes, finalUrl: primary.finalUrl, mirror: primary.mirror }
    }
    let quotaHits = primary.quota ? 1 : 0
    let lastError = primary.error
    const fallback = candidates.slice(1)
    if (fallback.length) {
      // 备选镜像并发试：上限 4 个，单个最多 12 秒，总预算 24 秒；连续 3 个报额度用完就提前结束。
      let cursor = 0
      let winner = null
      const deadline = Date.now() + 24000
      const timer = setTimeout(() => ac.abort(), 24000)
      try {
        const worker = async () => {
          for (;;) {
            if (ac.signal.aborted || winner) return
            if (Date.now() > deadline) return
            const index = cursor++
            if (index >= fallback.length) return
            const result = await attempt(fallback[index], Math.min(12000, timeoutMs))
            if (result.ok) {
              if (!winner) { winner = result; ac.abort() }
              return
            }
            if (result.quota) {
              quotaHits++
              if (quotaHits >= 3) ac.abort()
            }
            if (result.error) lastError = result.error
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, fallback.length) }, () => worker()))
      } finally {
        clearTimeout(timer)
      }
      if (winner) {
        adopt(winner.session)
        return { bytes: winner.bytes, finalUrl: winner.finalUrl, mirror: winner.mirror }
      }
    }
    if (quotaHits > 0) throw quotaError()
    throw lastError || Error('Z-Library 这次没有响应。')
  } finally {
    signal?.removeEventListener?.('abort', onOuterAbort)
  }
}
