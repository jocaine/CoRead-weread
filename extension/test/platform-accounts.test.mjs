import test from 'node:test'
import assert from 'node:assert/strict'
import { installPlatformAccounts } from '../platform-accounts.js'

test('核验当前登录、复用已开网页，且不会关闭用户的标签页', async () => {
  const oldChrome = globalThis.chrome
  const session = {}, tabs = new Map(), closed = [], removed = [], prompted = [], resumed = []
  const states = { bilibili: 'signed-out', xiaohongshu: 'signed-in', douyin: 'signed-out' }
  let listener, next = 0
  let douyinProbe, activated, activateProbe = false
  const create = ({ url, active }) => {
    const tab = { id: ++next, url, active, status: 'complete' }
    tabs.set(tab.id, tab)
    return tab
  }
  create({ url: 'https://www.bilibili.com/' })
  create({ url: 'https://www.xiaohongshu.com/explore' })
  const activeDouyin = create({ url: 'https://www.douyin.com/video/7697619165984855396' })
  activeDouyin.active = true
  globalThis.chrome = {
    storage: { session: {
      get: async key => ({ [key]: session[key] }),
      set: async data => { Object.assign(session, data) },
      remove: async key => { delete session[key] },
    } },
    tabs: {
      create: async options => create(options),
      query: async ({ url }) => [...tabs.values()].filter(tab => tab.url.startsWith(url.slice(0, -1))),
      get: async id => tabs.get(id),
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      remove: async id => { removed.push(id); tabs.delete(id) },
      onRemoved: { addListener() {} },
      onActivated: { addListener: fn => { activated = fn }, removeListener: () => { activated = null } },
      sendMessage: async (id, msg) => {
        const site = tabs.get(id).url.includes('bilibili.com') ? 'bilibili' : 'xiaohongshu'
        if (msg.openLogin) prompted.push(site)
        if (activateProbe) activated?.({ tabId: id })
        return { state: states[site], name: '测试账号' }
      },
    },
    windows: {
      create: async options => ({ id: 99, tabs: [create(options)] }),
      remove: async id => { closed.push(id); tabs.delete(4) },
    },
    scripting: { executeScript: async ({ target, args, func }) => {
      assert.match(tabs.get(target.tabId).url, /^https:\/\/www\.douyin\.com\//)
      if (args[0]) prompted.push('douyin')
      douyinProbe = func
      if (target.tabId !== activeDouyin.id && tabs.get(target.tabId).url !== 'https://www.douyin.com/user/self') {
        return [{ result: { state: 'unknown' } }]
      }
      return [{ result: { state: states.douyin } }]
    } },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: { addListener() {} } },
    runtime: { getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } } },
  }
  const request = (site, operation) => new Promise(resolve => listener(
    { action: 'coreadPlatformAccount', site, operation }, { url: 'chrome-extension://test/sidebar.html' }, resolve,
  ))
  try {
    installPlatformAccounts({ bilibili: () => resumed.push('bilibili'), xiaohongshu: () => resumed.push('xiaohongshu') })
    assert.equal((await request('bilibili', 'status')).account.state, 'signed-out')
    assert.deepEqual((await request('xiaohongshu', 'status')).account, { state: 'signed-in', name: '测试账号' })
    for (let i = 0; i < 3; i++) assert.equal((await request('douyin', 'refresh')).account.state, 'signed-out')
    assert.equal(next, 3)
    assert.deepEqual(removed, [])
    assert.equal((await request('bilibili', 'login')).account.state, 'waiting')
    assert.equal((await request('bilibili', 'status')).account.state, 'waiting')
    assert.deepEqual(prompted, ['bilibili'])
    states.bilibili = 'signed-in'
    assert.equal((await request('bilibili', 'status')).account.state, 'signed-in')
    assert.deepEqual(resumed, ['bilibili'])
    assert.deepEqual(closed, [99])
    assert.equal((await request('douyin', 'status')).account.state, 'signed-out')
    assert.equal((await request('douyin', 'login')).account.state, 'waiting')
    assert.equal((await request('douyin', 'status')).account.state, 'waiting')
    assert.deepEqual(prompted, ['bilibili', 'douyin'])
    states.douyin = 'signed-in'
    assert.equal((await request('douyin', 'status')).account.state, 'signed-in')
    assert.deepEqual(resumed, ['bilibili'])
    assert.deepEqual(closed, [99])
    assert.equal(next, 4)
    assert.equal(tabs.get(activeDouyin.id), activeDouyin)
    assert.deepEqual(removed, [])
    assert.equal(Object.keys(session).length, 0)
    tabs.delete(activeDouyin.id)
    assert.equal((await request('douyin', 'status')).account.state, 'unknown')
    assert.equal(next, 4)
    assert.equal((await request('douyin', 'refresh')).account.state, 'signed-in')
    assert.deepEqual(removed, [5])
    for (const id of [...tabs.keys()]) tabs.delete(id)
    installPlatformAccounts({})
    for (const site of ['bilibili', 'xiaohongshu']) {
      assert.deepEqual((await request(site, 'refresh')).account, { state: 'signed-in', name: '测试账号' })
    }
    assert.deepEqual(removed, [5, 6, 7], '只关闭检查自己创建的后台页')
    states.bilibili = 'signed-out'
    assert.equal((await request('bilibili', 'refresh')).account.state, 'signed-out')
    assert.deepEqual(removed, [5, 6, 7, 8], '凭证失效后，直接查网站得到未登录')
    activateProbe = true
    assert.equal((await request('xiaohongshu', 'refresh')).account.state, 'signed-in')
    assert.ok(tabs.has(9), '曾被用户激活的核验页需要保留')

    const oldDocument = globalThis.document
    const oldLocation = globalThis.location
    const oldStyle = globalThis.getComputedStyle
    const rendered = { getClientRects: () => [1] }
    const ordinaryLink = { ...rendered, origin: 'https://www.douyin.com', pathname: '/user/self', search: '?from_nav=1',
      getAttribute: () => '/user/self?from_nav=1' }
    const login = { ...rendered, textContent: '登录' }
    let links = [ordinaryLink], tabsVisible = false, loginVisible = true
    const header = { querySelectorAll: selector => selector.startsWith('button') ? (loginVisible ? [login] : []) : links }
    globalThis.getComputedStyle = () => ({ visibility: 'visible' })
    globalThis.location = new URL('https://www.douyin.com/jingxuan')
    globalThis.document = {
      getElementById: id => id === 'douyin-header' ? header : tabsVisible ? rendered : null,
      querySelector: () => null,
    }
    try {
      assert.deepEqual(douyinProbe(false), { state: 'signed-out' })
      loginVisible = false
      assert.equal(douyinProbe(false), null, '普通「我的」链接不能证明已登录')
      links = [{ ...ordinaryLink, search: '', querySelector: selector => selector === 'img' ? rendered : null }]
      assert.deepEqual(douyinProbe(false), { state: 'signed-in' }, '顶栏头像没有来源参数')
      links = [{ ...ordinaryLink, search: '?enter_from=discover&enter_method=top_bar' }]
      assert.deepEqual(douyinProbe(false), { state: 'signed-in' })
      links = [ordinaryLink]
      tabsVisible = true
      globalThis.location = new URL('https://www.douyin.com/user/self?from_tab_name=main')
      assert.deepEqual(douyinProbe(false), { state: 'signed-in' })
    } finally {
      globalThis.document = oldDocument
      globalThis.location = oldLocation
      globalThis.getComputedStyle = oldStyle
    }
  } finally { globalThis.chrome = oldChrome }
})
