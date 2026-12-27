import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getShugeBook, parseShugeDetailHtml, parseShugeSearchResults, searchShugeBooks,
} from '../lib/shuge-books.js'

test('书格搜索 JSON：取 slug/标题、解码实体，按书名匹配度排序', () => {
  const payload = [
    { id: 1, title: '史记菁华录', url: 'https://www.shuge.org/view/shi_ji_jing_hua_lu/' },
    { id: 2, title: '史记', url: 'https://www.shuge.org/view/song_ben_shi_ji/' },
    { id: 3, title: '其他书', url: 'https://www.shuge.org/view/other/' },
    { id: 4, title: '坏链接', url: 'https://www.shuge.org/not-a-book/' },
  ]
  const items = parseShugeSearchResults(payload, '史记')
  assert.equal(items.length, 3)
  assert.equal(items[0].id, 'song_ben_shi_ji')
  assert.equal(items[1].id, 'shi_ji_jing_hua_lu')
  assert.equal(items[2].id, 'other')
  assert.equal(items[2].title, '其他书')
  assert.equal(items[0].pageUrl, 'https://www.shuge.org/view/song_ben_shi_ji/')
})

const DETAIL_HTML = '<!doctype html><html><head><title>史记 &#8211; 书格</title></head><body>' +
  '<a href=\'https://s.shuge.org/sjhsf\'>推荐下载（裁除灰底）</a>' +
  '<a href="https://s.shuge.org/sjzip">可选下载（原图未裁切）</a>' +
  '<a href=\'https://shuge.hanjihebi.com/\'>公开存储</a>' +
  '<a href="https://www.shuge.org/other/">其他</a>' +
  '<a href="https://evil.example/x">bad</a>' +
  '<p>文件格式 PDF 高清+ PDF 文件包含分卷书签 文件大小：12.9G</p>' +
  '<p>纯文字里的短链 https://s.shuge.org/plainlink</p></body></html>'

test('书格详情页：标题、带中文标签的下载入口、PDF 和文件大小；根存储/外站不算下载', () => {
  const book = parseShugeDetailHtml(DETAIL_HTML, 'song_ben_shi_ji')
  assert.equal(book.title, '史记')
  assert.equal(book.id, 'song_ben_shi_ji')
  assert.equal(book.pageUrl, 'https://www.shuge.org/view/song_ben_shi_ji/')
  assert.deepEqual(book.downloads, [
    { url: 'https://s.shuge.org/sjhsf', label: '推荐下载（裁除灰底）' },
    { url: 'https://s.shuge.org/sjzip', label: '可选下载（原图未裁切）' },
    { url: 'https://s.shuge.org/plainlink', label: '打开下载页' },
  ])
  assert.deepEqual(book.formats, ['PDF'])
  assert.equal(book.size, '12.9G')
})

test('书格详情：非法 slug 不联网；不存在的 slug 由 getShugeBook 报错', async () => {
  let calls = 0
  await assert.rejects(getShugeBook('../secret', { fetchImpl: async () => { calls++; return new Response('') } }), /编号不合法/)
  assert.equal(calls, 0)
  await assert.rejects(getShugeBook('song_ben_shi_ji', { fetchImpl: async () => new Response('no', { status: 500 }) }), /书格返回 HTTP 500/)
})

test('书格搜索：调用公开 REST 搜索，再并发取详情；单个详情失败也保留该候选', async () => {
  const calls = []
  const searchPayload = [
    { id: 1, title: '史记菁华录', url: 'https://www.shuge.org/view/shi_ji_jing_hua_lu/' },
    { id: 2, title: '史记', url: 'https://www.shuge.org/view/song_ben_shi_ji/' },
    { id: 3, title: '其他书', url: 'https://www.shuge.org/view/other/' },
  ]
  const fetchImpl = async (url, init) => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/wp-json/wp/v2/search')) {
      const parsed = new URL(u)
      assert.equal(parsed.searchParams.get('search'), '史记')
      assert.equal(parsed.searchParams.get('subtype'), 'portfolio')
      return new Response(JSON.stringify(searchPayload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (u.includes('song_ben_shi_ji')) return new Response(DETAIL_HTML, { status: 200 })
    if (u.includes('shi_ji_jing_hua_lu')) return new Response('<title>史记菁华录 &#8211; 书格</title><a href="https://s.shuge.org/sjjhl">下载</a>', { status: 200 })
    throw new TypeError('fetch failed')
  }
  const result = await searchShugeBooks('  史记  ', { limit: 3, fetchImpl })
  assert.equal(result.source, 'shuge')
  assert.equal(result.total, 3)
  assert.equal(calls.length, 4)
  assert.deepEqual(result.books.map(b => b.id), ['song_ben_shi_ji', 'shi_ji_jing_hua_lu', 'other'])
  assert.equal(result.books[0].downloads[0].url, 'https://s.shuge.org/sjhsf')
  assert.ok(result.books[1].downloads.some(d => d.url === 'https://s.shuge.org/sjjhl'))
  assert.deepEqual(result.books[2].downloads, [])
})

test('书格搜索：整站不可达时给出中文错误，不把失败当没找到', async () => {
  await assert.rejects(searchShugeBooks('史记', { fetchImpl: async () => { throw new TypeError('fetch failed') } }), /书格这次没有响应/)
  await assert.rejects(searchShugeBooks('   ', { fetchImpl: async () => new Response('[]') }), /需要提供中文书名/)
})
