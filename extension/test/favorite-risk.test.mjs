import test from 'node:test'
import assert from 'node:assert/strict'
import '../auto-read-settings.js'
import {
  FAVORITE_POLL_JITTER, FAVORITE_POLL_MINUTES, installFavoriteBackground,
  isBilibiliRisk, nextAlarmDelayMinutes, nextFavoritePollMinutes,
} from '../favorite-background.js'
import { xhsNoteUrl, xhsUrlRisk } from '../favorite-xhs.js'
import { douyinPageRisk } from '../favorite-douyin.js'

const AUTO = globalThis.CoReadAutoReadSettings
const ERROR_URL = 'https://www.xiaohongshu.com/website-login/error?redirectPath='
  + encodeURIComponent('https://www.xiaohongshu.com/board/abc')
  + '&error_code=300013&error_msg=' + encodeURIComponent('检测到异常访问，为保障账号安全本次访问已被限制，如有问题可提交反馈，我们会尽快解决')

test('自动检查默认 30 分钟，可配置 15–1440，带 ±20% 随机浮动', () => {
  assert.equal(FAVORITE_POLL_MINUTES, 30)
  assert.equal(FAVORITE_POLL_JITTER, 0.2)
  assert.equal(nextFavoritePollMinutes(30, () => 0), 24)
  assert.equal(nextFavoritePollMinutes(30, () => 0.5), 30)
  assert.equal(nextFavoritePollMinutes(30, () => 1), 36)
  assert.equal(nextFavoritePollMinutes(30, () => -1), 24)
  assert.equal(nextFavoritePollMinutes(30, () => 2), 36)
  assert.equal(nextFavoritePollMinutes(60, () => 0.5), 60)
  assert.equal(nextFavoritePollMinutes(15, () => 0), 15, '随机下限也不低于最小间隔')
  assert.equal(nextFavoritePollMinutes(120, () => 1), 144)
  assert.equal(nextFavoritePollMinutes(5, () => 0.5), 15, '小于下限按 15 算')
  assert.equal(nextFavoritePollMinutes(99999, () => 0.5), 1440, '大于上限按 1440 算')
  for (let i = 0; i < 50; i++) {
    const minutes = nextFavoritePollMinutes()
    assert.ok(minutes >= 24 && minutes <= 36, minutes)
  }
})

test('用户设置：检查间隔与定时时段校验', () => {
  assert.deepEqual(AUTO.normalizeSettings(null), {
    pollMinutes: 30,
    schedule: { enabled: false, start: '', end: '' },
  })
  assert.equal(AUTO.normalizePollMinutes('60'), 60)
  assert.equal(AUTO.normalizePollMinutes(''), 30)
  assert.equal(AUTO.normalizePollMinutes(5), 15)
  assert.equal(AUTO.normalizePollMinutes(99999), 1440)
  assert.deepEqual(AUTO.normalizeSettings({ pollMinutes: 45, schedule: { enabled: true, start: '20:00', end: '07:00' } }), {
    pollMinutes: 45,
    schedule: { enabled: true, start: '20:00', end: '07:00' },
  })
  assert.equal(AUTO.normalizeSettings({ schedule: { enabled: true, start: '10:00', end: '10:00' } }).schedule.enabled, false, '开始=结束无法表达时段，当未开启')
  assert.equal(AUTO.normalizeSettings({ schedule: { enabled: true, start: '', end: '07:00' } }).schedule.enabled, false, '缺开始时间当未开启')
  assert.deepEqual(AUTO.normalizeSettings({ schedule: { enabled: true, start: '9:00', end: '7:30' } }).schedule, {
    enabled: true, start: '09:00', end: '07:30',
  }, '时间统一补零成 HH:MM')
})

test('定时窗口：按用户填的每天时段判断（含跨零点），并算出下一次可代读时间', () => {
  const localAt = (h, m = 0) => new Date(2026, 11, 14, h, m, 0, 0)
  const overnight = { enabled: true, start: '18:00', end: '09:00' }
  assert.equal(AUTO.isWithinAutoReadWindow(overnight, localAt(17, 59)), false)
  assert.equal(AUTO.isWithinAutoReadWindow(overnight, localAt(18, 0)), true)
  assert.equal(AUTO.isWithinAutoReadWindow(overnight, localAt(8, 59)), true)
  assert.equal(AUTO.isWithinAutoReadWindow(overnight, localAt(9, 0)), false)
  assert.equal(AUTO.nextAllowedAt(overnight, localAt(10, 0)).getHours(), 18)
  assert.equal(AUTO.nextAllowedAt(overnight, localAt(10, 0)).getDate(), 14)
  const midday = { enabled: true, start: '12:00', end: '14:00' }
  assert.equal(AUTO.isWithinAutoReadWindow(midday, localAt(13, 0)), true)
  assert.equal(AUTO.isWithinAutoReadWindow(midday, localAt(14, 0)), false)
  assert.equal(AUTO.nextAllowedAt(midday, localAt(15, 0)).getDate(), 15)
  assert.equal(AUTO.nextAllowedAt(midday, localAt(15, 0)).getHours(), 12)
  assert.equal(AUTO.isWithinAutoReadWindow({ ...overnight, enabled: false }, localAt(10, 0)), true, '关闭定时随时可以')
  assert.equal(AUTO.isWithinAutoReadWindow({ enabled: true, start: '10:00', end: '10:00' }, localAt(10, 0)), true, '无效时段不拦自动代读')
  assert.equal(AUTO.isWithinAutoReadWindow({ enabled: true, start: '', end: '' }, localAt(10, 0)), true)
  assert.equal(AUTO.nextAllowedAt({ enabled: false, start: '18:00', end: '09:00' }, localAt(10, 0)).getTime(), localAt(10, 0).getTime())
})

test('下一次闹钟：若时段开始比常规检查更近，就在时段开始时检查', () => {
  const localAt = (h, m = 0) => new Date(2026, 11, 14, h, m, 0, 0)
  const overnight = { enabled: true, start: '18:00', end: '09:00' }
  // 本机 10:00：窗口 18:00 开（480 分钟后）；间隔 24 小时时应该等到窗口开始
  assert.equal(nextAlarmDelayMinutes({ pollMinutes: 1440, schedule: overnight, now: localAt(10, 0), random: () => 0.5 }), 480)
  // 间隔 30 分钟更近：照常每 30 分钟检查
  assert.equal(nextAlarmDelayMinutes({ pollMinutes: 30, schedule: overnight, now: localAt(10, 0), random: () => 0.5 }), 30)
  assert.equal(nextAlarmDelayMinutes({ pollMinutes: 1440, schedule: { ...overnight, enabled: false }, now: localAt(10, 0), random: () => 0.5 }), 1440)
  assert.equal(nextAlarmDelayMinutes({ pollMinutes: 1440, schedule: overnight, now: localAt(20, 0), random: () => 0.5 }), 1320)
  const narrow = { enabled: true, start: '12:00', end: '12:05' }
  assert.equal(nextAlarmDelayMinutes({ pollMinutes: 60, schedule: narrow, now: localAt(11, 40), random: () => 0.5 }), 20)
})

test('小红书安全限制/登录页能读出平台原因，普通页和 404 不误判', () => {
  const risk = xhsUrlRisk(ERROR_URL)
  assert.equal(risk.code, '300013')
  assert.match(risk.message, /安全限制/)
  assert.match(risk.message, /300013/)
  assert.match(risk.message, /检测到异常访问/)
  assert.match(xhsUrlRisk('https://www.xiaohongshu.com/login?redirectPath=x').message, /重新登录/)
  assert.match(xhsUrlRisk('https://passport.xiaohongshu.com/login').message, /重新登录/)
  assert.equal(xhsUrlRisk('https://www.xiaohongshu.com/board/abc?source=web_user_page'), null)
  assert.equal(xhsUrlRisk('https://www.xiaohongshu.com/404/sec_abc?error_code=300031'), null, '404 是链接问题，不是账号风控')
  assert.equal(xhsUrlRisk('https://evil.com/website-login/error?error_code=300013'), null)
})

test('抖音登录/验证页与收藏页被踢回首页能被识别', () => {
  const target = 'https://www.douyin.com/user/self?showSubTab=video&showTab=favorite_collection'
  assert.match(douyinPageRisk('https://www.douyin.com/login', target).message, /登录/)
  assert.match(douyinPageRisk('https://www.douyin.com/verify', target).message, /安全验证/)
  assert.match(douyinPageRisk('https://verify.douyin.com/challenge', target).message, /安全验证/)
  assert.match(douyinPageRisk('https://www.douyin.com/', target).message, /登录已失效/)
  assert.match(douyinPageRisk('https://www.douyin.com/?recommend=1', target).message, /登录已失效/)
  assert.equal(douyinPageRisk(target, target), null)
  assert.equal(douyinPageRisk('https://www.douyin.com/video/123', 'https://www.douyin.com/video/123'), null)
})

test('B 站登录失效与风控类错误会被识别', () => {
  assert.equal(isBilibiliRisk(-101, '账号未登录'), true)
  assert.equal(isBilibiliRisk(-352, '风控校验失败'), true)
  assert.equal(isBilibiliRisk(-412, '请求被拦截'), true)
  assert.equal(isBilibiliRisk(-799, '请求过于频繁'), true)
  assert.equal(isBilibiliRisk('http', 'B 站风控拦截（HTTP 412），请稍后点「重试」'), true)
  assert.equal(isBilibiliRisk('login', '这个浏览器没有登录 B 站'), true)
  assert.equal(isBilibiliRisk('network', '连不上 B 站'), false)
  assert.equal(isBilibiliRisk(0, '成功'), false)
  assert.equal(isBilibiliRisk(undefined, '取视频信息失败（-404：啥都木有）'), false)
})

function makeXhsEnv() {
  const tabs = new Map(), alarms = new Map(), store = {}, created = [], requests = []
  let listener, changeListener, nextTab = 0, albumItems = [], blockAlbum = false, blockNote = false, blockUrl = ERROR_URL, alarmListener
  let beforeNote = async () => {}
  const ok = data => ({ ok: true, json: async () => data })
  globalThis.chrome = {
    storage: {
      local: {
        get: async key => structuredClone({ [key]: store[key] }),
        set: async value => {
          const changes = {}
          for (const [key, next] of Object.entries(value)) {
            changes[key] = { oldValue: structuredClone(store[key]), newValue: structuredClone(next) }
            store[key] = structuredClone(next)
          }
          changeListener?.(changes, 'local')
        },
        remove: async key => { delete store[key] },
      },
      onChanged: { addListener: fn => { changeListener = fn } },
    },
    tabs: {
      create: async ({ url, active }) => {
        assert.equal(active, false)
        const id = ++nextTab
        created.push(url)
        tabs.set(id, { id, url, status: 'complete' })
        return { id }
      },
      get: async id => {
        const tab = tabs.get(id)
        if (!tab) throw Error('No tab with id: ' + id)
        if (blockAlbum && /\/board\//.test(tab.url)) return { ...tab, url: blockUrl }
        if (blockNote && /\/discovery\/item\/|\/explore\//.test(tab.url)) return { ...tab, url: ERROR_URL }
        return tab
      },
      remove: async id => { tabs.delete(id) },
      query: async () => [...tabs.values()],
      sendMessage: async (id, msg) => {
        if (msg.action === 'coreadXhsFavoritePage') return { ok: true, title: '待读专辑', items: albumItems }
        assert.equal(msg.action, 'coreadXhsNote')
        await beforeNote()
        const noteId = (tabs.get(id)?.url || '').match(/[a-f0-9]{24}/)?.[0]
        return { ok: true, kind: 'note', noteId, text: '图文正文', cover: 'https://example.test/x.jpg' }
      },
    },
    runtime: { getURL: () => 'chrome-extension://test/', onMessage: { addListener: fn => { listener = fn } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
    alarms: {
      create: async (name, value) => { alarms.set(name, value) },
      get: async name => alarms.get(name),
      clear: async name => { alarms.delete(name) },
      onAlarm: { addListener: fn => { alarmListener = fn } },
    },
  }
  globalThis.fetch = async (url, init) => {
    if (url.endsWith('/video-conversations')) return ok({ videos: [] })
    if (url.endsWith('/ping')) return ok({ noteReadingVersion: 1, videoRecommendationVersion: 1 })
    if (url.endsWith('/video-meta')) return ok({ entries: {} })
    if (url.endsWith('/chat')) { requests.push(JSON.parse(init.body)); return ok({}) }
    throw Error('未预期请求：' + url)
  }
  return {
    store, alarms, created, requests,
    album(items) { albumItems = items },
    blockAlbum(value, url = ERROR_URL) { blockAlbum = value; blockUrl = url },
    blockNote(value) { blockNote = value },
    beforeNote(fn) { beforeNote = fn },
    install() { installFavoriteBackground('xiaohongshu') },
    setSettings(value) { return chrome.storage.local.set({ [AUTO.KEY]: value }) },
    command(operation, input, includeExisting = false) {
      return new Promise(resolve => listener({ action: 'coreadFavoriteBinding', site: 'xiaohongshu', operation, input, includeExisting },
        { url: 'chrome-extension://test/sidebar.html' }, resolve))
    },
    fireAlarm() { alarmListener({ name: 'coreadXhsFavoritePoll' }) },
  }
}

test('小红书被安全限制：自动检查停掉、跨后台重启保持，手动检查成功后恢复', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const env = makeXhsEnv()
  try {
    env.install()
    assert.equal((await env.command('bind', 'https://www.xiaohongshu.com/board/abc')).ok, true)
    const alarm = env.alarms.get('coreadXhsFavoritePoll')
    assert.ok(alarm, '绑定后约好下一次检查')
    assert.equal(alarm.periodInMinutes, undefined, '不再用固定周期闹钟')
    assert.ok(alarm.delayInMinutes >= 24 && alarm.delayInMinutes <= 36, '30 分钟上下随机浮动')
    const checkedAt = env.store.coreadXhsFavoriteBinding.checkedAt
    const firedAt = Date.now()
    env.blockAlbum(true)
    env.fireAlarm()
    for (let i = 0; i < 300; i++) {
      const state = env.store.coreadXhsFavoriteBinding
      if (state?.paused && env.alarms.size === 0) break
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const state = env.store.coreadXhsFavoriteBinding
    assert.ok(state.paused, '应已暂停自动检查')
    assert.match(state.error, /安全限制/)
    assert.match(state.error, /300013/)
    assert.match(state.error, /检测到异常访问/)
    assert.match(state.paused.reason, /安全限制/)
    assert.equal(state.checkedAt, checkedAt, '失败不能把成功时间往前推')
    assert.ok(state.lastAttemptAt >= firedAt, '记录真实尝试时间')
    assert.equal(env.alarms.size, 0, '被拦后不再排下一次')
    // 模拟后台重新被唤醒（扩展重载）：暂停状态要保留，不能自己恢复检查。
    env.install()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(env.alarms.size, 0, '暂停状态跨后台重启保留')
    env.blockAlbum(false)
    const result = await env.command('check')
    assert.equal(result.ok, true, result.error)
    assert.equal(env.store.coreadXhsFavoriteBinding.paused, undefined)
    assert.equal(env.store.coreadXhsFavoriteBinding.error, '')
    assert.ok(env.alarms.get('coreadXhsFavoritePoll'), '手动检查成功后重新排自动检查')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('小红书笔记页被安全限制：立刻中止，不再兜底开专辑页，手动重试成功后恢复', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const env = makeXhsEnv()
  const id = 'a'.repeat(24), token = 'tk-' + id.slice(0, 8)
  try {
    env.album([{ id, title: '待读笔记', url: xhsNoteUrl(id, token), token }])
    env.install()
    env.blockNote(true)
    assert.equal((await env.command('bind', 'https://www.xiaohongshu.com/board/abc', true)).ok, true)
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id].status, 'waiting', '被平台拦下后保留待读，不提交')
    const boardTabs = env.created.filter(url => /\/board\//.test(url)).length
    const result = await env.command('check')
    assert.equal(result.ok, true, result.error)
    const state = env.store.coreadXhsFavoriteBinding
    assert.ok(state.paused, '笔记页被拦后暂停自动检查')
    assert.match(state.paused.reason, /安全限制/)
    assert.match(state.jobs[id].error, /安全限制/)
    assert.equal(state.jobs[id].status, 'waiting')
    assert.equal(env.requests.length, 0, '被拦的笔记不能提交代读')
    assert.equal(env.created.filter(url => /\/board\//.test(url)).length, boardTabs + 1, '只打开一次专辑页，不触发点卡片兜底')
    assert.equal(env.created.filter(url => /\/discovery\/item\//.test(url)).length, 2, '勾选补读与手动重试各试一次签名地址，都不点卡片兜底')
    assert.equal(env.alarms.size, 0)
    env.blockNote(false)
    await env.command('check')
    assert.equal(env.store.coreadXhsFavoriteBinding.paused, undefined)
    assert.equal(env.requests.length, 1)
    assert.equal(env.requests[0].bookId, 'video_xhs_' + id)
    assert.ok(env.alarms.get('coreadXhsFavoritePoll'))
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('普通打开失败（不是安全限制/登录页）不会暂停自动检查', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const env = makeXhsEnv()
  try {
    env.install()
    assert.equal((await env.command('bind', 'https://www.xiaohongshu.com/board/abc')).ok, true)
    // 裸链接/签名失效会被跳到 /404（300031）：这是链接问题，不该当作账号风控停掉自动检查。
    env.blockAlbum(true, 'https://www.xiaohongshu.com/404/sec_abc?error_code=300031')
    const result = await env.command('check')
    assert.equal(result.ok, true, result.error)
    const state = env.store.coreadXhsFavoriteBinding
    assert.equal(state.paused, undefined)
    assert.match(state.error, /未能打开目标页面/)
    assert.ok(env.alarms.get('coreadXhsFavoritePoll'), '普通失败后仍按 24–36 分钟再试')
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('检查间隔取用户设置，改设置后后台立即按新间隔重排下一次检查', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const env = makeXhsEnv()
  try {
    await env.setSettings({ pollMinutes: 60, schedule: { enabled: false, start: '', end: '' } })
    env.install()
    assert.equal((await env.command('bind', 'https://www.xiaohongshu.com/board/abc')).ok, true)
    let alarm = env.alarms.get('coreadXhsFavoritePoll')
    assert.ok(alarm.delayInMinutes >= 48 && alarm.delayInMinutes <= 72, `60 分钟 ±20% 应在 48–72，实际 ${alarm.delayInMinutes}`)
    await env.setSettings({ pollMinutes: 120, schedule: { enabled: false, start: '', end: '' } })
    for (let i = 0; i < 200; i++) {
      alarm = env.alarms.get('coreadXhsFavoritePoll')
      if (alarm.delayInMinutes >= 96 && alarm.delayInMinutes <= 144) break
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    assert.ok(alarm.delayInMinutes >= 96 && alarm.delayInMinutes <= 144, `改成 120 分钟应重排为 96–144，实际 ${alarm.delayInMinutes}`)
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})

test('定时任务：时段外自动检查只记录不代读，时段内自动代读；手动「立即检查」不受限', async () => {
  const oldChrome = globalThis.chrome, oldFetch = globalThis.fetch
  const env = makeXhsEnv()
  const id1 = 'b'.repeat(24), id2 = 'c'.repeat(24), id3 = 'd'.repeat(24)
  const now = new Date()
  const toClock = minutes => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  const nowMin = now.getHours() * 60 + now.getMinutes()
  const awayStart = (nowMin + 180) % 1440 // 3 小时后，肯定不包含此刻
  const awayEnd = (awayStart + 60) % 1440
  const hereStart = (nowMin + 1440 - 10) % 1440 // 此刻落在窗口内
  const hereEnd = (nowMin + 10) % 1440
  try {
    env.album([
      { id: id1, title: '夜读一', url: xhsNoteUrl(id1, 'tk-1'), token: 'tk-1' },
      { id: id2, title: '夜读二', url: xhsNoteUrl(id2, 'tk-2'), token: 'tk-2' },
    ])
    await env.setSettings({ pollMinutes: 30, schedule: { enabled: true, start: toClock(awayStart), end: toClock(awayEnd) } })
    env.install()
    assert.equal((await env.command('bind', 'https://www.xiaohongshu.com/board/abc', true)).ok, true)
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id1].status, 'waiting')
    // 自动检查（闹钟）落在时段外：只更新列表，不打开笔记页、不提交代读
    const firedAt = Date.now()
    env.fireAlarm()
    for (let i = 0; i < 300; i++) {
      if ((env.store.coreadXhsFavoriteBinding.checkedAt || 0) >= firedAt) break
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(env.requests.length, 0, '时段外不能自动代读')
    assert.equal(env.created.filter(url => /\/discovery\/item\//.test(url)).length, 0, '时段外不打开笔记页')
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id1].status, 'waiting')
    // 手动「立即检查」是用户主动操作，不受时段限制
    await env.command('check')
    assert.equal(env.requests.length, 2, '手动检查会立刻把已检出的两项都交去并行代读')
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id1].status, 'submitted')
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id2].status, 'submitted')
    // 下一轮新检出的任务在读取内容期间跨出时段：提交前最后一道确认仍要拦住。
    env.album([
      { id: id1, title: '夜读一', url: xhsNoteUrl(id1, 'tk-1'), token: 'tk-1' },
      { id: id2, title: '夜读二', url: xhsNoteUrl(id2, 'tk-2'), token: 'tk-2' },
      { id: id3, title: '夜读三', url: xhsNoteUrl(id3, 'tk-3'), token: 'tk-3' },
    ])
    await env.setSettings({ pollMinutes: 30, schedule: { enabled: true, start: toClock(hereStart), end: toClock(hereEnd) } })
    await new Promise(resolve => setTimeout(resolve, 0))
    env.beforeNote(() => env.setSettings({ pollMinutes: 30, schedule: { enabled: true, start: toClock(awayStart), end: toClock(awayEnd) } }))
    env.fireAlarm()
    const waitForPoll = async () => {
      for (let i = 0; i < 100; i++) {
        if (!(await env.command('status')).busy) return
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      assert.fail('检查应结束')
    }
    await waitForPoll()
    assert.equal(env.requests.length, 2, '取内容时改到时段外，后台不能提交')
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id3].status, 'waiting')

    env.beforeNote(async () => {})
    await env.setSettings({ pollMinutes: 30, schedule: { enabled: true, start: toClock(hereStart), end: toClock(hereEnd) } })
    env.fireAlarm()
    await waitForPoll()
    assert.equal(env.requests.length, 3, '时段内自动代读')
    assert.equal(env.store.coreadXhsFavoriteBinding.jobs[id3].status, 'submitted')
    assert.equal(env.requests[2].bookId, 'video_xhs_' + id3)
  } finally { globalThis.chrome = oldChrome; globalThis.fetch = oldFetch }
})
