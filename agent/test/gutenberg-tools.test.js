import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createGutenbergTools, defaultBookDownloadDir, downloadGutenbergBook, findGutenbergBooks, GUTENBERG_TOOLS,
  isAllowedGutenbergUrl, isEpub, parseGutenbergSearchHtml, searchGutenberg,
} from '../lib/gutenberg-tools.js'

// 最小但结构正确的 EPUB 头：第一个 ZIP 条目必须是未压缩的 mimetype。
function epubBuffer() {
  const name = Buffer.from('mimetype')
  const mime = Buffer.from('application/epub+zip')
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt32LE(mime.length, 18)
  header.writeUInt32LE(mime.length, 22)
  header.writeUInt16LE(name.length, 26)
  return Buffer.concat([header, name, mime])
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const book = {
  id: 1342,
  title: 'Pride and Prejudice',
  authors: [{ name: 'Austen, Jane' }],
  languages: ['en'],
  copyright: false,
  download_count: 208430,
  formats: {
    'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images',
    'text/html': 'https://www.gutenberg.org/ebooks/1342.html.images',
    'text/plain; charset=utf-8': 'https://www.gutenberg.org/ebooks/1342.txt.utf-8',
  },
}

test('古腾堡找书：中文之外的英文书名走 Gutendex 搜索，只返回公版候选、格式和直接下载地址', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers })
    return json({ count: 6, results: [book, { ...book, id: 42671, title: 'Pride and Prejudice (other edition)' }, { ...book, id: 9, title: 'Not public domain', copyright: true }, { id: 'bad' }] })
  }
  const result = await searchGutenberg('  Pride   and Prejudice ', { language: 'en', limit: 2, fetchImpl, retries: 0 })
  assert.equal(calls.length, 1)
  const url = new URL(calls[0].url)
  assert.equal(url.origin + url.pathname, 'https://gutendex.com/books/')
  assert.equal(url.searchParams.get('search'), 'Pride and Prejudice')
  assert.equal(url.searchParams.get('page_size'), '2')
  assert.equal(url.searchParams.get('languages'), 'en')
  assert.match(calls[0].headers['User-Agent'], /^CoRead\//)
  assert.equal(result.total, 6)
  assert.equal(result.books.length, 2)
  assert.deepEqual(result.books[0], {
    id: 1342, title: 'Pride and Prejudice', authors: 'Jane Austen', languages: ['en'],
    formats: ['epub', 'txt', 'html'],
    downloadUrls: {
      epub: 'https://www.gutenberg.org/ebooks/1342.epub3.images',
      txt: 'https://www.gutenberg.org/ebooks/1342.txt.utf-8',
      html: 'https://www.gutenberg.org/ebooks/1342.html.images',
    },
    copyright: false, downloads: 208430, pageUrl: 'https://www.gutenberg.org/ebooks/1342',
  })
  assert.equal(result.books[1].id, 42671)
})

test('古腾堡找书：空结果有提醒，503 会重试一次；不合法下载地址不能进入允许清单', async () => {
  let attempts = 0
  const empty = await searchGutenberg('a title that does not exist', {
    retries: 1, retryDelayMs: 1,
    fetchImpl: async () => { attempts++; return attempts === 1 ? new Response('busy', { status: 503 }) : json({ count: 0, results: [] }) },
  })
  assert.equal(attempts, 2)
  assert.deepEqual(empty.books, [])
  assert.match(empty.note, /古腾堡没有找到/)
  assert.equal(isAllowedGutenbergUrl('https://www.gutenberg.org/ebooks/1342'), true)
  assert.equal(isAllowedGutenbergUrl('https://gutendex.com/books/1342/'), false)
  assert.equal(isAllowedGutenbergUrl('http://127.0.0.1:7239/chat'), false)
  assert.equal(isAllowedGutenbergUrl('https://www.gutenberg.org.evil.example/x'), false)
})

test('古腾堡下载：先用带斜杠的书目地址，真实写文件并校验 EPUB；第二次复用，不覆盖损坏的同名文件', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coread-gutenberg-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const epub = epubBuffer()
  assert.equal(isEpub(epub), true)
  const calls = []
  const fetchImpl = async url => {
    calls.push(String(url))
    if (String(url) === 'https://gutendex.com/books/1342/') return json({ ...book, formats: book.formats })
    if (String(url) === 'https://www.gutenberg.org/ebooks/1342.epub3.images') return new Response(epub, { status: 200, headers: { 'content-type': 'application/epub+zip', 'content-length': String(epub.length) } })
    throw Error('unexpected URL ' + url)
  }
  const saved = await downloadGutenbergBook(1342, { format: 'epub', downloadDir: dir, fetchImpl, retries: 0 })
  assert.equal(saved.ok, true)
  assert.equal(saved.verified, true)
  assert.equal(saved.reused, false)
  assert.equal(saved.path, path.join(dir, 'gutenberg-1342.epub'))
  assert.equal(saved.bytes, epub.length)
  assert.equal(saved.title, 'Pride and Prejudice')
  assert.equal(saved.sourceUrl, 'https://www.gutenberg.org/ebooks/1342.epub3.images')
  assert.equal(saved.sha256, createHash('sha256').update(epub).digest('hex'))
  assert.deepEqual(await fs.readFile(saved.path), epub)
  assert.equal(calls[0], 'https://gutendex.com/books/1342/')

  const again = await downloadGutenbergBook(1342, { format: 'epub', downloadDir: dir, fetchImpl, retries: 0 })
  assert.equal(again.reused, true)
  assert.equal(again.path, saved.path)
  assert.equal(calls.length, 2, '已有有效文件时不再联网')

  const original = Buffer.from('这不是 EPUB')
  await fs.writeFile(saved.path, original)
  const second = await downloadGutenbergBook(1342, { format: 'epub', downloadDir: dir, fetchImpl, retries: 0 })
  assert.equal(second.path, path.join(dir, 'gutenberg-1342 (2).epub'))
  assert.deepEqual(await fs.readFile(saved.path), original, '旧文件不被覆盖')
  assert.deepEqual(await fs.readFile(second.path), epub)
})

test('古腾堡下载：书目接口失败时仍可从古腾堡固定地址下载；失败的文件不落地，非法书号不联网', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coread-gutenberg-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const epub = epubBuffer()
  const calls = []
  const fetchImpl = async url => {
    calls.push(String(url))
    if (String(url).startsWith('https://gutendex.com/')) throw new Error('目录连接超时')
    if (String(url) === 'https://www.gutenberg.org/ebooks/1342.epub3.images') return new Response(epub)
    throw Error('unexpected URL ' + url)
  }
  const saved = await downloadGutenbergBook(1342, { format: 'epub', downloadDir: dir, fetchImpl, retries: 0 })
  assert.equal(saved.ok, true)
  assert.deepEqual(await fs.readFile(saved.path), epub)
  assert.ok(calls.includes('https://www.gutenberg.org/ebooks/1342.epub3.images'))

  const badDir = path.join(dir, 'bad')
  const badFetch = async url => String(url).startsWith('https://gutendex.com/')
    ? json({ id: 1342, formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/1342.epub3.images' } })
    : new Response(Buffer.from('not a zip'), { status: 200 })
  await assert.rejects(downloadGutenbergBook(1342, { format: 'epub', downloadDir: badDir, fetchImpl: badFetch, retries: 0 }), /不是有效的 EPUB/)
  await assert.rejects(fs.access(path.join(badDir, 'gutenberg-1342.epub')))
  await assert.rejects(downloadGutenbergBook('../1342', { format: 'epub', downloadDir: badDir, fetchImpl: badFetch }), /正整数/)
})

test('古腾堡 LangChain 工具：两个工具名、中文用途参数和错误返回都可直接交给调查 Agent', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coread-gutenberg-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const tools = createGutenbergTools({ downloadDir: dir, retries: 0, retryDelayMs: 1, fetchImpl: async () => { throw new Error('网络断了') } })
  assert.deepEqual(tools.map(tool => tool.name), [GUTENBERG_TOOLS.search, GUTENBERG_TOOLS.download])
  const searched = await tools[0].invoke({ query: 'Pride and Prejudice', purpose: '帮读者找一本英文公版书' })
  assert.deepEqual(searched.books, [])
  assert.match(searched.error, /目录服务暂时没有响应/)
  assert.ok(tools[0].schema, '工具定义带 JSON schema')
  const failed = await tools[1].invoke({ bookId: 1342, format: 'epub', purpose: '把读者选中的公版书下到下载文件夹' })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /没有下载成功/)
  assert.match(failed.note, /不要告诉用户文件已保存/)
  assert.equal(path.basename(defaultBookDownloadDir({ USERPROFILE: 'C:\\Users\\reader' })), 'Downloads')
})

const SEARCH_HTML = '<!doctype html><html><head><meta name="totalResults" content="11"></head><body>' +
  '<ul class="results">' +
  '<li class="booklink"><a href="/ebooks/1342" accesskey="1"><span class="cell content"><span class="title">Pride and Prejudice</span><span class="subtitle">Austen, Jane</span><span class="extra">192,202 downloads</span></span></a></li>' +
  '<li class="booklink"><a href="/ebooks/42671"><span class="cell content"><span class="title">Pride &amp; Prejudice &lt;annotated&gt;</span><span class="subtitle">Jane Austen</span><span class="extra">7,186 downloads</span></span></a></li>' +
  '</ul></body></html>'

test('古腾堡官网搜索页解析：书号、书名/作者、下载次数、总结果数和 HTML 实体都正确', () => {
  const { total, books } = parseGutenbergSearchHtml(SEARCH_HTML, { limit: 1 })
  assert.equal(total, 11)
  assert.equal(books.length, 1)
  assert.equal(books[0].id, 1342)
  assert.equal(books[0].title, 'Pride and Prejudice')
  assert.equal(books[0].authors, 'Austen, Jane')
  assert.equal(books[0].downloads, 192202)
  assert.deepEqual(books[0].formats, ['epub', 'txt', 'html'])
  assert.equal(books[0].copyright, null)
  assert.equal(books[0].pageUrl, 'https://www.gutenberg.org/ebooks/1342')
  const second = parseGutenbergSearchHtml(SEARCH_HTML, { limit: 5 }).books[1]
  assert.equal(second.title, 'Pride & Prejudice <annotated>')
  assert.equal(second.downloads, 7186)
})

test('找书兜底：Gutendex 超时或断线时改查古腾堡官网搜索页；两个都失败才报目录服务没响应', async () => {
  const calls = []
  const fetchImpl = async url => {
    const u = String(url)
    calls.push(u)
    if (u.startsWith('https://gutendex.com/')) throw new TypeError('fetch failed')
    if (u.startsWith('https://www.gutenberg.org/ebooks/search/?')) return new Response(SEARCH_HTML, { status: 200, headers: { 'content-type': 'text/html' } })
    throw Error('unexpected URL ' + u)
  }
  const result = await findGutenbergBooks('Pride and Prejudice', { fetchImpl, limit: 2, timeoutMs: 20000 })
  assert.equal(result.source, 'gutenberg-search')
  assert.equal(result.books.length, 2)
  assert.equal(result.total, 11)
  assert.equal(result.books[0].id, 1342)
  assert.match(result.note, /官网搜索页/)
  assert.match(result.note, /语言和格式以下载时实际结果为准/)
  const searchUrl = new URL(calls[1])
  assert.equal(searchUrl.origin + searchUrl.pathname, 'https://www.gutenberg.org/ebooks/search/')
  assert.equal(searchUrl.searchParams.get('query'), 'Pride and Prejudice')

  const bothDown = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(findGutenbergBooks('Pride and Prejudice', { fetchImpl: bothDown, timeoutMs: 20000 }), /目录服务暂时没有响应/)
})

test('找书兜底：Gutendex 正常时不访问官网搜索页，也不把成功结果标成备用来源', async () => {
  const calls = []
  const fetchImpl = async url => {
    calls.push(String(url))
    return json({ count: 1, results: [book] })
  }
  const result = await findGutenbergBooks('Pride and Prejudice', { fetchImpl, timeoutMs: 20000 })
  assert.equal(result.books[0].id, 1342)
  assert.equal(result.source, undefined)
  assert.equal(calls.length, 1)
})
