const pages = {
  bilibili: 'https://www.bilibili.com/',
  xiaohongshu: 'https://www.xiaohongshu.com/explore',
  douyin: 'https://www.douyin.com/user/self',
}
const PREFIX = 'coreadPlatformLogin:'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function douyinAccountFromPage(openLogin) {
  if (location.origin !== 'https://www.douyin.com') return null
  const header = document.getElementById('douyin-header')
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible'
  // 顶栏头像也可能直接指向 /user/self。左侧「我的」带 from_nav=1，游客也能看到。
  const topBarProfile = [...(header?.querySelectorAll('a[href]') || [])].some(element =>
    element.origin === location.origin && element.pathname === '/user/self' &&
    (new URLSearchParams(element.search).get('enter_method') === 'top_bar' ||
      (!element.search && element.querySelector('img'))) && visible(element))
  const ownPage = /^\/user\/self\/?$/.test(location.pathname) && ['semiTabfavorite_collection', 'semiTabrecord']
    .every(id => { const tab = document.getElementById(id); return tab && visible(tab) })
  if (topBarProfile || ownPage) return { state: 'signed-in' }

  const login = [...(header?.querySelectorAll('button, [role="button"]') || [])]
    .find(element => element.textContent.trim() === '登录' && visible(element))
  const dialog = document.querySelector('#douyin_login_comp_flat_panel')
  if (login || (dialog && visible(dialog) && dialog.textContent.includes('扫码登录'))) {
    if (openLogin && login && !(dialog && visible(dialog))) login.click()
    return { state: 'signed-out' }
  }
  // 「我的」在未登录时也会出现。只有顶栏确实给出个人主页或头像时才确认登录。
  if (!header) return null
  const profile = [...header.querySelectorAll('a[href], [data-e2e]')].find(element =>
    visible(element) && (/\/user\/MS4[A-Za-z0-9_-]+/.test(element.getAttribute('href') || '') ||
      /^(user-avatar|userAvatar|header-user-avatar)$/.test(element.getAttribute('data-e2e') || '')))
  return profile ? { state: 'signed-in' } : null
}

async function readAccountFromExistingPage(site, tabId, openLogin) {
  const message = { action: 'coreadPlatformAccountPage', openLogin }
  const send = () => chrome.tabs.sendMessage(tabId, message, { frameId: 0 })
  try { return await send() }
  catch (error) {
    if (!/Receiving end does not exist/.test(error.message || '')) return null
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (tab?.status !== 'complete' || !tab.url?.startsWith(new URL(pages[site]).origin + '/')) return null
    const target = { tabId }
    const files = site === 'bilibili' ? ['video-url.js', 'video-source.js'] : ['video-url.js', 'reader-appearance.js', 'social-video-entry.js', 'video-source-xhs.js']
    try {
      if (site === 'xiaohongshu') {
        await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['xiaohongshu-page-state.js'] })
      }
      await chrome.scripting.executeScript({ target, files })
      return await send()
    } catch { return null }
  }
}

async function readAccount(site, tabId, openLogin = false, passive = false) {
  const until = Date.now() + 9000
  const origin = new URL(pages[site]).origin
  while (Date.now() < until) {
    const tab = await chrome.tabs.get(tabId)
    if (!tab) break
    if (tab.url?.startsWith(origin + '/') && (site === 'douyin' || tab.status === 'complete')) {
      const result = site === 'douyin'
        ? await chrome.scripting.executeScript({ target: { tabId }, func: douyinAccountFromPage, args: [openLogin] })
          .then(entries => entries[0]?.result).catch(() => null)
        : await readAccountFromExistingPage(site, tabId, openLogin)
      if (result?.state === 'signed-in') return { state: result.state, name: String(result.name || '').slice(0, 80) }
      if (result?.state === 'signed-out') return { state: result.state }
    } else if (!openLogin && tab.status === 'complete' && !tab.pendingUrl && tab.url && tab.url !== 'about:blank') break
    if (passive) break
    await wait(400)
  }
  return { state: 'unknown' }
}

export function installPlatformAccounts(resumeFavorites) {
  const pending = new Map()
  const session = chrome.storage.session

  async function check(site, verify = false) {
    if (pending.has(site)) return pending.get(site)
    const job = checkNow(site, verify).finally(() => pending.delete(site))
    pending.set(site, job)
    return job
  }

  async function checkNow(site, verify) {
    const key = PREFIX + site
    const flow = (await session.get(key))[key]
    if (flow) {
      const account = await readAccount(site, flow.tabId, !flow.prompted).catch(() => ({ state: 'unknown' }))
      if (account.state === 'signed-in') {
        await session.remove(key)
        await chrome.alarms.clear(key)
        if (site !== 'douyin') await chrome.windows.remove(flow.windowId).catch(() => {})
        void resumeFavorites[site]?.()
        return account
      } else if (Date.now() < flow.expires && await chrome.tabs.get(flow.tabId).catch(() => null)) {
        if (!flow.prompted && account.state === 'signed-out') await session.set({ [key]: { ...flow, prompted: true } })
        return { state: 'waiting' }
      } else {
        await session.remove(key)
        await chrome.alarms.clear(key)
      }
    }
    return checkCurrentPage(site, verify)
  }

  async function checkCurrentPage(site, verify) {
    const tabs = await findOpenPages(site)
    for (const tab of tabs) {
      const account = await readAccount(site, tab.id, false, true).catch(() => ({ state: 'unknown' }))
      if (account.state !== 'unknown') return account
    }
    if (verify) {
      if (site === 'douyin') {
        const self = tabs.find(tab => /^\/user\/self\/?$/.test(new URL(tab.url).pathname))
        if (!self) return verifyInBackground(site)
        return readAccount(site, self.id).catch(() => ({ state: 'unknown' }))
      }
      if (tabs.length) return readAccount(site, tabs[0].id).catch(() => ({ state: 'unknown' }))
      return verifyInBackground(site)
    }
    return { state: 'unknown' }
  }

  async function verifyInBackground(site) {
    // 只有进入设置或手动刷新才开核验页。登录轮询和窗口切换都不会走这里。
    const tab = await chrome.tabs.create({ url: pages[site], active: false })
    if (!Number.isInteger(tab.id)) return { state: 'unknown' }
    let touched = false
    const markActivated = ({ tabId }) => { if (tabId === tab.id) touched = true }
    chrome.tabs.onActivated.addListener(markActivated)
    try {
      return await readAccount(site, tab.id).catch(() => ({ state: 'unknown' }))
    } finally {
      const current = await chrome.tabs.get(tab.id).catch(() => null)
      chrome.tabs.onActivated.removeListener(markActivated)
      // 用户切到这里或者已经导航走时，核验页交给用户。
      if (current && !current.active && !touched && current.url === pages[site]) {
        await chrome.tabs.remove(tab.id).catch(() => {})
      }
    }
  }

  async function findOpenPages(site) {
    const origin = new URL(pages[site]).origin
    const tabs = (await chrome.tabs.query({ url: origin + '/*' }))
      .filter(tab => Number.isInteger(tab.id) && tab.url?.startsWith(origin + '/'))
    const rank = tab => tab.status === 'complete' ? (tab.active ? 2 : 1) : 0
    return tabs.sort((a, b) => rank(b) - rank(a))
  }

  async function startLogin(site) {
    const key = PREFIX + site
    const active = (await session.get(key))[key]
    if (site === 'douyin') {
      const previous = active && Date.now() < active.expires ? await chrome.tabs.get(active.tabId).catch(() => null) : null
      const existing = previous?.url?.startsWith('https://www.douyin.com/') ? previous : (await findOpenPages(site))[0]
      const tab = existing ? await chrome.tabs.update(existing.id, { active: true })
        : await chrome.tabs.create({ url: pages[site], active: true })
      if (!Number.isInteger(tab?.id)) throw Error('登录页未打开，请重试')
      if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
      await session.set({ [key]: { tabId: tab.id, expires: Date.now() + 10 * 60 * 1000 } })
      await chrome.alarms.create(key, { periodInMinutes: 1 })
      void check(site).catch(() => {})
      return { state: 'waiting' }
    }
    if (active && Date.now() < active.expires && await chrome.windows.update(active.windowId, { focused: true }).catch(() => null)) {
      return { state: 'waiting' }
    }
    const popup = await chrome.windows.create({ url: pages[site], type: 'popup', width: 980, height: 730 })
    const tab = popup.tabs?.[0] || (await chrome.tabs.query({ windowId: popup.id }))[0]
    if (!Number.isInteger(tab?.id)) throw Error('登录窗口未打开，请重试')
    await session.set({ [key]: { windowId: popup.id, tabId: tab.id, expires: Date.now() + 10 * 60 * 1000 } })
    await chrome.alarms.create(key, { periodInMinutes: 1 })
    void check(site).catch(() => {})
    return { state: 'waiting' }
  }

  chrome.alarms.onAlarm.addListener(alarm => {
    if (!alarm.name.startsWith(PREFIX)) return
    const site = alarm.name.slice(PREFIX.length)
    if (Object.hasOwn(pages, site)) void check(site).catch(() => {})
  })
  chrome.tabs.onRemoved.addListener(tabId => {
    for (const site of Object.keys(pages)) {
      const key = PREFIX + site
      void session.get(key).then(saved => {
        if (saved[key]?.tabId === tabId) return check(site)
      }).catch(() => {})
    }
  })
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.action !== 'coreadPlatformAccount' || !Object.hasOwn(pages, msg.site)
      || !sender.url?.startsWith(chrome.runtime.getURL(''))) return
    const result = msg.operation === 'login' ? startLogin(msg.site)
      : check(msg.site, msg.operation === 'refresh')
    result.then(account => respond({ ok: true, account }), () => respond({ ok: false }))
    return true
  })
}
