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
// 代读任务的主程序按提问编号独立并行；收藏夹后台只负责发现与投递，不把“正在代读”当成
// 阻塞下一项的理由。上限按同时在途（已提交仍在等结果 + 正在准备内容）的代读总数算，
// 手动发起的代读也占名额；空出名额后由下方 drain 立即补位。
export const MAX_ACTIVE_READINGS = 3
// 满额时只需轮询本机 /video-conversations 等腾位，不访问收藏夹。服务进程活着时几秒补位；
// Chrome 可能休眠后台进程，另一个 0.5 分钟的闹钟负责把 drain 唤醒。
const DRAIN_TICK_MS = 3000
const DRAIN_ALARM_DELAY_MINUTES = 0.5
// 三个平台各自一个后台实例，但主程序的名额是一份；正在准备（还没 POST /chat）的项
// 用模块级集合跨平台合并计数，否则三方同时启动会各自以为还有空位而超投。
const activePreparations = new Set()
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

export function installFavoriteBackground(site = 'bilibili', options = {}) {
  const drainTickMs = Number(options.drainTickMs) > 0 ? Number(options.drainTickMs) : DRAIN_TICK_MS
  const maxActive = Number.isInteger(Number(options.maxActive)) && Number(options.maxActive) > 0
    ? Number(options.maxActive) : MAX_ACTIVE_READINGS
  const xhs = site === 'xiaohongshu'
  const dy = site === 'douyin'
  const bili = site === 'bilibili'
  const key = dy ? 'coreadDouyinFavoriteBinding' : xhs ? 'coreadXhsFavoriteBinding' : 'coreadFavoriteBinding'
  const alarmName = dy ? 'coreadDouyinFavoritePoll' : xhs ? 'coreadXhsFavoritePoll' : 'coreadFavoritePoll'
  const drainAlarmName = alarmName + 'Drain'
  const itemId = item => bili ? item.bvid : item.id
  const metaKey = id => dy ? 'dy_' + id : xhs ? 'xhs_' + id : id
  const stoppable = new Map()
  let busy = false
  const preparingIds = new Set()
  let drainRunning = null
  let drainAgain = false
  let drainForce = false
  let drainWakeTimer = null
  const read = async () => (await chrome.storage.local.get(key))[key] || null
  // 并行准备的几项会先后改各自 job 再整体保存。排成一条写队列，防止较早的整包快照
  // 晚到把较新的状态（例如已提交）盖回 waiting。每次保存时取当前快照。
  let writeChain = Promise.resolve()
  const save = state => {
    const snapshot = structuredClone(state)
    const written = writeChain.then(() => chrome.storage.local.set({ [key]: snapshot }))
    writeChain = written.catch(() => {})
    return written
  }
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
    if (!state || state.paused) {
      await chrome.alarms.clear(alarmName)
      chrome.alarms.clear?.(drainAlarmName)?.catch?.(() => {})
      return
    }
    const now = new Date()
    const justAllowed = previousSchedule && !AUTO.isWithinAutoReadWindow(previousSchedule, now)
      && AUTO.isWithinAutoReadWindow(settings.schedule, now)
      && Object.values(state.jobs || {}).some(job => job.status === 'waiting')
    const delay = justAllowed ? 0.5
      : nextAlarmDelayMinutes({ pollMinutes: settings.pollMinutes, schedule: settings.schedule, now })
    await chrome.alarms.create(alarmName, { delayInMinutes: delay })
  }

  async function canAutoRead() {
    return AUTO.isWithinAutoReadWindow((await readAutoSettings()).schedule)
  }

  function sendUsage(rows) {
    for (let i = 0; i < rows.length; i += 100) void host('/usage', rows.slice(i, i + 100)).catch(() => {})
  }

  function usageOf(job, epoch, trigger = 'scheduled') {
  // 只在本机已开启统计时给待读收藏分配随机编号，绝不发送收藏的原始编号。
    return epoch && job?.usage?.epoch === epoch
      ? { mode: 'favorite', surface: site, flow: job.usage.flow, batch: job.initialFavorite ? 'existing' : 'new', trigger }
      : undefined
  }

  function notifyPreparing() {
    const ids = [...preparingIds]
    chrome.runtime.sendMessage?.({ action: 'coreadFavoritePreparing', site, id: ids[0] || '', ids })?.catch?.(() => {})
  }

  function clearDrainWatch() {
    if (drainWakeTimer) { clearTimeout(drainWakeTimer); drainWakeTimer = null }
    chrome.alarms.clear?.(drainAlarmName)?.catch?.(() => {})
  }

  function armDrainWatch() {
    if (!drainWakeTimer) {
      drainWakeTimer = setTimeout(() => {
        drainWakeTimer = null
        void requestDrain().catch(() => {})
      }, drainTickMs)
      drainWakeTimer?.unref?.()
    }
    // 闹钟只作后台被浏览器休眠后的兜底；已存在时不重置，避免每次 tick 都推迟它。
    chrome.alarms.get(drainAlarmName).then(exists => {
      if (!exists) return chrome.alarms.create(drainAlarmName, { delayInMinutes: DRAIN_ALARM_DELAY_MINUTES })
    }).catch(() => {})
  }

  async function submitJob(job, state, tab, usageEpoch, force) {
    const id = String(itemId(job))
    const metadataId = metaKey(id)
    const conversation = 'video_' + metadataId
    const controller = new AbortController()
    const { signal } = controller
    if (!xhs && job.kind !== 'note') stoppable.set(id, { controller, job, state })
    try {
      const src = dy ? await readDouyinFavorite(job, signal) : xhs ? await readXhsFavoriteNote(job, state)
        : await bilibiliVideoSource(tab, job, signal)
      signal.throwIfAborted()
      const title = src.title || job.title
      const scope = src.kind === 'note' ? 'note' : 'video'
      const capabilities = await host('/ping')
      if (capabilities.videoRecommendationVersion !== 1 || (scope === 'note' && capabilities.noteReadingVersion !== 1)) {
        throw Error('请从托盘退出 CoRead，再双击 Start-CoRead.vbs 重启主程序，以启用视频推荐')
      }
      await persistMeta({ [metadataId]: { cover: src.cover, duration: src.duration, owner: src.owner } })
      // 取正文或转写可能花几分钟；提交前按最新时段再确认一次（手动「立即检查」不受时段限制）。
      const permitted = force || await canAutoRead()
      signal.throwIfAborted()
      if (!permitted) return { submitted: false, skipped: true }
      // 自动检出与手动入口一致：先只提交推荐度，不再直接提交整篇代读。
      // 推荐结果由主程序落库；用户看完推荐度后，再在视频列表里按「深度代读」决定是否继续。
      // 从发出推荐请求起由主程序处理停止，不能再把这条记成未提交。
      stoppable.delete(id)
      await host('/chat', {
        content: (scope === 'note' ? '笔记推荐' : '视频推荐') + '\n\n' + title,
        bookId: conversation, bookTitle: title,
        ...(usageOf(job, usageEpoch, force ? 'manual' : 'scheduled')
          ? { usage: usageOf(job, usageEpoch, force ? 'manual' : 'scheduled') } : {}),
        videoRecommendation: { version: 1, input: '', scope, text: src.text, title,
          // 小红书：结果页「去小红书看这条笔记」要用带签名的地址，裸地址在网页版打不开
          sourceUrl: !bili ? (src.noteUrl || job.url) : 'https://www.bilibili.com/video/' + job.bvid } })
      job.status = 'submitted'
      job.error = ''
      // 缓存这次真正打开成功的签名地址：下次重读不用再点卡片，也方便用户手动打开
      if (src.noteUrl) job.noteUrl = src.noteUrl
      await save(state)
      return { submitted: true, title }
    } catch (e) {
      if (signal.aborted) {
        await writeChain
        return { submitted: false, stopped: true }
      }
      stoppable.delete(id)
      if (usageOf(job, usageEpoch, force ? 'manual' : 'scheduled')) {
        sendUsage([{ ...usageOf(job, usageEpoch, force ? 'manual' : 'scheduled'), name: 'prepare_failed' }])
      }
      job.error = String(e.message || e)
      job.retryAt = Date.now() + 30 * 60 * 1000
      // 平台明确拦截（安全限制/要求登录/风控）时先停掉自动检查，别让下一轮接着撞。
      if (e?.risk) state.paused = { at: Date.now(), reason: String(e.message || e) }
      await save(state)
      return { submitted: false, error: job.error }
    } finally { stoppable.delete(id) }
  }

  /**
   * 独立的执行队列：只发现/入队由 poll 负责，这里把已经检出的 waiting 项直接送给主程序。
   * 不再要求“先没有别的代读”，也不要求等下一次发现轮询；主程序本身支持并行。
   * 同时在途的代读（包括手动发起的）达到 MAX_ACTIVE_READINGS 时只保留排队，等腾出名额立即补位。
   */
  async function requestDrain(fromPoll = false) {
    if (drainRunning) { drainAgain = true; return drainRunning }
    drainRunning = (async () => {
      const total = { submitted: 0, remaining: 0, atCapacity: false }
      try {
        for (;;) {
          if (busy && !fromPoll) { drainAgain = true; return total }
          let history
          try { history = await host('/video-conversations') } catch (e) { return total }
          if (!Array.isArray(history.videos)) return total
          const state = await read()
          if (!state || state.paused) { clearDrainWatch(); return total }
          const existing = new Map(history.videos.map(v => [v.key, v]))
          let reconciled = false
          for (const [id, job] of Object.entries(state.jobs || {})) {
            if (job.status !== 'waiting' || preparingIds.has(String(id))) continue
            const previous = existing.get('video_' + metaKey(id))
            const queuedAt = Math.max(job.readdedAt || 0, job.requestedAt || 0)
            // 远端已有这次排队之后的记录（正在读或已读完）：浏览器上次可能没来得及把
            // submitted 写回存储，这里认领它，绝不重复提交。
            if (previous && (!queuedAt || (previous.pendingSince || previous.updatedAt) >= queuedAt)) {
              job.status = 'existing'
              reconciled = true
            }
          }
          if (reconciled) await save(state)
          const waiting = Object.values(state.jobs || {}).filter(job => job.status === 'waiting')
          total.remaining = waiting.length
          if (!waiting.length) { clearDrainWatch(); return total }
          const forcedNow = drainForce
          drainForce = false
          if (!forcedNow && !await canAutoRead()) { clearDrainWatch(); return total }
          const now = Date.now()
          const eligible = waiting.filter(job => !preparingIds.has(String(itemId(job))) && !(Number(job.retryAt) > now))
          if (!eligible.length) { clearDrainWatch(); return total }
          const active = history.videos.filter(v => v.pending).length + activePreparations.size
          const free = Math.max(0, maxActive - active)
          if (!free) { total.atCapacity = true; armDrainWatch(); return total }
          const launch = eligible.slice(0, free)
          let tab = null
          if (bili) {
            try { tab = await workTab() } catch (e) {
              state.error = String(e.message || e)
              await save(state)
              clearDrainWatch()
              return total
            }
          }
          const tokens = launch.map(job => key + ':' + itemId(job))
          for (const token of tokens) activePreparations.add(token)
          for (const job of launch) preparingIds.add(String(itemId(job)))
          notifyPreparing()
          const results = await Promise.allSettled(launch.map(job =>
            submitJob(job, state, tab, history.usageEpoch, forcedNow)
              .finally(() => {
                preparingIds.delete(String(itemId(job)))
                activePreparations.delete(key + ':' + itemId(job))
                notifyPreparing()
              })))
          for (const result of results) if (result.status === 'fulfilled' && result.value?.submitted) total.submitted++
          // 重新取历史与本机状态：成功的项已占住名额，失败的项已设 retryAt；还有空位就继续补。
          total.remaining = Object.values(state.jobs || {}).filter(job => job.status === 'waiting').length
          if (!total.remaining) { clearDrainWatch(); return total }
        }
      } finally {
        // 调用方 await 到的是这一轮真正跑完的结果。
      }
    })().finally(() => {
      drainRunning = null
      if (drainAgain && !busy) { drainAgain = false; void requestDrain().catch(() => {}) }
    })
    return drainRunning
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
      const usage = job => usageOf(job, history.usageEpoch, retryNow ? 'manual' : 'scheduled')
      const permitted = retryNow || await canAutoRead()
      // 在途名额要连“正在准备内容、还没到主程序”的任务一起算，所以这一步先看历史 pending 数；
      // requestDrain 启动任务后还会把 preparingIds 计入。
      const activeBefore = history.videos.filter(v => v.pending).length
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
          if (permitted && activeBefore >= maxActive && !job.usage.queued) {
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
      // 发现只是把收藏记成 waiting；真正投递与名额控制交给独立的执行队列，
      // 检出的任务直接交给主程序并行代读，不再等下一次发现轮询。
      if (retryNow) drainForce = true
      const drained = await requestDrain(true)
      if (drained?.submitted) {
        return drained.remaining
          ? `已提交 ${drained.submitted} 项代读，还有 ${drained.remaining} 项排队中。`
          : `已提交 ${drained.submitted} 项代读。`
      }
      if (drained?.remaining) {
        return drained?.atCapacity
          ? `已有 ${maxActive} 项在同时处理，其余收藏排队中，空出名额后会自动继续。`
          : '收藏已记录，等待读取内容。'
      }
      return '检查完成，没有待代读的收藏。'
    } catch (e) {
      if (state) {
        state.error = String(e.message || e)
        state.lastAttemptAt = Date.now()
        if (e?.risk) state.paused = { at: Date.now(), reason: String(e.message || e) }
        await save(state)
      }
    }
  }
  async function poll(retryNow = false) {
    if (busy) return
    // 上一轮投递可能还在取字幕/转写（几分钟）；发现检查等它收尾再读写同一份状态，
    // 否则检查时的整包状态可能盖掉刚提交的状态。满额等待的 drain 很快返回，不会卡住。
    if (drainRunning) { try { await drainRunning } catch {} }
    if (busy) return
    busy = true
    // 多个平台可能同时触发检查，发现动作依次来，避免同时撞平台；代读投递走独立队列。
    const next = runningPoll.then(() => pollOnce(retryNow))
    runningPoll = next.catch(() => {})
    try { return await next } finally {
      // 这一轮结束后统一决定下一次：被平台要求处理就清掉闹钟（等用户「立即检查」），
      // 否则 24–36 分钟后随机再来一次。
      try { await scheduleNext() } catch {}
      busy = false
      if (drainAgain) { drainAgain = false; void requestDrain().catch(() => {}) }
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
      return { ok: true, state: await read(), busy: busy || !!drainRunning,
        preparingId: [...preparingIds][0] || '', preparingIds: [...preparingIds] }
    }
    if (busy || drainRunning) throw Error('正在检查收藏夹，请稍后再试')
    if (msg.operation === 'check') {
      const outcome = await poll(true)
      return { ok: true, state: await read(), outcome }
    }
    busy = true
    try {
      if (msg.operation === 'unbind') {
        await chrome.storage.local.remove(key)
        await chrome.alarms.clear(alarmName)
        clearDrainWatch()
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
      // 勾选「也代读已有收藏」时，这些项在绑定时就已经检出，直接交给执行队列；
      // 时段外仍按定时规则等待，不会因为点了一次绑定就绕过用户设的代读时段。
      busy = false
      await requestDrain().catch(() => {})
      return { ok: true, state: await read() }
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
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === alarmName) void poll()
    else if (alarm.name === drainAlarmName) void requestDrain().catch(() => {})
  })
  async function restore(recoverMissed = false) {
    const state = await read()
    if (!state) return
    // 已暂停的平台不因为后台被唤醒就重新开始检查。
    if (state.paused) { await chrome.alarms.clear(alarmName); clearDrainWatch(); return }
    // 浏览器/电脑关机期间闹钟不会补执行。唤醒后先补查一次，避免这段时间新增的收藏
    // 只能等到下一轮随机闹钟，甚至因旧闹钟状态残留而长期看不见。
    if (recoverMissed) await poll()
    // 后台因任何原因重新醒来时，已检出的等待项与满额后腾出的名额都要马上续上，不等发现轮询。
    else void requestDrain().catch(() => {})
    if (!await chrome.alarms.get(alarmName)) await scheduleNext()
  }
  chrome.runtime.onStartup.addListener(() => { void restore(true) })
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
