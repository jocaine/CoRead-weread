import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'crypto'
import {
  parseZlibSearch, solveZlibChallenge, isZlibDownloadUrl,
  searchZlibBooks, fetchZlibDownloadBytes, makeZlibSession, ZLIB_MIRRORS,
  setZlibAuthCookies, clearZlibAuthCookies, normalizeZlibAuthCandidates, checkZlibAuth,
} from '../lib/zlib.js'

const CHALLENGE_C = '5ABCDEF0123456789ABCDEF0123456789ABCDEF0'
// 这个挑战要求 sha1(C+i) 的第 offset（C 首字符十六进制：'5' → 5）字节为 0xb0、下一字节为 0x0b。
function findChallengeAnswer(C) {
  const offset = parseInt(C[0], 16)
  for (let i = 0; i < 2_000_000; i++) {
    const d = createHash('sha1').update(C + i).digest()
    if (d[offset] === 0xb0 && d[offset + 1] === 0x0b) return i
  }
  throw new Error('no answer')
}
const ANSWER = findChallengeAnswer(CHALLENGE_C)
const CHALLENGE_HTML = '<html><head><title>Checking your browser ...</title></head><body><script>const a0_0x2a54=[\'' + CHALLENGE_C + '\'];window.onload=function(){}</script></body></html>'

const BOOKCARD_EPUB = '<div class="book-item"><z-bookcard id="18251082" isbn="9787208171336" href="/book/XW2dKZ43MK/book.html" download="/dl/1XjRe3A5X4" deleted="0" publisher="上海人民出版社" language="中文" year="2021" extension="epub" filesize="2.09 MB" rating="5.0" quality="5"><div slot="title">置身事内：中国政府与经济发展</div><div slot="author">兰小欢</div></z-bookcard></div>'
const BOOKCARD_AZW3 = '<div class="book-item"><z-bookcard id="2" href="/book/abc/book.html" download="/dl/a9nvWjW396" deleted="0" extension="azw3" filesize="1 MB"><div slot="title">置身事内</div><div slot="author">兰小欢</div></z-bookcard></div>'
const BOOKCARD_DELETED = '<z-bookcard id="3" href="/book/x/x.html" download="/dl/deleted" deleted="1" extension="epub"><div slot="title">已删除</div></z-bookcard>'

const response = (body, init = {}) => new Response(body, { status: init.status || 200, headers: init.headers || {} })

test('Z-Library 挑战解：按常量首字符取偏移（不是写死 14），写出 c_token/c_time Cookie', () => {
  const jar = new Map()
  assert.equal(solveZlibChallenge(CHALLENGE_HTML, jar), true)
  assert.equal(jar.get('c_token'), CHALLENGE_C + ANSWER)
  assert.equal(jar.get('c_time'), '1.234')
  assert.equal(solveZlibChallenge('<html>no challenge</html>', new Map()), false)
  // 首字符 E → offset 14 的常量也能解
  const C2 = 'E89E04DDD91FB6B850919DD8AE985B33984A6C65'
  const jar2 = new Map()
  assert.equal(solveZlibChallenge('a0_0x2a54=[\'' + C2 + '\']', jar2), true)
  const token = jar2.get('c_token')
  assert.ok(token.startsWith(C2))
  const i = Number(token.slice(C2.length))
  const d = createHash('sha1').update(C2 + i).digest()
  assert.equal(d[14], 0xb0)
  assert.equal(d[15], 0x0b)
})

test('Z-Library 搜索页解析：z-bookcard 的 title/author/extension/download 转成统一书目', () => {
  const html = '<div id="searchResultBox">' + BOOKCARD_EPUB + BOOKCARD_AZW3 + BOOKCARD_DELETED + '</div>'
  const books = parseZlibSearch(html, 'https://zh.fuckanthropic.ru/s/test', { limit: 4 })
  assert.equal(books.length, 2, 'deleted=1 的被跳过')
  const b = books[0]
  assert.equal(b.source, 'zlib')
  assert.equal(b.sourceLabel, 'Z-Library')
  assert.equal(b.id, 'zlib:1XjRe3A5X4')
  assert.equal(b.rawId, '1XjRe3A5X4')
  assert.equal(b.title, '置身事内：中国政府与经济发展')
  assert.equal(b.author, '兰小欢')
  assert.equal(b.pageUrl, 'https://zh.fuckanthropic.ru/book/XW2dKZ43MK/book.html')
  assert.deepEqual(b.formats, ['EPUB'])
  assert.equal(b.size, '2.09 MB')
  assert.equal(b.importable, true)
  assert.deepEqual(b.downloads, [{ url: 'https://zh.fuckanthropic.ru/dl/1XjRe3A5X4', label: '下载 EPUB' }])

  const azw = books[1]
  assert.deepEqual(azw.formats, ['AZW3'])
  assert.equal(azw.importable, false, 'AZW3 阅读器不支持直接导入')
  assert.deepEqual(azw.downloads, [{ url: 'https://zh.fuckanthropic.ru/dl/a9nvWjW396', label: '下载 AZW3' }])
})

test('Z-Library 下载地址白名单：只接受镜像主机的 /dl/TOKEN', () => {
  assert.equal(isZlibDownloadUrl('https://zh.fuckanthropic.ru/dl/1XjRe3A5X4'), true)
  assert.equal(isZlibDownloadUrl('https://zlib.ch/dl/abc_-9'), true)
  assert.equal(isZlibDownloadUrl('https://evil.example.com/dl/abc'), false)
  assert.equal(isZlibDownloadUrl('https://zh.fuckanthropic.ru/books/1.epub'), false)
  assert.equal(isZlibDownloadUrl('https://zh.fuckanthropic.ru/dl/a/b'), false)
  assert.equal(isZlibDownloadUrl('javascript:alert(1)'), false)
  assert.ok(ZLIB_MIRRORS.every(u => u.startsWith('https://')))
})

test('searchZlibBooks：过挑战后带 Cookie 再请求，返回书目；首选失败再试候选镜像', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, cookie: String((init.headers && init.headers.Cookie) || '') })
    if (u.startsWith('https://zh.fuckanthropic.ru/s/')) {
      if (!/_token=/.test(calls[0].cookie) && !/c_token=/.test(String(init.headers.Cookie || ''))) {
        return response(CHALLENGE_HTML, { status: 503 })
      }
      return response('<title>置身事内：在 Z-Library 上搜索</title>' + BOOKCARD_EPUB + BOOKCARD_AZW3)
    }
    throw Error('unexpected ' + u)
  }
  const { books } = await searchZlibBooks('置身事内', { limit: 4, fetchImpl, mirrors: ['https://zh.fuckanthropic.ru'], session: makeZlibSession() })
  assert.equal(books.length, 2)
  assert.equal(books[0].title, '置身事内：中国政府与经济发展')
  assert.equal(books[0].importable, true)
  assert.equal(calls.length, 2, '挑战 503 + 带 Cookie 重试')
  assert.match(calls[1].cookie, new RegExp('c_token=' + CHALLENGE_C + ANSWER))

  // 首选镜像挂掉 → 并发试其余镜像
  const fallbackCalls = []
  const fallbackFetch = async (url, init = {}) => {
    const u = String(url)
    fallbackCalls.push(u)
    if (u.startsWith('https://z-lib.by/')) throw new TypeError('fetch failed')
    if (u.startsWith('https://zlib.ch/s/')) return response(BOOKCARD_EPUB)
    throw new TypeError('fetch failed')
  }
  const fb = await searchZlibBooks('置身事内', { limit: 2, fetchImpl: fallbackFetch, mirrors: ['https://z-lib.by', 'https://zlib.ch'], session: makeZlibSession() })
  assert.equal(fb.books.length, 1)
  assert.ok(fallbackCalls.includes('https://zlib.ch/s/' + encodeURIComponent('置身事内')))
})

test('searchZlibBooks 分页：page=N 请求 ?page=N，按 pagesTotal 判断总页数与还有没有下一页', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    const u = String(url)
    urls.push(u)
    return response(BOOKCARD_EPUB + '<script>var pagerOptions = { pagesTotal: 4, pageCurrent: 1 };</script>')
  }
  const page1 = await searchZlibBooks('置身事内', { limit: 4, fetchImpl, mirrors: ['https://zh.fuckanthropic.ru'], session: makeZlibSession() })
  assert.deepEqual(page1.next, { page: 2 })
  assert.equal(page1.totalPages, 4)
  const page4 = await searchZlibBooks('置身事内', { limit: 4, page: 4, fetchImpl, mirrors: ['https://zh.fuckanthropic.ru'], session: makeZlibSession() })
  assert.equal(urls[1], 'https://zh.fuckanthropic.ru/s/' + encodeURIComponent('置身事内') + '?page=4')
  assert.equal(page4.books.length, 1)
  assert.equal(page4.totalPages, 4)
  assert.equal(page4.next, null, '已经是最后一页')
})

test('fetchZlibDownloadBytes：自动过挑战、跟随 302 到公开 CDN 并返回文件字节；不把 Cookie 发给 CDN', async () => {
  const calls = []
  const bytes = Buffer.from('PK\x03\x04fake-epub-bytes')
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    const cookie = String((init.headers && init.headers.Cookie) || '')
    calls.push({ url: u, cookie })
    if (u === 'https://zh.fuckanthropic.ru/dl/1XjRe3A5X4') {
      if (!/c_token=/.test(cookie)) return response(CHALLENGE_HTML, { status: 503 })
      return response('', { status: 302, headers: { Location: 'https://cdl.ncdn.ec/books-files/abc/redirection?filename=x.epub' } })
    }
    if (u.startsWith('https://cdl.ncdn.ec/books-files/')) {
      assert.equal(cookie, '', 'CDN 请求不带镜像 Cookie')
      return response(bytes, { headers: { 'Content-Type': 'application/epub+zip' } })
    }
    throw Error('unexpected ' + u)
  }
  const out = await fetchZlibDownloadBytes('https://zh.fuckanthropic.ru/dl/1XjRe3A5X4', { fetchImpl, session: makeZlibSession() })
  assert.deepEqual(out.bytes, bytes)
  assert.equal(out.finalUrl, 'https://cdl.ncdn.ec/books-files/abc/redirection?filename=x.epub')
  assert.equal(calls.length, 3, '挑战 503 → 带 Cookie 下载 302 → CDN 200')
})

test('fetchZlibDownloadBytes：下载额度用完返回 HTML 时给明确提示；非法地址拒绝', async () => {
  await assert.rejects(() => fetchZlibDownloadBytes('https://evil.example.com/dl/x', { fetchImpl: async () => response(''), session: makeZlibSession() }), /下载地址不合法/)
  const fetchImpl = async url => {
    if (String(url).includes('/dl/')) return response('', { status: 302, headers: { Location: 'https://cdl.ncdn.ec/limit' } })
    return response('<html><title>Z-Library</title>每日下载限制</html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  }
  await assert.rejects(() => fetchZlibDownloadBytes('https://zh.fuckanthropic.ru/dl/token123', { fetchImpl, session: makeZlibSession() }), /匿名下载额度|登录 Z-Library/)
})

test('Z-Library 结果带镜像源；下载额度用完时同一 token 换镜像重试并成功', async () => {
  const books = parseZlibSearch(BOOKCARD_EPUB, 'https://zlib.ch/s/test', { limit: 4 })
  assert.equal(books[0].mirror, 'zlib.ch')
  assert.ok(ZLIB_MIRRORS.length <= 6, '只保留几个候选镜像，失效时手动替换')
  assert.ok(ZLIB_MIRRORS.includes('https://zh.fuckanthropic.ru'))
  assert.ok(ZLIB_MIRRORS.every(u => u.startsWith('https://')))

  const bytes = Buffer.from('PK\x03\x04fake-epub-bytes')
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    calls.push(u)
    if (u === 'https://zlib.ch/dl/1XjRe3A5X4') {
      return response('<html><title>Z-Library</title>今日匿名下载额度已用完</html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    }
    if (u === 'https://z-lib.by/dl/1XjRe3A5X4') {
      return response('', { status: 302, headers: { Location: 'https://cdl.ncdn.ec/books-files/abc/redirection?filename=x.epub' } })
    }
    if (u.startsWith('https://cdl.ncdn.ec/')) return response(bytes, { headers: { 'Content-Type': 'application/epub+zip' } })
    throw new TypeError('fetch failed ' + u)
  }
  const out = await fetchZlibDownloadBytes('https://zlib.ch/dl/1XjRe3A5X4', {
    fetchImpl, session: makeZlibSession(), mirrors: ['https://zlib.ch', 'https://z-lib.by'],
  })
  assert.deepEqual(out.bytes, bytes)
  assert.equal(out.mirror, 'z-lib.by')
  assert.ok(calls.includes('https://z-lib.by/dl/1XjRe3A5X4'), '拿同一 token 去下一个镜像重试')
})

test('下载回退并发：主镜像额度提示后，其他镜像成功即返回，不被挂住的镜像拖住；连续额度提示提前结束', async () => {
  const bytes = Buffer.from('PK\x03\x04ok')
  let slowAborted = false
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u === 'https://zlib.ch/dl/T') return response('<html>limit</html>', { headers: { 'Content-Type': 'text/html' } })
    if (u === 'https://slow.example/dl/T') {
      return await new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => { slowAborted = true; reject(new Error('aborted')) })
      })
    }
    if (u === 'https://fast.example/dl/T') return response('', { status: 302, headers: { Location: 'https://cdl.ncdn.ec/f' } })
    if (u.startsWith('https://cdl.ncdn.ec/')) return response(bytes, { headers: { 'Content-Type': 'application/epub+zip' } })
    throw new Error('unexpected ' + u)
  }
  const started = Date.now()
  const out = await fetchZlibDownloadBytes('https://zlib.ch/dl/T', {
    fetchImpl, session: makeZlibSession(), mirrors: ['https://zlib.ch', 'https://slow.example', 'https://fast.example'], timeoutMs: 3000,
  })
  assert.deepEqual(out.bytes, bytes)
  assert.equal(out.mirror, 'fast.example')
  assert.ok(Date.now() - started < 1000, '并发回退不被挂住的镜像拖到超时')
  assert.equal(slowAborted, true, '成功后其余镜像请求被取消')

  // 连续 3 个镜像都报额度用完 → 提前结束，不等其余镜像
  const quotaCalls = []
  const quotaFetch = async url => {
    quotaCalls.push(String(url))
    if (String(url).includes('/dl/')) return response('<html>limit</html>', { headers: { 'Content-Type': 'text/html' } })
    throw new Error('unexpected ' + url)
  }
  await assert.rejects(() => fetchZlibDownloadBytes('https://zlib.ch/dl/T', {
    fetchImpl: quotaFetch, session: makeZlibSession(),
    mirrors: ['https://zlib.ch', 'https://a.example', 'https://b.example', 'https://c.example', 'https://d.example', 'https://e.example'],
    timeoutMs: 3000,
  }), /额度已用完（额度按 IP 计，换镜像不会增加）/)
  assert.ok(quotaCalls.length < 12, '连续 3 个额度提示后不再尝试全部镜像: ' + quotaCalls.length)
})

test('已记住的 Z-Library 账号 Cookie 只发给镜像主机，不发给 CDN', async () => {
  try {
    const names = setZlibAuthCookies([
      { name: 'remix_userid', value: '123' }, { name: 'remix_userkey', value: 'sekret' }, { name: 'siteLanguage', value: 'zh' },
    ])
    assert.deepEqual(names.sort(), ['remix_userid', 'remix_userkey'])
    const seen = []
    const bytes = Buffer.from('PK\x03\x04ok')
    const fetchImpl = async (url, init = {}) => {
      const u = String(url)
      const cookie = String((init.headers && init.headers.Cookie) || '')
      seen.push({ url: u, cookie })
      if (u === 'https://zlib.ch/dl/T1') return response('', { status: 302, headers: { Location: 'https://cdl.ncdn.ec/x' } })
      if (u.startsWith('https://cdl.ncdn.ec/')) return response(bytes, { headers: { 'Content-Type': 'application/epub+zip' } })
      throw Error('unexpected ' + u)
    }
    const out = await fetchZlibDownloadBytes('https://zlib.ch/dl/T1', { fetchImpl, session: makeZlibSession(), mirrors: ['https://zlib.ch'] })
    assert.deepEqual(out.bytes, bytes)
    const mirrorCall = seen.find(x => x.url === 'https://zlib.ch/dl/T1')
    assert.match(mirrorCall.cookie, /remix_userid=123/)
    assert.match(mirrorCall.cookie, /remix_userkey=sekret/)
    assert.ok(!/siteLanguage/.test(mirrorCall.cookie), '不认识的 Cookie 不收')
    const cdnCall = seen.find(x => x.url.startsWith('https://cdl.ncdn.ec/'))
    assert.equal(cdnCall.cookie, '', 'CDN 请求不带账号 Cookie')
  } finally { clearZlibAuthCookies() }
})

test('登录态候选按域名分组保留；checkZlibAuth 能分辨有效、无效和校验不可用', async () => {
  const cands = normalizeZlibAuthCandidates([
    { domain: 'z-lib.by', cookies: { remix_userid: '1', remix_userkey: 'old', _ga: 'x' } },
    { domain: 'z-library.sk', cookies: { remix_userid: '2', remix_userkey: 'new' } },
    { domain: 'empty.example', cookies: { other: 'x' } },
  ])
  assert.deepEqual(cands, [
    { domain: 'z-lib.by', cookies: { remix_userid: '1', remix_userkey: 'old' } },
    { domain: 'z-library.sk', cookies: { remix_userid: '2', remix_userkey: 'new' } },
  ])
  assert.deepEqual(normalizeZlibAuthCandidates({ remix_userid: '3', remix_userkey: 'k' }), [
    { domain: '', cookies: { remix_userid: '3', remix_userkey: 'k' } },
  ])
  const good = await checkZlibAuth({ remix_userid: '3', remix_userkey: 'k' }, 'zh.fuckanthropic.ru', { fetchImpl: async (url, init) => {
    assert.match(String(url), /\/eapi\/user\/profile$/)
    assert.match(String(init.headers.Cookie), /remix_userid=3/)
    return response(JSON.stringify({ success: 1, user: { id: 3 } }), { headers: { 'content-type': 'application/json' } })
  } })
  assert.equal(good.ok, true); assert.equal(good.checked, true); assert.equal(good.userId, 3)
  const bad = await checkZlibAuth({ remix_userid: '3', remix_userkey: 'k' }, 'zh.fuckanthropic.ru', {
    fetchImpl: async () => response(JSON.stringify({ success: 0, error: 'Invalid credentials' }), { headers: { 'content-type': 'application/json' } }),
  })
  assert.equal(bad.ok, false); assert.equal(bad.checked, true)
  const unknown = await checkZlibAuth({ remix_userid: '3', remix_userkey: 'k' }, 'zh.fuckanthropic.ru', {
    fetchImpl: async () => { throw new Error('network') },
  })
  assert.equal(unknown.ok, false); assert.equal(unknown.checked, false)
})
