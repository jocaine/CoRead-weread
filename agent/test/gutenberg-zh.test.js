import test from 'node:test'
import assert from 'node:assert/strict'
import {
  searchGutenbergChinese, parseGutenbergSearchOpds, parseGutenbergDetailOpds, toTraditionalSearchQuery, bookMatchRank,
} from '../lib/gutenberg-zh.js'

const SEARCH_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<feed xmlns="http://www.w3.org/2005/Atom">',
  '  <entry>',
  '    <id>https://www.gutenberg.org/ebooks/24264.opds</id>',
  '    <title>紅樓夢 (Chinese)</title>',
  '    <content type="text">Xueqin Cao</content>',
  '  </entry>',
  '  <entry>',
  '    <id>https://www.gutenberg.org/ebooks/72068.opds</id>',
  '    <title>Water Margin (Finnish)</title>',
  '    <content type="text">Someone</content>',
  '  </entry>',
  '  <entry>',
  '    <id>https://www.gutenberg.org/ebooks/24032.opds</id>',
  '    <title>儒林外史 (Chinese)</title>',
  '    <content type="text">Jingzi Wu</content>',
  '  </entry>',
  '</feed>',
].join('\n')

const DETAIL_XML = [
  '<feed xmlns="http://www.w3.org/2005/Atom">',
  '  <entry>',
  '    <title>紅樓夢</title>',
  '    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" title="EPUB (older e-readers, no images)" length="1151583" href="https://www.gutenberg.org/ebooks/24264.epub.noimages"/>',
  '  </entry>',
  '  <entry>',
  '    <title>紅樓夢</title>',
  '    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" title="EPUB3 (E-readers incl. Send-to-Kindle)" length="1228855" href="https://www.gutenberg.org/ebooks/24264.epub3.images"/>',
  '    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" title="EPUB (older e-readers)" length="1151583" href="https://www.gutenberg.org/ebooks/24264.epub.images"/>',
  '    <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" title="EPUB (evil)" href="https://evil.example/x.epub"/>',
  '    <link rel="http://opds-spec.org/image" type="image/jpeg" href="https://www.gutenberg.org/cache/epub/24264/pg24264.cover.small.jpg"/>',
  '  </entry>',
  '</feed>',
].join('\n')

function mockFetch({ searchXml = SEARCH_XML, detailXml = DETAIL_XML, onSearch, onDetail } = {}) {
  return async function fetchImpl(url, init) {
    const u = String(url)
    if (u.includes('/search.opds/')) {
      if (onSearch) { const custom = await onSearch(u, init); if (custom) return custom }
      return { ok: true, status: 200, text: async () => searchXml }
    }
    const detail = u.match(/\/ebooks\/(\d+)\.opds$/)
    if (detail) {
      if (onDetail) { const custom = await onDetail(u, init); if (custom) return custom }
      return { ok: true, status: 200, text: async () => detailXml }
    }
    throw Error('unexpected URL ' + u)
  }
}

test('简体书名转繁体，并用于书名匹配', () => {
  assert.equal(toTraditionalSearchQuery('红楼梦 三国演义'), '紅樓夢 三國演義')
  assert.equal(bookMatchRank('紅樓夢', '红楼梦'), 3)
  assert.equal(bookMatchRank('紅樓夢圖詠', '红楼梦'), 2)
})

test('OPDS 搜索只留中文条目，按匹配度排序并去掉语言后缀', () => {
  const items = parseGutenbergSearchOpds(SEARCH_XML, '红楼梦')
  assert.deepEqual(items.map(x => x.id), ['24264', '24032'])
  assert.equal(items[0].title, '紅樓夢')
  assert.equal(items[0].author, 'Xueqin Cao')
  assert.ok(!items.some(x => x.id === '72068'), '其他语言的条目不能混进来')
})

test('中文古腾堡搜索：优先 EPUB3 含插图版，外站下载链接被过滤，返回作者与安全链接', async () => {
  const calls = []
  const fetchImpl = mockFetch({ onSearch: u => { calls.push(u); return null } })
  const result = await searchGutenbergChinese('红楼梦', { limit: 2, fetchImpl })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('/ebooks/search.opds/?query=%E7%B4%85%E6%A8%93%E5%A4%A2'), calls[0])
  assert.equal(result.source, 'gutenberg-zh')
  assert.equal(result.books.length, 2)
  const book = result.books[0]
  assert.equal(book.title, '紅樓夢')
  assert.equal(book.author, 'Xueqin Cao')
  assert.equal(book.pageUrl, 'https://www.gutenberg.org/ebooks/24264')
  assert.deepEqual(book.formats, ['EPUB'])
  assert.equal(book.size, '1.2M')
  assert.deepEqual(book.downloads.map(x => x.label), ['EPUB3（含插图）', 'EPUB'])
  assert.ok(book.downloads.every(x => x.url.startsWith('https://www.gutenberg.org/ebooks/24264.')))
  assert.ok(!JSON.stringify(book).includes('evil.example'))
  assert.equal(result.books[1].id, 'gutenberg-24032')
})

test('转为繁体查不到时回退原查询；详情失败仍保留书目和书页链接', async () => {
  const urls = []
  const fetchImpl = mockFetch({
    onSearch: u => {
      urls.push(decodeURIComponent(u))
      if (u.includes(encodeURIComponent('紅樓夢'))) return { ok: true, status: 200, text: async () => '<feed></feed>' }
      return { ok: true, status: 200, text: async () => SEARCH_XML }
    },
    onDetail: () => { throw Error('detail blocked') },
  })
  const result = await searchGutenbergChinese('红楼梦', { limit: 1, fetchImpl })
  assert.equal(urls.length, 2)
  assert.equal(result.books.length, 1)
  assert.equal(result.books[0].title, '紅樓夢')
  assert.deepEqual(result.books[0].downloads, [])
  assert.equal(result.books[0].pageUrl, 'https://www.gutenberg.org/ebooks/24264')
})

test('详情解析拒绝非法编号；搜索需要书名；全部网络失败时抛可读错误', async () => {
  assert.throws(() => parseGutenbergDetailOpds(DETAIL_XML, '../24264'), /编号不合法/)
  await assert.rejects(() => searchGutenbergChinese('   ', { fetchImpl: mockFetch() }), /需要提供/)
  const fail = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(() => searchGutenbergChinese('红楼梦', { fetchImpl: fail }), /古腾堡这次没有响应/)
})
