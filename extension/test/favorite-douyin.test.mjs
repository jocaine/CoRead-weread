import test from 'node:test'
import assert from 'node:assert/strict'
import { collectVideos, readDouyinNote } from '../favorite-douyin.js'

// 抖音把收藏夹列表和视频列表渲染在 semiTabPanel… 之外（分栏本身是空壳），
// 这里按真实结构搭一个最小 DOM，保证定位逻辑不再依赖分栏内部。
class Node {
  constructor(tag, attrs = {}, children = [], text = '') {
    this.tagName = tag.toUpperCase()
    this.attrs = Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key.toLowerCase(), String(value)]))
    this.id = this.attrs.id || ''
    this.children = []
    this.parentElement = null
    this.text = text
    this.visible = true
    this.alt = ''
    this.currentSrc = ''
    this.title = ''
    for (const child of children) this.appendChild(child)
  }
  appendChild(child) {
    child.parentElement = this
    this.children.push(child)
    return child
  }
  get textContent() {
    return this.text + this.children.map(child => child.textContent).join('')
  }
  get innerText() {
    if (!this.effectiveVisible) return ''
    return [this.text, ...this.children.map(child => child.innerText)].filter(Boolean).join('\n')
  }
  get effectiveVisible() {
    for (let node = this; node; node = node.parentElement) if (!node.visible) return false
    return true
  }
  getClientRects() {
    return this.effectiveVisible ? [{ width: 1, height: 1 }] : []
  }
  getAttribute(name) {
    return Object.hasOwn(this.attrs, name.toLowerCase()) ? this.attrs[name.toLowerCase()] : null
  }
  get origin() {
    return this.getAttribute('href') ? new URL(this.getAttribute('href')).origin : ''
  }
  get pathname() {
    return this.getAttribute('href') ? new URL(this.getAttribute('href')).pathname : ''
  }
  matches(selector) {
    const match = selector.match(/^([a-z0-9]*)((?:\[[^\]]+\])*)$/i)
    if (!match) throw Error('fake DOM 不支持这个选择器：' + selector)
    if (match[1] && this.tagName !== match[1].toUpperCase()) return false
    for (const part of match[2].matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
      const value = this.getAttribute(part[1])
      if (part[2] === undefined ? value === null : value !== part[2]) return false
    }
    return true
  }
  querySelectorAll(selector) {
    const selectors = selector.split(',').map(part => part.trim())
    const found = []
    const walk = node => {
      for (const child of node.children) {
        if (selectors.some(part => child.matches(part))) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (node.matches(selector)) return node
    }
    return null
  }
  click() {
    this.onclick?.()
  }
  scrollIntoView() {}
}

class Document {
  constructor(body) {
    this.body = body
    this.hidden = true
  }
  getElementById(id) {
    let found = null
    const walk = node => {
      if (found || node.id === id) { found ||= node; return }
      for (const child of node.children) walk(child)
    }
    walk(this.body)
    return found
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector)
  }
}

const el = (tag, attrs, children, text) => new Node(tag, attrs, children, text)
const contentRow = (kind, id, title) => {
  const image = el('img', { src: 'https://example.test/' + id + '.jpg' })
  image.alt = title
  image.currentSrc = image.getAttribute('src')
  return el('li', {}, [el('a', { href: 'https://www.douyin.com/' + kind + '/' + id }, [image])])
}
const videoRow = (id, title) => contentRow('video', id, title)
const noteRow = (id, title) => contentRow('note', id, title)
const tabs = folder => [
  el('div', { id: 'semiTabfavorite_collection', 'aria-selected': 'true' }),
  el('div', { id: 'semiTabfavorite_folder', 'aria-selected': String(folder) }),
  el('div', { id: 'semiTabvideo', 'aria-selected': String(!folder) }),
]

async function withFakePage(body, run) {
  const old = { document: globalThis.document, location: globalThis.location, style: globalThis.getComputedStyle,
    timeout: globalThis.setTimeout }
  globalThis.document = new Document(body)
  globalThis.location = { origin: 'https://www.douyin.com' }
  globalThis.getComputedStyle = () => ({ visibility: 'visible' })
  globalThis.setTimeout = fn => { queueMicrotask(fn); return 0 }
  try {
    return await run()
  } finally {
    globalThis.document = old.document
    globalThis.location = old.location
    globalThis.getComputedStyle = old.style
    globalThis.setTimeout = old.timeout
  }
}

test('抖音收藏夹和作品列表在分栏之外时，仍能打开收藏夹并同时读出视频和图文', async () => {
  const label = el('p', {}, [], 'coread')
  const folderRow = el('li', {}, [el('div', {}, [el('div', {}, [el('div', {}, [label])])])])
  const folderList = el('ul', { 'data-e2e': 'scroll-list' }, [folderRow])
  const videoList = el('ul', { 'data-e2e': 'scroll-list' }, [
    videoRow('7692466273788532403', '收藏夹里的视频'),
    noteRow('7704197667865267519', '收藏夹里的图文'),
    el('div', {}, [], '\n没有更多了\n'),
  ])
  videoList.visible = false
  label.onclick = () => {
    folderList.visible = false
    videoList.visible = true
  }
  const body = el('body', {}, [
    ...tabs(true),
    el('div', { id: 'semiTabPanelfavorite_folder' }),
    folderList,
    videoList,
  ])
  const result = await withFakePage(body, () => collectVideos('coread'))
  assert.equal(result.title, 'coread')
  assert.equal(result.complete, true)
  assert.deepEqual(result.items.map(item => [item.id, item.kind, item.url, item.title]), [
    ['7692466273788532403', 'video', 'https://www.douyin.com/video/7692466273788532403', '收藏夹里的视频'],
    ['7704197667865267519', 'note', 'https://www.douyin.com/note/7704197667865267519', '收藏夹里的图文'],
  ])
})

test('抖音图文：描述不够长时识别图片文字并拼在描述后，描述够长时不再调用图片识别', async () => {
  const oldChrome = globalThis.chrome
  const tabs = new Map()
  let nextId = 0
  let mediaText = '流量上来又掉了，先看这两张图'
  const event = { addListener() {}, removeListener() {} }
  const id = '7704197667865267519'
  globalThis.chrome = {
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(active, false)
        const tab = { id: ++nextId, url, status: 'complete', active: false, muted: false }
        tabs.set(tab.id, tab)
        return tab
      },
      update: async (tabId, changes) => Object.assign(tabs.get(tabId), changes),
      get: async tabId => tabs.get(tabId),
      remove: async tabId => tabs.delete(tabId),
      onActivated: event,
    },
    scripting: { executeScript: async ({ target, args }) => {
      const page = tabs.get(target.tabId)
      assert.equal(page.url, 'https://www.douyin.com/note/' + args[0])
      assert.equal(args[1], 'note')
      assert.equal(page.muted, true)
      return [{ result: {
        kind: 'note', id, title: '图文标题', text: mediaText,
        images: ['https://p3-pc-sign.douyinpic.com/a.jpeg', 'https://p3-pc-sign.douyinpic.com/b.jpeg'],
        cover: 'https://p3-pc-sign.douyinpic.com/a.jpeg', owner: '作者',
      } }]
    } },
  }
  const ocrCalls = []
  const fakeOcr = async urls => {
    ocrCalls.push(urls)
    return { ok: true, text: '图片里的字' }
  }
  try {
    const short = await readDouyinNote({ id, kind: 'note', title: '收藏夹标题', cover: 'https://example.test/cover.jpg' }, fakeOcr)
    assert.equal(short.kind, 'note')
    assert.equal(short.text, '流量上来又掉了，先看这两张图\n\n图片里的字')
    assert.equal(short.title, '图文标题')
    assert.equal(short.textSource, 'image-ocr')
    assert.equal(short.noteUrl, 'https://www.douyin.com/note/' + id)
    assert.equal(short.owner, '作者')
    assert.equal(ocrCalls.length, 1)
    assert.deepEqual(Array.from(ocrCalls[0]), [
      'https://p3-pc-sign.douyinpic.com/a.jpeg', 'https://p3-pc-sign.douyinpic.com/b.jpeg',
    ])

    mediaText = '描述已经够长，' + '有实质内容的句子。'.repeat(8)
    const long = await readDouyinNote({ id, kind: 'note', title: '收藏夹标题' }, fakeOcr)
    assert.equal(long.text, mediaText)
    assert.equal(long.textSource, 'description')
    assert.equal(ocrCalls.length, 1, '描述已经够长时不再花模型调用去识别图片文字')
  } finally {
    globalThis.chrome = oldChrome
  }
})

test('「全部收藏」只读当前可见的视频列表，不把隐藏列表算进去', async () => {
  const hidden = el('ul', { 'data-e2e': 'scroll-list' }, [
    videoRow('7000000000000000001', '隐藏的视频'),
  ])
  hidden.visible = false
  const visible = el('ul', { 'data-e2e': 'scroll-list' }, [
    videoRow('7000000000000000002', '第一条'),
    videoRow('7000000000000000003', '第二条'),
  ])
  const body = el('body', {}, [...tabs(false), hidden, visible])
  const result = await withFakePage(body, () => collectVideos('全部收藏'))
  assert.equal(result.title, '全部收藏')
  assert.equal(result.complete, false)
  assert.deepEqual(result.items.map(item => item.id), [
    '7000000000000000002',
    '7000000000000000003',
  ])
})

test('收藏页显示扫码登录弹层时，如实报登录失效而不是「找不到收藏夹」', async () => {
  const dialog = el('div', { id: 'douyin_login_comp_flat_panel' }, [], '扫码登录')
  const body = el('body', {}, [dialog])
  const result = await withFakePage(body, () => collectVideos('coread'))
  assert.match(result.error, /登录/)
  assert.equal(result.risk, true)
})
