/** 固定范围正文获取。只读用户指定的地址，不执行页面脚本，也不拿搜索摘要冒充正文。 */
import dns from 'node:dns/promises'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

export const MAX_READING_CHARS = 80000
const MAX_BYTES = 4 * 1024 * 1024

export function publicReadingUrl(value) {
  const u = new URL(value)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || (u.port && !['80', '443'].includes(u.port))) {
    throw Error('代读只接受不带账号密码的普通网页地址。')
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.') && !net.isIP(host)) throw Error('不能代读本机或内网地址。')
  if (net.isIP(host) && !publicAddress(host)) throw Error('不能代读本机或内网地址。')
  return u
}

function publicAddress(ip) {
  if (ip.includes(':')) {
    if (ip.startsWith('::ffff:')) return false
    return /^2[0-9a-f]{3}:/i.test(ip)
  }
  const [a, b] = ip.split('.').map(Number)
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254
    || a === 172 && b >= 16 && b <= 31 || a === 192 && [0, 168].includes(b)
    || a === 100 && b >= 64 && b <= 127 || a === 198 && [18, 19].includes(b))
}

// 连接也使用已检查的解析结果，避免“检查时公网、实际连接时内网”的地址切换。
function pinnedFetch(u, addresses) {
  return new Promise((resolve, reject) => {
    const request = (u.protocol === 'https:' ? https : http).get(u, {
      headers: { 'user-agent': 'Mozilla/5.0', accept: 'text/html,application/json', 'accept-encoding': 'identity', referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(20000),
      lookup: (_host, options, callback) => options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family || net.isIP(addresses[0].address)),
    }, response => {
      const status = response.statusCode || 500
      resolve(new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(response), { status, headers: response.headers }))
    })
    request.on('error', reject)
  })
}

async function fetchPage(value, { fetchImpl, lookup = dns.lookup, checkStop = () => {} } = {}) {
  let u = publicReadingUrl(value)
  for (let redirects = 0; redirects <= 4; redirects++) {
    checkStop()
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
    if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw Error('不能代读本机或内网地址。')
    const response = fetchImpl ? await fetchImpl(u.href, { redirect: 'manual', signal: AbortSignal.timeout(20000) }) : await pinnedFetch(u, addresses)
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      u = publicReadingUrl(new URL(response.headers.get('location'), u).href)
      continue
    }
    if (!response.ok) throw Error(`文章获取失败（HTTP ${response.status}），可改为粘贴正文或选中引用后代读。`)
    const reader = response.body?.getReader()
    if (!reader) throw Error('网页没有可读正文。')
    const chunks = []; let bytes = 0
    try {
      for (;;) {
        checkStop()
        const { value: chunk, done } = await reader.read()
        if (done) break
        bytes += chunk.byteLength
        if (bytes > MAX_BYTES) throw Error('网页体积过大，请粘贴要读的正文范围。')
        chunks.push(Buffer.from(chunk))
      }
    } finally { await reader.cancel().catch(() => {}) }
    return { html: Buffer.concat(chunks).toString('utf8'), url: u.href }
  }
  throw Error('网页跳转过多，请粘贴正文。')
}

function entities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[code.toLowerCase()] || m
  })
}
export function htmlReadingText(html) {
  return entities(html.replace(/<(script|style|nav|footer|header)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br|\/p|\/div|\/section|\/h[1-6]|\/li)\b[^>]*>/gi, '\n\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function extractReadingPage(html, url) {
  const u = publicReadingUrl(url)
  const title = htmlReadingText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '')
    .replace(/\s*[-_]\s*哔哩哔哩(?:_bilibili)?\s*$/i, '').trim()
  if (u.hostname === 'www.bilibili.com' || u.hostname === 'bilibili.com') {
    const marker = /(?:window\.)?__INITIAL_STATE__\s*=\s*/g.exec(html)
    if (!marker) throw Error('B站没有返回文章正文，可能需要验证。请打开文章后粘贴正文代读。')
    const start = marker.index + marker[0].length
    let depth = 0, quoted = false, escape = false, end = -1
    for (let i = start; i < html.length; i++) {
      const c = html[i]
      if (quoted) { if (escape) escape = false; else if (c === '\\') escape = true; else if (c === '"') quoted = false }
      else if (c === '"') quoted = true
      else if (c === '{' || c === '[') depth++
      else if (c === '}' || c === ']') { if (--depth === 0) { end = i + 1; break } }
    }
    if (end < 0) throw Error('B站文章数据不完整，请粘贴正文。')
    const state = JSON.parse(html.slice(start, end))
    const parts = []; let images = 0
    function walk(o) {
      if (!o || typeof o !== 'object') return
      if (o.module_type === 'MODULE_TYPE_CONTENT') {
        for (const p of o.module_content?.paragraphs || []) {
          const nodes = (p.text || p.heading)?.nodes || []
          const text = nodes.map(n => n.word?.words || '').join('').trim()
          if (text) parts.push(text)
          if (p.pic || nodes.some(n => n.type !== 'TEXT_NODE_TYPE_WORD' && n.rich?.type === 'RICH_TEXT_NODE_TYPE_IMAGE')) images++
        }
        return
      }
      for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v)
    }
    walk(state)
    if (!parts.length) throw Error('该B站链接没有文章文字，视频、音频代读暂未接入。')
    return { title, text: parts.join('\n\n'), url, coverage: images ? `正文含 ${images} 处图片未读取；图片内容不在本次核查范围。` : '' }
  }
  const main = html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1\s*>/i)
  if (!main) throw Error('无法可靠识别这个网页的正文，请粘贴正文或选中引用后代读。')
  return { title, text: htmlReadingText(main[2]), url, coverage: '本次只读取网页可提取的文字，图片、音频及视频未读取。' }
}

export async function loadReadingUrl(value, deps = {}) {
  let u = publicReadingUrl(value)
  // 旧版 cv 地址经常只返回加载骨架；先解析到同一篇 opus，不取会截断长文的 desc 摘要。
  if (['www.bilibili.com', 'bilibili.com'].includes(u.hostname) && /^\/read\/cv\d+\/?$/.test(u.pathname)) {
    const id = u.pathname.match(/cv(\d+)/)[1]
    const { html } = await fetchPage(`https://api.bilibili.com/x/article/viewinfo?id=${id}`, deps)
    const info = JSON.parse(html)
    const opus = info.data?.opus_id
    if (!opus || !/^\d+$/.test(String(opus))) throw Error('无法定位这篇B站文章，请使用 opus 地址或粘贴正文。')
    u = new URL(`https://www.bilibili.com/opus/${opus}`)
  }
  const page = await fetchPage(u.href, deps)
  const source = extractReadingPage(page.html, page.url)
  if (source.text.length < 80) throw Error('取得的文字太少，不能确认已读到正文，请粘贴指定范围。')
  return source
}
