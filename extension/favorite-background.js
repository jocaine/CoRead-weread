// 收藏夹任务独立于侧栏运行；浏览器关闭期间保留记录，下次启动补查。
import './auto-read-settings.js'
import { listXhsFavorite, parseXhsBoard, readXhsFavoriteNote } from './favorite-xhs.js'
import { transcribeOffscreen } from './offscreen-transcribe.js'

import { listDouyinFavorite, readDouyinFavorite } from './favorite-douyin.js'

const AUTO = globalThis.CoReadAutoReadSettings
const HOST = 'http://127.0.0.1:7239'
// 默认检查间隔。2026-12-14 小红书风控事件后从 2 分钟改为 30 分钟（用户可在设置里改），
// 并保留 ±20% 随机浮动：固定 2 分钟一次的“心跳”本身就是一个显眼的自动化特征。
export const FAVORITE_POLL_MINUTES = AUTO.DEFAULT_POLL_MINUTES
export const FAVORITE_POLL_JITTER = 0.2
let runningPoll = Promise.resolve()

export function nextFavoritePollMinutes(minutes = FAVORITE_POLL_MINUTES, random = Math.random) {
  const base = AUTO.normalizePollMinutes(minutes)
  const r = Math.min(1, Math.max(0, Number(random()) || 0))
  const delay = base * (1 - FAVORITE_POLL_JITTER + r * FAVORITE_POLL_JITTER * 2)
  // 随机下限也不低于用户能设的最小值（15 分钟），否则“最小 15”会实际跑成 12 分钟。
  return Number(Math.max(AUTO.MIN_POLL_MINUTES, delay).toFixed(2))
}

/**
 * 下一次自动检查取常规间隔和下一次时段开始中较早的一个。
 * 即使尚未发现待读，也要进时段检查一次，否则较长的间隔可能反复跳过整个时段。
 */
export function nextAlarmDelayMinutes({ pollMinutes = FAVORITE_POLL_MINUTES, schedule = null, now = new Date(), random = Math.random } = {}) {
  const delay = nextFavoritePollMinutes(pollMinutes, random)
  const range = AUTO.normalizeSchedule(schedule)
  if (!range.enabled) return delay
  const start = AUTO.parseClock(range.start)
  const at = new Date(now)
  at.setHours(Math.floor(start / 60), start % 60, 0, 0)
  if (at <= now) at.setDate(at.getDate() + 1)
  const until = (at.getTime() - now.getTime()) / 60000
  return Math.min(delay, Math.max(0.5, Math.ceil(until * 100) / 100))
}

const BILI_RISK_CODES = new Set(['-101', '-352', '-412', '-509', '-799', 'login'])
const BILI_RISK_TEXT = /风控|HTTP 412|未登录|没有登录|登录失效|请求被拦截|过于频繁|安全验证/

/** B 站的错误是“平台要人处理”（登录失效/风控），还是普通网络抖动。 */
export function isBilibiliRisk(code, message) {
  return BILI_RISK_CODES.has(String(code ?? '')) || BILI_RISK_TEXT.test(String(message || ''))
}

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

export function installFavoriteBackground(site = 'bilibili') {
  const xhs = site === 'xiaohongshu'
  const dy = site === 'douyin'
  const bili = site === 'bilibili'
  const key = dy ? 'coreadDouyinFavoriteBinding' : xhs ? 'coreadXhsFavoriteBinding' : 'coreadFavoriteBinding'
  const alarmName = dy ? 'coreadDouyinFavoritePoll' : xhs ? 'coreadXhsFavoritePoll' : 'coreadFavoritePoll'
  const itemId = item => bili ? item.bvid : item.id
  const metaKey = id => dy ? 'dy_' + id : xhs ? 'xhs_' + id : id
  const stoppable = new Map()
  let busy = false
  let preparingId = ''
  const read = async () => (await chrome.storage.local.get(key))[key] || null
  const save = state => chrome.storage.local.set({ [key]: state })
  const readAutoSettings = async () => {
    try {
      const stored = await chrome.storage.local.get(AUTO.KEY)
      return AUTO.normalizeSettings(stored?.[AUTO.KEY])
    } catch { return AUTO.normalizeSettings(null) }
  }
  const send = async (tab, message) => {
    let timer
    try {
      return await Promise.race([
        chrome.tabs.sendMessage(tab.id, message),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('B 站读取超过 25 秒，请稍后重试')), 25000) }),
      ])
    } finally { clearTimeout(timer) }
  }
  const bilibiliError = result => {
    const text = result?.error || 'B 站工作页没有响应，请刷新 B 站页面后重试'
    const error = Error(text)
    if (isBilibiliRisk(result?.code, text)) {
      error.risk = true
      if (result?.code !== undefined) error.code = String(result.code)
    }
    return error
  }
  const rpc = async (tab, message) => {
    const result = await send(tab, message)
    if (!result?.ok) throw bilibiliError(result)
    return result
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
      if (!result.more) return { title, items: [...items.values()], complete: result.more === false }
    }
    throw Error('收藏夹超过本次检查的 2000 项上限，请绑定一个较小的专用收藏夹')
  }
  async function discover(target, tab) {
    if (dy) return listDouyinFavorite(target)
    if (xhs) return listXhsFavorite(target)
    return list(tab || await workTab(), target.id)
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
  /** 只确认本机服务还活着（/ping），不碰收藏夹、不触发任何平台请求。 */
  async function hostReachable() {
    try {
      const response = await fetch(HOST + '/ping', { signal: AbortSignal.timeout(3000) })
      return response.ok
    } catch { return false }
  }
  async function transcriptCache(key) {
    let response
    try {
      response = await fetch(HOST + '/video-transcript?key=' + encodeURIComponent(key), { signal: AbortSignal.timeout(15000) })
    } catch { throw Error('CoRead 本机服务未响应，请双击 Start-CoRead.vbs 启动后重试') }
    const data = await response.json().catch(() => null)
    if (!response.ok || !data || !Object.hasOwn(data, 'transcript')) throw Error('请重启 CoRead 主程序，以启用视频字幕缓存')
    return data.transcript
  }
  /** B 站收藏视频：优先用字幕；字幕走不通时取独立音轨，交给语音识别转写。 */
  async function bilibiliVideoSource(tab, job, signal) {
    const result = await send(tab, { action: 'coreadVideoTranscript', video: { bvid: job.bvid, p: 1 } })
    signal.throwIfAborted()
    if (result?.ok) return result
    if (!result?.fallback) throw bilibiliError(result)
    const key = 'video_' + job.bvid
    const saved = await transcriptCache(key)
    signal.throwIfAborted()
    if (saved?.text) return { ...saved, title: saved.title || job.title, cover: job.cover }
    const media = await rpc(tab, { action: 'coreadVideoAudio', video: { bvid: job.bvid, p: 1 } })
    if (!Array.isArray(media.addresses) || !media.addresses.length) throw Error('B 站没有给这支视频提供可直接读取的音轨。')
    const transcribed = await transcribeOffscreen(media, key, 'B 站视频转写失败', signal)
    return { text: transcribed.text, segments: transcribed.segments, title: media.title || job.title,
      duration: media.duration, cover: media.cover || job.cover, owner: media.owner || '' }
  }
  async function persistMeta(entries, onlyMissing = false) {
    // 直接存入已有的本机资料表；侧栏下次刷新从这里读取，无需重新找视频页面。
    return host('/video-meta', { entries, onlyMissing })
  }
  /** 把下一次检查排成一次性闹钟：间隔随机浮动，不再用固定 2 分钟的周期闹钟。 */
  async function scheduleNext(previousSchedule) {
    const [state, settings] = await Promise.all([read(), readAutoSettings()])
    if (!state || state.paused) { await chrome.alarms.clear(alarmName); return }
    const now = new Date()
    const justAllowed = previousSchedule && !AUTO.isWithinAutoReadWindow(previousSchedule, now)
      && AUTO.isWithinAutoReadWindow(settings.schedule, now)
      && Object.values(state.jobs || {}).some(job => job.status === 'waiting')
    const delay = justAllowed ? 0.5
      : nextAlarmDelayMinutes({ pollMinutes: settings.pollMinutes, schedule: settings.schedule, now })
    await chrome.alarms.create(alarmName, { delayInMinutes: delay })
  }

  async function pollOnce(retryNow) {
    let state
    try {
      state = await read()
      if (!state) return
      // 被平台拦下后已经自动暂停；只有用户点「立即检查」才会再试一次。
      if (state.paused && !retryNow) return
      if (retryNow) {
        for (const job of Object.values(state.jobs)) job.retryAt = 0
      }
      state.lastAttemptAt = Date.now()
      // 主程序没起来时不访问站点，也不丢掉待处理项。
      const history = await host('/video-conversations')
      if (!Array.isArray(history.videos)) throw Error('CoRead 视频列表返回异常')
      const tab = bili ? await workTab() : null
      const found = await discover(state, tab)
      const entries = Object.fromEntries(found.items.map(item => [metaKey(itemId(item)),
        { cover: item.cover, duration: item.duration, owner: item.owner }]))
      const saved = await persistMeta(entries, true)
      // 补回旧版本已代读但未保存封面的记录，包含已移出收藏夹的视频。
      const missing = !bili ? [] : [...new Set(history.videos.map(v => v.key.match(/^video_(BV[0-9A-Za-z]+)/)?.[1])
        .filter(bvid => bvid && !saved.entries?.[bvid]?.cover))].slice(0, 12)
      if (missing.length) {
        try {
          const covers = await rpc(tab, { action: 'coreadVideoCovers', bvids: missing })
          await persistMeta(covers.covers || {}, true)
        } catch (error) {
          console.warn('[CoRead favorite] 旧视频补封面失败，下次检查再试', error)
        }
      }
      const previousCheckAt = state.checkedAt
      state.title = found.title || state.title
      state.checkedAt = Date.now()
      delete state.paused
      const existing = new Map(history.videos.map(v => [v.key, v]))
      const itemIds = found.items.map(itemId)
      delete state.itemIds
      delete state.noteIds
      const pastBoardTail = new Set()
      if (found.complete) {
        // 只用确认读全的清单判断移出。列表没加载完时，没看到的作品可能还在后面。
        const present = new Set(itemIds)
        for (const [id, job] of Object.entries(state.jobs)) {
          if (!present.has(id)) job.status = 'removed'
        }
        if (found.ordered) {
          // 对按加入顺序展示的清单，用上次完整清单的尾项作分界；
          // 尾项找不到时无法判断哪些旧内容移到了这条分界之后。
          const previousTail = state.boardTailId
          const boundary = previousTail ? itemIds.indexOf(previousTail) : -1
          if (boundary >= 0) {
            for (const id of itemIds.slice(boundary + 1)) pastBoardTail.add(id)
          }
          state.boardTailId = itemIds.at(-1) || ''
        }
      }
      for (const item of found.items) {
        const id = itemId(item)
        const prior = Object.hasOwn(state.jobs, id) ? state.jobs[id] : null
        // 旧版没存逐条收藏时间。升级后的第一次检查，只把上次检查之后的收藏判为重新加入。
        const newerCollection = bili && item.addedAt > (prior?.addedAt || previousCheckAt || state.checkedAt)
        // 合并而不是只换 url：小红书刷新时会带回新的 token/签名地址；没带的时候要保留旧的，
        // 否则每轮都会被列表里的裸地址冲掉，之前点卡片拿到的签名就白拿了。
        if (newerCollection || prior?.status === 'removed' || (prior && pastBoardTail.has(id))) {
          state.jobs[id] = { ...prior, ...item, status: 'waiting', usage: undefined, initialFavorite: false,
            readdedAt: newerCollection ? item.addedAt : state.checkedAt, retryAt: 0, error: '' }
        } else if (!prior) state.jobs[id] = { ...item, status: 'waiting' }
        else if (!bili) Object.assign(prior, item)
        else if (item.addedAt && !prior.addedAt) prior.addedAt = item.addedAt
      }
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'waiting') continue
        const previous = existing.get('video_' + metaKey(itemId(job)))
        const queuedAt = Math.max(job.readdedAt || 0, job.requestedAt || 0)
        if (previous && (!queuedAt || (previous.pendingSince || previous.updatedAt) >= queuedAt)) job.status = 'existing'
      }
      state.error = ''
      // 只在本机已同意统计时给待读收藏分配随机编号，绝不发送收藏的原始编号。
      const usage = (job) => history.usageEpoch && job?.usage?.epoch === history.usageEpoch
        ? { mode: 'favorite', surface: site, flow: job.usage.flow, batch: job.initialFavorite ? 'existing' : 'new',
            trigger: retryNow ? 'manual' : 'scheduled' } : undefined
      const sendUsage = rows => {
        for (let i = 0; i < rows.length; i += 100) void host('/usage', rows.slice(i, i + 100)).catch(() => {})
      }
      const canAutoRead = async () => retryNow || AUTO.isWithinAutoReadWindow((await readAutoSettings()).schedule)
      const permitted = await canAutoRead()
      if (history.usageEpoch) {
        const events = []
        const waiting = Object.values(state.jobs).filter(j => j.status === 'waiting')
        if (!waiting.length && found.complete) events.push({ name: 'no_new', surface: site, mode: 'favorite' })
        for (const job of waiting) {
          if (!usage(job)) {
            job.usage = { epoch: history.usageEpoch, flow: crypto.randomUUID() }
            events.push({ ...usage(job), name: 'discovered' })
          }
          const step = !permitted ? 'waiting_window' : 'eligible'
          if (!job.usage[step]) {
            job.usage[step] = true
            events.push({ ...usage(job), name: step })
          }
          if (permitted && history.videos.some(v => v.pending) && !job.usage.queued) {
            job.usage.queued = true
            events.push({ ...usage(job), name: 'waiting_queue' })
          }
        }
        sendUsage(events)
      }
      await save(state)
      // 定时任务：自动检查发现的新收藏只在用户设定的时段内代读；手动点「立即检查」（retryNow）不受限制。
      // 窗口放在检查完之后再判断：检查本身可能跨过窗口开始的那几秒。
      // 时段外只检查、记录新收藏，不代读：不打开笔记页、不调用模型（不花高峰价）。
      if (!permitted) return
      if (!Object.values(state.jobs).some(job => job.status === 'waiting')) {
        return !found.complete
          ? (xhs ? '专辑清单尚未确认读全。' : '收藏清单尚未确认读全。')
          : Object.values(state.jobs).some(job => job.status === 'ignored')
          ? '检查完成，没有待代读的收藏。绑定时跳过的已有收藏仍保留在收藏夹。'
          : '检查完成，没有待代读的收藏。'
      }
      // 每轮只交一支；前一支处理完才交下一支，避免一次收藏很多导致主程序堆积。
      if (history.videos.some(v => v.pending)) return '已有一项正在代读，其余收藏继续排队。'
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'waiting') continue
        const metadataId = metaKey(itemId(job))
        const conversation = 'video_' + metadataId
        if (job.retryAt > Date.now()) continue
        const id = String(itemId(job))
        const controller = new AbortController()
        const { signal } = controller
        if (!xhs && job.kind !== 'note') stoppable.set(id, { controller, job, state })
        try {
          preparingId = itemId(job)
          notifyPreparing()
          const src = dy ? await readDouyinFavorite(job, signal) : xhs ? await readXhsFavoriteNote(job, state)
            : await bilibiliVideoSource(tab, job, signal)
          signal.throwIfAborted()
          const title = src.title || job.title
          const scope = src.kind === 'note' ? 'note' : 'video'
          if (scope === 'note' && (await host('/ping')).noteReadingVersion !== 1) {
            throw Error('请从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用图文笔记代读')
          }
          await persistMeta({ [metadataId]: { cover: src.cover, duration: src.duration, owner: src.owner } })
          // 取正文或转写可能花几分钟，提交前按最新设置再确认一次。
          if (!await canAutoRead()) return
          signal.throwIfAborted()
          stoppable.delete(id)
          await host('/chat', { content: (scope === 'note' ? (dy ? '图文代读' : '笔记代读') : '视频代读') + '\n\n' + title,
            bookId: conversation, bookTitle: title, usage: usage(job),
            guidedReading: { version: 1, input: '', scope, text: src.text, title,
              // 小红书：结果页「去小红书看这条笔记」要用带签名的地址，裸地址在网页版打不开
              sourceUrl: !bili ? (src.noteUrl || job.url) : 'https://www.bilibili.com/video/' + job.bvid } })
          job.status = 'submitted'
          job.error = ''
          // 缓存这次真正打开成功的签名地址：下次重读不用再点卡片，也方便用户手动打开
          if (src.noteUrl) job.noteUrl = src.noteUrl
          await save(state)
          return `已提交「${title}」代读。`
        } catch (e) {
          if (signal.aborted) return
          if (usage(job)) sendUsage([{ ...usage(job), name: 'prepare_failed' }])
          job.error = String(e.message || e)
          job.retryAt = Date.now() + 30 * 60 * 1000
          // 平台明确拦截（安全限制/要求登录/风控）时先停掉自动检查，别让下一轮接着撞。
          if (e?.risk) state.paused = { at: Date.now(), reason: String(e.message || e) }
        } finally { stoppable.delete(id) }
        await save(state)
        return
      }
    } catch (e) {
      if (state) {
        state.error = String(e.message || e)
        state.lastAttemptAt = Date.now()
        if (e?.risk) state.paused = { at: Date.now(), reason: String(e.message || e) }
        await save(state)
      }
    }
  }
  function notifyPreparing() {
    chrome.runtime.sendMessage?.({ action: 'coreadFavoritePreparing', site, id: preparingId })?.catch(() => {})
  }
  async function poll(retryNow = false) {
    if (busy) return
    busy = true
    // 多个平台可能同时触发检查，依次确认本机有没有正在代读的任务。
    const next = runningPoll.then(() => pollOnce(retryNow))
    runningPoll = next.catch(() => {})
    try { return await next } finally {
      if (preparingId) {
        preparingId = ''
        notifyPreparing()
      }
      // 这一轮结束后统一决定下一次：被平台要求处理就清掉闹钟（等用户「立即检查」），
      // 否则 24–36 分钟后随机再来一次。
      try { await scheduleNext() } catch {}
      busy = false
    }
  }
  async function command(msg) {
    if (msg.operation === 'stop') {
      const task = stoppable.get(String(msg.id))
      if (!task) throw Error('准备阶段已结束，请在代读列表查看当前进度')
      task.controller.abort()
      // 立即保存，避免等待下次收藏检查时把用户主动停止当成失败重试。
      task.job.status = 'stopped'
      task.job.error = ''
      delete task.job.retryAt
      await save(task.state)
      return { ok: true }
    }
    if (msg.operation === 'status') {
      // 上一次检查时本机服务不在，留下的是旧错误；用户重新打开设置页时服务若已起来，
      // 就把这条错误清掉（只查 /ping，不访问收藏夹），避免一直显示“未响应”。
      const state = await read()
      if (!busy && state && /本机服务未响应/.test(String(state.error || '')) && await hostReachable() && !busy) {
        state.error = ''
        await save(state)
      }
      return { ok: true, state: await read(), busy, preparingId }
    }
    if (busy) throw Error('正在检查收藏夹，请稍后再试')
    if (msg.operation === 'check') {
      const outcome = await poll(true)
      return { ok: true, state: await read(), outcome }
    }
    busy = true
    try {
      if (msg.operation === 'unbind') {
        await chrome.storage.local.remove(key)
        await chrome.alarms.clear(alarmName)
        return { ok: true, state: null }
      }
      if (msg.operation !== 'bind') throw Error('未知操作')
      const target = dy ? { id: String(msg.input || '').trim() } : xhs ? parseXhsBoard(msg.input) : { id: parseFavoriteId(msg.input) }
      if (!target?.id) throw Error(dy ? '请输入抖音收藏夹名称' : xhs ? '请粘贴小红书网页版的专辑链接（地址含 /board/）'
        : '请粘贴含 fid= 的收藏夹链接、/list/ml… 链接，或纯数字收藏夹编号')
      const previous = await read()
      if (previous?.id === target.id && previous.url === target.url) throw Error('这个收藏夹已经绑定，无需重复绑定')
      const found = await discover(target)
      const jobs = Object.fromEntries(found.items.map(item => [itemId(item), previous?.id === target.id
        && Object.hasOwn(previous.jobs, itemId(item))
        ? { ...previous.jobs[itemId(item)], ...item }
        : { ...item, status: msg.includeExisting ? 'waiting' : 'ignored', initialFavorite: true }]))
      const state = { ...target, title: found.title, jobs, checkedAt: Date.now(), lastAttemptAt: Date.now(), error: '' }
      if (found.ordered) state.boardTailId = found.items.length ? itemId(found.items.at(-1)) : ''
      await save(state)
      await scheduleNext()
      return { ok: true, state }
    } finally { busy = false }
  }
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.action !== 'coreadFavoriteBinding') return
    if ((msg.site || 'bilibili') !== site) return
    // 设置只允许扩展自己的页面操作，网页内容脚本不能替用户绑定。
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return
    command(msg).then(respond, e => respond({ ok: false, error: String(e.message || e) }))
    return true
  })
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === alarmName) void poll() })
  async function restore() {
    const state = await read()
    if (!state) return
    // 已暂停的平台不因为后台被唤醒就重新开始检查。
    if (state.paused) { await chrome.alarms.clear(alarmName); return }
    if (!await chrome.alarms.get(alarmName)) await scheduleNext()
  }
  chrome.runtime.onStartup.addListener(restore)
  chrome.runtime.onInstalled.addListener(() => { void scheduleNext().catch(() => {}) })
  // 用户改了检查间隔/定时设置：马上按新间隔重排下一次检查（三个平台各自有一份闹钟）。
  chrome.storage.onChanged?.addListener?.((changes, area) => {
    if (area === 'local' && changes[AUTO.KEY]) {
      const previous = AUTO.normalizeSettings(changes[AUTO.KEY].oldValue)
      void scheduleNext(previous.schedule).catch(() => {})
    }
  })
  void restore()
  return () => poll(true)
}
