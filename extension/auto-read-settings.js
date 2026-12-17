/**
 * 自动代读的用户设置：检查间隔 + 定时自动代读时段。
 *
 * 同时被扩展的 service worker（ES import）和侧栏（<script>）加载，所以写成挂在
 * globalThis 上的经典脚本：两边用同一份默认值、校验和时段判断，不各留一份规则。
 *
 * 定时时段完全由用户填写，不内置任何 API/服务商的计费时段（不同服务的低价时段不一样）。
 * 时段默认关闭、起止时间默认为空；只有用户自己填好起止时间并开启后才生效。
 */
(function (root) {
  'use strict'

  const KEY = 'coreadAutoReadSettings'
  const DEFAULT_POLL_MINUTES = 30
  const MIN_POLL_MINUTES = 15
  const MAX_POLL_MINUTES = 1440
  const DEFAULT_SCHEDULE = Object.freeze({ enabled: false, start: '', end: '' })
  const DEFAULT_SETTINGS = Object.freeze({ pollMinutes: DEFAULT_POLL_MINUTES, schedule: DEFAULT_SCHEDULE })

  function parseClock(value) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null
  }

  function formatClock(value) {
    const minutes = parseClock(value)
    if (minutes == null) return ''
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  }

  function normalizePollMinutes(value) {
    if (value === '' || value == null) return DEFAULT_POLL_MINUTES
    const n = Math.round(Number(value))
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_MINUTES
    return Math.min(MAX_POLL_MINUTES, Math.max(MIN_POLL_MINUTES, n))
  }

  function normalizeSchedule(value) {
    const raw = value && typeof value === 'object' ? value : {}
    const start = formatClock(raw.start)
    const end = formatClock(raw.end)
    // 没有起止时间、或起止相同，都表达不了时段；这时一律当未开启（安全，不会拦掉自动代读）。
    const validRange = !!start && !!end && start !== end
    return { enabled: raw.enabled === true && validRange, start, end }
  }

  function normalizeSettings(value) {
    const raw = value && typeof value === 'object' ? value : {}
    return { pollMinutes: normalizePollMinutes(raw.pollMinutes), schedule: normalizeSchedule(raw.schedule) }
  }

  function inDailyWindow(start, end, minutes) {
    const from = parseClock(start)
    const to = parseClock(end)
    if (from == null || to == null || from === to) return false
    // 跨零点：22:00–06:00 表示 [22:00, 24:00) ∪ [00:00, 06:00)。
    return from < to ? (minutes >= from && minutes < to) : (minutes >= from || minutes < to)
  }

  /** 自动代读的时段判断：关闭定时（或还没填好时段）→ 任何时候都可以；开启 → 看每天时段。 */
  function isWithinAutoReadWindow(schedule, now = new Date()) {
    const s = normalizeSchedule(schedule)
    if (!s.enabled) return true
    return inDailyWindow(s.start, s.end, now.getHours() * 60 + now.getMinutes())
  }

  /** 下一次允许自动代读的时间（现在就可以则返回当前时间）。给界面显示“等到几点”。 */
  function nextAllowedAt(schedule, now = new Date()) {
    const s = normalizeSchedule(schedule)
    if (!s.enabled || isWithinAutoReadWindow(s, now)) return new Date(now.getTime())
    const nowMinutes = now.getHours() * 60 + now.getMinutes()
    const start = parseClock(s.start)
    const end = parseClock(s.end)
    if (start == null || end == null || start === end) return new Date(now.getTime())
    const at = new Date(now.getTime())
    at.setSeconds(0, 0)
    if (start < end) {
      // 当天窗口：[start, end)。现在不在窗口里，只可能早于 start 或晚于等于 end。
      if (nowMinutes < start) at.setHours(Math.floor(start / 60), start % 60, 0, 0)
      else {
        at.setDate(at.getDate() + 1)
        at.setHours(Math.floor(start / 60), start % 60, 0, 0)
      }
    } else {
      // 跨零点窗口：[start, 24:00) ∪ [00:00, end)。现在不在窗口里 → 只可能在 [end, start)。
      at.setHours(Math.floor(start / 60), start % 60, 0, 0)
    }
    return at
  }

  root.CoReadAutoReadSettings = {
    KEY,
    DEFAULT_POLL_MINUTES,
    MIN_POLL_MINUTES,
    MAX_POLL_MINUTES,
    DEFAULT_SCHEDULE,
    DEFAULT_SETTINGS,
    parseClock,
    formatClock,
    normalizePollMinutes,
    normalizeSchedule,
    normalizeSettings,
    inDailyWindow,
    isWithinAutoReadWindow,
    nextAllowedAt,
  }
})(typeof globalThis !== 'undefined' ? globalThis : self)
