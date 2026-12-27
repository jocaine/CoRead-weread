import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseCustomSources, normalizeCustomSource, searchCustomSource, searchAllSources,
  isAllowedCustomDownloadUrl, resolveCustomDownload, fetchImportBytes,
  saveCustomSourcesRaw, loadCustomSources, isAllowedGutenbergDownload,
} from '../lib/book-sources.js'

const source = {
  id: 'demo',
  label: '示例书源',
  search: {
    url: 'https://books.example.com/search?q={q}&p={page}',
    charset: 'utf-8',
    items: '<li data-id="(?<id>[^"]+)"><a href="(?<pageUrl>[^"]+)">(?<title>[^<]+)</a><span>(?<author>[^<]+)</span></li>',
  },
  detail: {
    url: 'https://books.example.com/book/{id}',
    items: '<a class="epub" href="(?<download>[^"]+\.epub)">(?<format>EPUB)</a><i>(?<size>[0-9.]+MB)</i>',
  },
}

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers })
}

test('自定义书源定义：合法配置通过，常见写错给中文原因', () => {
  const list = parseCustomSources({ sources: [source] })
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'demo')
  assert.equal(list[0].enabled, true)
  assert.equal(list[0].search.method, 'GET')

  assert.throws(() => parseCustomSources('{oops'), /不是有效的 JSON/)
  assert.throws(() => parseCustomSources({}), /应该是一个数组/)
  assert.throws(() => parseCustomSources([{ ...source, id: 'shuge' }]), /内置书源保留/)
  assert.throws(() => parseCustomSources([{ ...source, id: 'Bad Id' }]), /id 只能用小写字母/)
  assert.throws(() => parseCustomSources([{ ...source, label: '' }]), /label 要有 1–40 个字/)
  assert.throws(() => parseCustomSources([{ ...source, search: { ...source.search, url: 'https://x.test/s' } }]), /需要用 \{q\} 占位/)
  assert.throws(() => parseCustomSources([{ ...source, search: { ...source.search, items: '<a>(?<title>x' } }]), /正则写错了/)
  assert.throws(() => parseCustomSources([{ ...source, search: { ...source.search, items: '(?<id>[^"]+)(?<author>x)' } }]), /至少要有 \(\?<title>/)
  assert.throws(() => parseCustomSources([{ ...source, id: 'aa', detail: undefined, search: { ...source.search, items: '<a[^>]*href="(?<title>[^"]+)">x</a>' } }]), /至少要能拿到下载地址/)
  assert.throws(() => parseCustomSources([{ ...source, search: { ...source.search, charset: 'nonsense' } }]), /不支持 charset/)
  assert.throws(() => parseCustomSources([source, source]), /重复/)
})

test('自定义书源搜索：搜索页列表 + 详情页取下载地址，返回统一书目结构', async () => {
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(String(url))
    const u = String(url)
    if (u.startsWith('https://books.example.com/search')) {
      return response('<ul><li data-id="a1"><a href="/book/a1">史记</a><span>司马迁</span></li><li data-id="b2"><a href="https://books.example.com/book/b2">诗经</a><span>佚名</span></li></ul>')
    }
    if (u === 'https://books.example.com/book/a1') {
      return response('<div><a class="epub" href="/files/a1.epub">EPUB</a><i>1.2MB</i></div>')
    }
    if (u === 'https://books.example.com/book/b2') {
      return response('<div><a class="epub" href="https://cdn.books.example.com/b2.epub">EPUB</a><i>3MB</i></div>')
    }
    throw Error('unexpected ' + u)
  }
  const parsed = normalizeCustomSource(source)
  const { books } = await searchCustomSource(parsed, '史记', { limit: 4, fetchImpl })
  assert.equal(books.length, 2)
  assert.equal(books[0].source, 'demo')
  assert.equal(books[0].sourceLabel, '示例书源')
  assert.equal(books[0].id, 'demo:a1')
  assert.equal(books[0].rawId, 'a1')
  assert.equal(books[0].title, '史记')
  assert.equal(books[0].author, '司马迁')
  assert.equal(books[0].pageUrl, 'https://books.example.com/book/a1')
  assert.equal(books[0].downloads[0].url, 'https://books.example.com/files/a1.epub')
  assert.deepEqual(books[0].formats, ['EPUB'])
  assert.equal(books[0].size, '1.2MB')
  assert.equal(books[0].importable, true)
  assert.equal(books[1].downloads[0].url, 'https://cdn.books.example.com/b2.epub')
  assert.equal(seen[0], 'https://books.example.com/search?q=%E5%8F%B2%E8%AE%B0&p=1')
  assert.equal(isAllowedCustomDownloadUrl(parsed, books[1].downloads[0].url), true, 'download.hosts 未配时子域同站也允许')
})

test('自定义书源：GBK 页面按 charset 解码；download.url 模板可代替详情页', async () => {
  const gbk = Buffer.concat([
    Buffer.from('<a href="/b/1">'),
    Buffer.from([0xCA, 0xB7, 0xBC, 0xC7]),  // GBK：史记
    Buffer.from('</a>'),
  ])
  const src = normalizeCustomSource({
    id: 'gbk-source', label: 'GBK 源',
    search: { url: 'https://gbk.example.com/s?q={q}', charset: 'gbk', items: '<a href="(?<pageUrl>[^"]+)">(?<title>[^<]+)</a>' },
    download: { url: 'https://gbk.example.com/d/{id}.epub' },
  })
  const fetchImpl = async () => new Response(gbk, { status: 200 })
  const { books } = await searchCustomSource(src, '史记', { fetchImpl })
  assert.equal(books.length, 1)
  assert.equal(books[0].title, '史记')
  assert.equal(books[0].id, 'gbk-source:https://gbk.example.com/b/1', '没有 id 分组时用完整页面地址当书目标识')
  assert.equal(books[0].downloads[0].url, 'https://gbk.example.com/d/https%3A%2F%2Fgbk.example.com%2Fb%2F1.epub')
})

test('searchAllSources 只查苦瓜书盘 + Z-Library；一个源失败不拖垮另一个', async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u === 'https://kgbook.com/e/search/index.php') {
      return response('<div id="slist"><li><h1><a href="https://kgbook.com/x/1.html">史记</a></h1></li></div>')
    }
    if (u === 'https://kgbook.com/x/1.html') {
      return response('<a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=1&id=1&pathid=0">epub格式</a>')
    }
    if (u.startsWith('https://zh.fuckanthropic.ru/') || u.startsWith('https://z-lib.by/') || u.startsWith('https://zlib.ch/') ||
        u.startsWith('https://zlib.re/') || u.startsWith('https://zh.z-lib.rest/') || u.startsWith('https://intl.su/')) {
      throw new TypeError('fetch failed')
    }
    throw Error('unexpected ' + u)
  }
  const result = await searchAllSources('史记', { limit: 2, fetchImpl })
  assert.deepEqual(result.sources.map(item => item.id).sort(), ['kgbook', 'zlib'])
  const byId = Object.fromEntries(result.sources.map(item => [item.id, item]))
  assert.equal(byId.kgbook.ok, true)
  assert.equal(byId.kgbook.count, 1)
  assert.equal(byId.zlib.ok, false)
  assert.match(byId.zlib.error, /Z-Library.*没有响应/)
  assert.equal(result.books.length, 1)
  assert.equal(result.books[0].source, 'kgbook')
  assert.equal(result.books[0].title, '史记')
})

test('下载地址白名单：只允许书源声明的站点或 download.hosts；内网地址拒绝', () => {
  const src = normalizeCustomSource(source)
  assert.equal(isAllowedCustomDownloadUrl(src, 'https://books.example.com/a.epub'), true)
  assert.equal(isAllowedCustomDownloadUrl(src, 'https://evil.example.net/a.epub'), false)
  assert.equal(isAllowedCustomDownloadUrl(src, 'https://books.example.com.evil.net/a.epub'), false)
  assert.equal(isAllowedCustomDownloadUrl(src, 'http://127.0.0.1/a.epub'), false)
  assert.equal(isAllowedCustomDownloadUrl(src, 'file:///etc/passwd'), false)
  const withHosts = normalizeCustomSource({ ...source, download: { hosts: ['files.example.org'] } })
  assert.equal(isAllowedCustomDownloadUrl(withHosts, 'https://files.example.org/a.epub'), true)
  assert.throws(() => resolveCustomDownload(src, { rawId: 'a1', downloadUrl: 'https://evil.example.net/a.epub' }), /不属于该书源声明的站点/)
  const resolved = resolveCustomDownload(src, { rawId: 'a1', title: '史记', downloadUrl: 'https://books.example.com/files/a1.epub' })
  assert.equal(resolved.url, 'https://books.example.com/files/a1.epub')
  assert.equal(resolved.headers.Referer, 'https://books.example.com/')
})

test('fetchImportBytes：逐跳校验重定向，跳到内网地址被拦下', async () => {
  const bytes = Buffer.from('%PDF-1.4 test')
  let calls = 0
  const ok = await fetchImportBytes('https://files.example.com/book.epub', {
    fetchImpl: async (url) => {
      calls++
      if (calls === 1) return response(null, 302, { Location: '/next/book.epub' })
      assert.equal(url, 'https://files.example.com/next/book.epub')
      return response(bytes)
    },
  })
  assert.equal(ok.bytes.toString(), bytes.toString())
  assert.equal(ok.url, 'https://files.example.com/next/book.epub')

  await assert.rejects(() => fetchImportBytes('https://files.example.com/book.epub', {
    fetchImpl: async () => response(null, 302, { Location: 'http://127.0.0.1:7239/secret' }),
  }), /本机或内网地址|公开/)
  await assert.rejects(() => fetchImportBytes('http://169.254.169.254/latest/meta-data/', { fetchImpl: async () => response('x') }), /本机或内网地址|公开/)
})

test('古腾堡导入白名单：只认 gutenberg.org 的 .epub 链接', () => {
  assert.equal(isAllowedGutenbergDownload('https://www.gutenberg.org/ebooks/24226.epub3.images'), true)
  assert.equal(isAllowedGutenbergDownload('https://www.gutenberg.org/cache/epub/24226/pg24226-images.epub'), true)
  assert.equal(isAllowedGutenbergDownload('https://gutenberg.org.evil.example/ebooks/1.epub'), false)
  assert.equal(isAllowedGutenbergDownload('https://www.gutenberg.org/ebooks/1.txt'), false)
})

test('保存自定义书源：写文件后可读回；格式不对不覆盖旧文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-book-sources-'))
  const file = path.join(dir, 'book-sources.json')
  try {
    const saved = saveCustomSourcesRaw(JSON.stringify([source]), { file })
    assert.equal(saved.sources.length, 1)
    const loaded = loadCustomSources({ file })
    assert.equal(loaded.error, '')
    assert.equal(loaded.sources[0].label, '示例书源')
    assert.throws(() => saveCustomSourcesRaw('{bad', { file }), /不是有效的 JSON/)
    assert.equal(loadCustomSources({ file }).sources.length, 1, '旧文件不受影响')
    saveCustomSourcesRaw('[]', { file })
    assert.equal(loadCustomSources({ file }).sources.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('内置只保留苦瓜书盘 + Z-Library：苦瓜多格式优先 EPUB，Z-Library 解析书卡', async () => {
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u === 'https://kgbook.com/e/search/index.php') {
      assert.match(String(init.body), /keyboard=%E4%B8%89%E4%BD%93/)
      return response('<div id="slist"><li><h1><a href="https://kgbook.com/kehuanxuanhuan/513.html" >三体</a></h1></li></div>')
    }
    if (u === 'https://kgbook.com/kehuanxuanhuan/513.html') {
      return response('<p>简介</p><a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=5&amp;id=513&amp;pathid=0">azw3格式</a> <a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=5&amp;id=513&amp;pathid=1">mobi格式</a> <a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=5&amp;id=513&amp;pathid=2">epub格式</a>')
    }
    if (u.startsWith('https://zh.fuckanthropic.ru/s/')) {
      assert.match(decodeURIComponent(u), /三体/)
      return response('<z-bookcard id="1" href="/book/abc/x.html" download="/dl/TOKEN1" deleted="0" extension="epub" filesize="2.1 MB"><div slot="title">三体</div><div slot="author">刘慈欣</div></z-bookcard>')
    }
    throw Error('unexpected ' + u)
  }
  const result = await searchAllSources('三体', { limit: 2, fetchImpl })
  assert.deepEqual(result.sources.map(item => item.id).sort(), ['kgbook', 'zlib'])
  const byId = Object.fromEntries(result.sources.map(item => [item.id, item]))
  assert.equal(byId.kgbook.ok, true)
  assert.equal(byId.kgbook.count, 1)
  assert.equal(byId.zlib.ok, true)
  assert.equal(byId.zlib.count, 1)
  const kg = result.books.find(b => b.source === 'kgbook')
  assert.equal(kg.title, '三体')
  assert.equal(kg.sourceLabel, '苦瓜书盘')
  assert.equal(kg.importable, true)
  assert.deepEqual(kg.downloads.map(d => d.label), ['下载 EPUB', '下载 MOBI', '下载 AZW3'])
  assert.equal(kg.downloads[0].url, 'https://kgbook.com/e/DownSys/GetDown?classid=5&id=513&pathid=2')
  assert.deepEqual(kg.formats, ['EPUB', 'MOBI', 'AZW3'])
  const zl = result.books.find(b => b.source === 'zlib')
  assert.equal(zl.title, '三体')
  assert.equal(zl.author, '刘慈欣')
  assert.equal(zl.sourceLabel, 'Z-Library')
  assert.equal(zl.importable, true)
  assert.deepEqual(zl.formats, ['EPUB'])
  assert.equal(zl.size, '2.1 MB')
  assert.deepEqual(zl.downloads, [{ url: 'https://zh.fuckanthropic.ru/dl/TOKEN1', label: '下载 EPUB' }])
  assert.equal(zl.pageUrl, 'https://zh.fuckanthropic.ru/book/abc/x.html')
})
test('分页：苦瓜书盘沿用「下一页」链接、Z-Library 用 page=N；cursor 能接着取下一页，到底后清空', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    seen.push(u)
    if (u === 'https://kgbook.com/e/search/index.php') {
      return response('<div id="slist"><li><h1><a href="https://kgbook.com/x/1.html">三体</a></h1></li></div><div id="page"><a href="/e/search/result/index.php?page=1&amp;searchid=9">下一页</a><a href="/e/search/result/index.php?page=1&amp;searchid=9">尾页</a></div>')
    }
    if (u === 'https://kgbook.com/x/1.html') {
      return response('<a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=1&id=1&pathid=0">epub格式</a>')
    }
    if (u.startsWith('https://kgbook.com/e/search/result/index.php?')) {
      assert.match(u, /page=1&searchid=9/)
      assert.equal(init.method, 'GET')
      return response('<div id="slist"><li><h1><a href="https://kgbook.com/x/2.html">三体2</a></h1></li></div>')
    }
    if (u === 'https://kgbook.com/x/2.html') {
      return response('<a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=1&id=2&pathid=0">epub格式</a>')
    }
    if (u.startsWith('https://zh.fuckanthropic.ru/s/')) {
      const pager = '<script>var pagerOptions = { pagesTotal: 3 };</script>'
      if (u.includes('page=3')) {
        return response('<z-bookcard id="3" href="/book/ghi/book.html" download="/dl/TOKEN3" deleted="0" extension="epub" filesize="1 MB"><div slot="title">三体III</div><div slot="author">刘慈欣</div></z-bookcard>' + pager)
      }
      if (u.includes('page=2')) {
        return response('<z-bookcard id="2" href="/book/def/book.html" download="/dl/TOKEN2" deleted="0" extension="epub" filesize="1 MB"><div slot="title">三体全集</div><div slot="author">刘慈欣</div></z-bookcard><a href="/s/x?page=3">3</a>' + pager)
      }
      return response('<z-bookcard id="1" href="/book/abc/book.html" download="/dl/TOKEN1" deleted="0" extension="epub" filesize="2 MB"><div slot="title">三体</div><div slot="author">刘慈欣</div></z-bookcard><a href="/s/x?page=2">2</a>' + pager)
    }
    throw Error('unexpected ' + u)
  }
  const page1 = await searchAllSources('三体', { limit: 20, fetchImpl })
  assert.equal(page1.totalPages, 3, '总页数取两个源里较大的一个')
  assert.deepEqual(page1.books.map(b => b.title), ['三体', '三体'])   // 苦瓜书盘 + Z-Library 各一条同名书
  assert.ok(page1.nextCursor, '两源都有下一页时返回游标')
  const state = JSON.parse(Buffer.from(page1.nextCursor, 'base64url').toString('utf8'))
  assert.equal(state.kgbook.nextUrl, 'https://kgbook.com/e/search/result/index.php?page=1&searchid=9')
  assert.deepEqual(state.zlib, { page: 2 })

  const page2 = await searchAllSources('三体', { limit: 20, fetchImpl, cursor: page1.nextCursor })
  assert.deepEqual(page2.books.map(b => b.title).sort(), ['三体2', '三体全集'].sort())
  assert.ok(seen.includes('https://kgbook.com/e/search/result/index.php?page=1&searchid=9'), '苦瓜第二页直接取下一页链接')
  assert.ok(seen.some(u => u.startsWith('https://zh.fuckanthropic.ru/s/') && u.includes('page=2')), 'Z-Library 第二页带 ?page=2')
  const state2 = JSON.parse(Buffer.from(page2.nextCursor, 'base64url').toString('utf8'))
  assert.equal(state2.kgbook, null, '苦瓜书盘到底后游标记 null')
  assert.deepEqual(state2.zlib, { page: 3 })

  const kgDetailCount = seen.filter(u => u.startsWith('https://kgbook.com/x/')).length
  const page3 = await searchAllSources('三体', { limit: 20, fetchImpl, cursor: page2.nextCursor })
  assert.deepEqual(page3.books.map(b => b.title), ['三体III'])
  assert.equal(page3.totalPages, 3)
  assert.equal(seen.filter(u => u.startsWith('https://kgbook.com/x/')).length, kgDetailCount, '苦瓜书盘到底后不再被重搜第一页')
  assert.equal(page3.nextCursor, '', '两源都到底后不再给游标')

  await assert.rejects(() => searchAllSources('三体', { limit: 20, fetchImpl, cursor: '!!!not-a-cursor' }), /分页游标不合法/)
})

test('相关性过滤：书名命中优先，书名作者都不沾边的噪声被剔掉', async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u === 'https://kgbook.com/e/search/index.php') {
      return response('<div id="slist"><li><h1><a href="https://kgbook.com/x/1.html">活着</a></h1></li><li><h1><a href="https://kgbook.com/x/2.html">最后的耍猴人</a></h1></li></div>')
    }
    if (u === 'https://kgbook.com/x/1.html' || u === 'https://kgbook.com/x/2.html') {
      return response('<a class="button" href="https://kgbook.com/e/DownSys/GetDown?classid=1&id=1&pathid=0">epub格式</a>')
    }
    if (u.startsWith('https://zh.fuckanthropic.ru/s/')) return response('<html></html>')
    throw Error('unexpected ' + u)
  }
  const res = await searchAllSources('活着', { limit: 4, fetchImpl })
  assert.deepEqual(res.books.map(b => b.title), ['活着'], '最后的耍猴人书名/作者都不沾边被过滤')
  assert.equal(res.sources.find(s => s.id === 'zlib').ok, true)
})
