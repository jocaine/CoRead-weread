// 小红书专辑页脚本（favorite-xhs-page.js）：
// ① 从页面状态里读笔记列表 → 返回带签名的地址；② 点开卡片动作（兜底拿签名地址）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../favorite-xhs-page.js', import.meta.url), 'utf8')
const BOARD_ID = '6b1eaf3a000000003101d969'
const NOTE_ID = '6b1eac7e000000001003ff98'

function xhsId(raw) {
  try {
    const url = new URL(raw)
    if (url.origin !== 'https://www.xiaohongshu.com') return ''
    return url.pathname.match(/^\/(?:explore|discovery\/item)\/([0-9a-f]{24})\/?$/)?.[1] || ''
  } catch { return '' }
}

function run({ board = {}, links = [] } = {}) {
  const messageListeners = []
  const respondListeners = []
  const clicks = []
  let vmGlobal = null
  const context = {
    location: {
      pathname: '/board/' + BOARD_ID,
      origin: 'https://www.xiaohongshu.com',
      href: 'https://www.xiaohongshu.com/board/' + BOARD_ID,
      search: '',
    },
    document: {
      title: 'coread - 小红书',
      body: { innerText: '' },
      querySelector: () => null,
      querySelectorAll: selector => (selector === 'a[href]' ? links : []),
    },
    URL,
    setTimeout,
    clearTimeout,
    addEventListener: (type, fn) => { if (type === 'message') messageListeners.push(fn) },
    removeEventListener: (type, fn) => {
      const index = messageListeners.indexOf(fn)
      if (index >= 0) messageListeners.splice(index, 1)
    },
    postMessage: data => {
      if (data.__coreadXhs !== 'coread-xhs-request') return
      const reply = { __coreadXhs: 'coread-xhs-response', reqId: data.reqId, data: board }
      // 页面里 event.source 就是 window；vm 里 window 是 context 的全局代理，不是外面这个对象
      for (const fn of [...messageListeners]) fn({ source: vmGlobal, data: reply })
    },
    chrome: { runtime: { onMessage: { addListener: fn => respondListeners.push(fn) } } },
  }
  context.window = context
  context.CoReadVideoUrl = { xhsId }
  vm.createContext(context)
  vmGlobal = vm.runInContext('globalThis', context)
  vm.runInContext(source, context)
  return { context, respondListeners, clicks }
}

function list(harness) {
  return new Promise(resolve => {
    for (const listener of harness.respondListeners) {
      const handled = listener({ action: 'coreadXhsFavoritePage', boardId: BOARD_ID }, {}, resolve)
      if (handled) return
    }
    assert.fail('专辑页脚本没有处理列表请求')
  })
}

function open(harness, noteId) {
  return new Promise(resolve => {
    for (const listener of harness.respondListeners) {
      const handled = listener({ action: 'coreadXhsOpenNote', boardId: BOARD_ID, noteId }, {}, resolve)
      if (handled) return
    }
    assert.fail('专辑页脚本没有处理点开笔记的请求')
  })
}

function fakeLink(href, onClick = () => {}) {
  return {
    href,
    textContent: '',
    closest: () => null,
    querySelector: () => null,
    getClientRects: () => [1],
    click: onClick,
    scrollIntoView() {},
  }
}

test('优先返回页面状态里的签名地址，而不是 DOM 的裸链接', async () => {
  const harness = run({
    board: {
      ok: true,
      boardId: BOARD_ID,
      title: 'coread',
      hasMore: false,
      notes: [{ noteId: NOTE_ID, token: 'tk+/=', type: 'normal', title: 'Agent 的三层效率模型', cover: 'https://a/b.jpg' }],
    },
    // DOM 里的卡片 href 是裸链接，脚本不该拿它当打开地址
    links: [fakeLink('https://www.xiaohongshu.com/explore/' + NOTE_ID)],
  })
  const result = await list(harness)
  assert.equal(result.ok, true)
  assert.equal(result.items.length, 1)
  const item = result.items[0]
  assert.equal(item.id, NOTE_ID)
  assert.equal(item.token, 'tk+/=')
  const url = new URL(item.url)
  assert.equal(url.pathname, '/discovery/item/' + NOTE_ID)
  assert.equal(url.searchParams.get('xsec_token'), 'tk+/=')
  assert.equal(url.searchParams.get('xsec_source'), 'pc_share')
  assert.equal(item.title, 'Agent 的三层效率模型')
  assert.equal(item.cover, 'https://a/b.jpg')
})

test('页面状态读不到时退回 DOM 列表（不把整条链路断掉）', async () => {
  const harness = run({
    board: { ok: true, boardId: BOARD_ID, title: 'coread', hasMore: true, notes: [], loading: true },
    links: [fakeLink('https://www.xiaohongshu.com/explore/' + NOTE_ID)],
  })
  const result = await list(harness)
  assert.equal(result.ok, true)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].url, 'https://www.xiaohongshu.com/explore/' + NOTE_ID)
  assert.equal(result.items[0].token, '')
})

test('点开笔记：点的是含目标笔记 id 的链接本身，不点别的元素', async () => {
  let clicked = -1
  const harness = run({
    links: [
      fakeLink('https://www.xiaohongshu.com/explore/' + 'a'.repeat(24), () => { clicked = 0 }),
      fakeLink('https://www.xiaohongshu.com/explore/' + NOTE_ID, () => { clicked = 1 }),
    ],
  })
  const result = await open(harness, NOTE_ID)
  assert.deepEqual({ ...result }, { ok: true })
  assert.equal(clicked, 1)
})
