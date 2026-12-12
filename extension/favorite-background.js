// 收藏夹任务独立于侧栏运行；浏览器关闭期间保留记录，下次启动补查。
const KEY = 'coreadFavoriteBinding'
const ALARM = 'coreadFavoritePoll'
const HOST = 'http://127.0.0.1:7239'

export function parseFavoriteId(input) {
  const value = String(input || '').trim()
  if (/^[1-9]\d{0,19}$/.test(value)) return value
  try {
    const u = new URL(value)
    if (!/(^|\.)bilibili\.com$/.test(u.hostname) || u.protocol !== 'https:') return null
    const id = u.searchParams.get('fid') || u.pathname.match(/\/(?:list|medialist\/play)\/ml(\d+)/)?.[1]
    return /^[1-9]\d{0,19}$/.test(id || '') ? id : null
  } catch { return null }
}

export function installFavoriteBackground() {
  let busy = false
  const read = async () => (await chrome.storage.local.get(KEY))[KEY] || null
  const save = state => chrome.storage.local.set({ [KEY]: state })
  const rpc = async (tab, message) => {
    let timer
    try {
      const result = await Promise.race([
        chrome.tabs.sendMessage(tab.id, message),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('B 站读取超过 25 秒，请稍后重试')), 25000) }),
      ])
      if (!result?.ok) throw Error(result?.error || 'B 站工作页没有响应，请刷新 B 站页面后重试')
      return result
    } finally { clearTimeout(timer) }
  }
  async function workTab() {
    const tabs = await chrome.tabs.query({ url: 'https://www.bilibili.com/*' })
    for (const tab of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(tab.id, { action: 'coreadFavoritePage', folderId: '0', page: 0 })
        if (result) return tab // 无效参数只作脚本存活检查，不请求 B 站。
      } catch {}
    }
    const tab = await chrome.tabs.create({ url: 'https://www.bilibili.com/', active: false })
    for (let n = 0; n < 30; n++) {
      await new Promise(resolve => setTimeout(resolve, 500))
      try {
        if (await chrome.tabs.sendMessage(tab.id, { action: 'coreadFavoritePage', folderId: '0', page: 0 })) return tab
      } catch {}
    }
    throw Error('B 站工作页未能加载，请检查网络后点「立即检查」')
  }
  async function list(tab, id) {
    const items = new Map()
    let title = ''
    for (let page = 1; page <= 100; page++) {
      const result = await rpc(tab, { action: 'coreadFavoritePage', folderId: id, page })
      title = result.title || title
      for (const item of result.items) items.set(item.bvid, item)
      if (!result.more) return { title, items: [...items.values()] }
    }
    throw Error('收藏夹超过本次检查的 2000 项上限，请绑定一个较小的专用收藏夹')
  }
  async function host(path, body) {
    let response
    try {
      response = await fetch(HOST + path, { signal: AbortSignal.timeout(15000),
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
    } catch { throw Error('CoRead 本机服务未响应，请双击 Start-CoRead.vbs 启动后重试') }
    const data = await response.json()
    if (!response.ok) throw Error(data.error || 'CoRead 请求失败：' + response.status)
    return data
  }
  async function poll() {
    if (busy) return
    busy = true
    let state
    try {
      state = await read()
      if (!state) return
      // 主程序没起来时不访问 B 站，也不丢掉待处理项。
      const history = await host('/video-conversations')
      if (!Array.isArray(history.videos)) throw Error('CoRead 视频列表返回异常')
      const tab = await workTab()
      const found = await list(tab, state.id)
      state.title = found.title || state.title
      state.checkedAt = Date.now()
      for (const item of found.items) {
        if (!state.jobs[item.bvid]) state.jobs[item.bvid] = { ...item, status: 'waiting' }
      }
      state.error = ''
      await save(state)
      // 每轮只交一支；前一支处理完才交下一支，避免一次收藏很多导致主程序堆积。
      if (history.videos.some(v => v.pending)) return
      const existing = new Set(history.videos.map(v => v.key))
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'waiting') continue
        const key = 'video_' + job.bvid
        if (existing.has(key)) { job.status = 'existing'; continue }
        if (job.retryAt > Date.now()) continue
        try {
          const src = await rpc(tab, { action: 'coreadVideoTranscript', video: { bvid: job.bvid, p: 1 } })
          const title = src.title || job.title
          await host('/chat', { content: '视频代读\n\n' + title, bookId: key, bookTitle: title,
            guidedReading: { version: 1, input: '', scope: 'video', text: src.text, title,
              sourceUrl: 'https://www.bilibili.com/video/' + job.bvid } })
          job.status = 'submitted'
          job.error = ''
        } catch (e) {
          job.error = String(e.message || e)
          job.retryAt = Date.now() + 30 * 60 * 1000
        }
        break
      }
      await save(state)
    } catch (e) {
      if (state) { state.error = String(e.message || e); await save(state) }
    } finally { busy = false }
  }
  async function command(msg) {
    if (msg.operation === 'status') return { ok: true, state: await read(), busy }
    if (busy) throw Error('正在检查收藏夹，请稍后再试')
    if (msg.operation === 'check') {
      const state = await read()
      if (state) {
        for (const job of Object.values(state.jobs)) job.retryAt = 0
        await save(state)
      }
      await poll()
      return { ok: true, state: await read() }
    }
    busy = true
    try {
      if (msg.operation === 'unbind') {
        await chrome.storage.local.remove(KEY)
        await chrome.alarms.clear(ALARM)
        return { ok: true, state: null }
      }
      if (msg.operation !== 'bind') throw Error('未知操作')
      const id = parseFavoriteId(msg.input)
      if (!id) throw Error('请粘贴含 fid= 的收藏夹链接、/list/ml… 链接，或纯数字收藏夹编号')
      const previous = await read()
      if (previous?.id === id) throw Error('这个收藏夹已经绑定，无需重复绑定')
      const found = await list(await workTab(), id)
      const jobs = Object.fromEntries(found.items.map(item => [item.bvid, { ...item, status: msg.includeExisting ? 'waiting' : 'ignored' }]))
      const state = { id, title: found.title, jobs, checkedAt: Date.now(), error: '' }
      await save(state)
      await chrome.alarms.create(ALARM, { delayInMinutes: 0.1, periodInMinutes: 2 })
      return { ok: true, state }
    } finally { busy = false }
  }
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.action !== 'coreadFavoriteBinding') return
    // 设置只允许扩展自己的页面操作，网页内容脚本不能替用户绑定。
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return
    command(msg).then(respond, e => respond({ ok: false, error: String(e.message || e) }))
    return true
  })
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void poll() })
  async function restore() {
    if (await read() && !await chrome.alarms.get(ALARM)) {
      await chrome.alarms.create(ALARM, { delayInMinutes: 0.1, periodInMinutes: 2 })
    }
  }
  chrome.runtime.onStartup.addListener(restore)
  chrome.runtime.onInstalled.addListener(restore)
  void restore()
}
