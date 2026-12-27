// 一人指一份已授权的安装。只在内存里配对同一安装、同一功能、同一次发起的记录。
// 返回值只含汇总数字，安装编号和请求编号都不送到浏览器。
const day = 86400000
const week = 7 * day
const beijingDay = ms => Math.floor((ms + 8 * 3600000) / day)
const dayLabel = n => new Date(n * day).toISOString().slice(0, 10)
const rate = (n, base) => base ? Math.round(n / base * 1000) / 10 : null
const features = [
  ['question', 'book_qa', '书籍问答', '在书里提问'],
  ['selection', 'paragraph_guided_reading', '选段代读', '发起选段代读'],
  ['onward', 'onward_guided_reading', '从这里替我读', '选择从这里往后读'],
  ['chapter', 'chapter_guided_reading', '代读整章', '发起整章代读'],
  ['favorite', 'auto_guided_reading', '自动代读', '有待代读的收藏'],
]
const newcomerSteps = [
  ['newcomer_start', '安装当天首次计入统计'],
  ['newcomer_action', '第一次尝试共读'],
  ['newcomer_accepted', '本机已保存请求或已绑定收藏夹'],
  ['newcomer_generated', '共读写好回答或解读'],
  ['newcomer_value', '结果出现在屏幕上'],
]
const returnDays = { next_day_active: 1, week_return: 7, day_seven_active: 7 }

// 管理电脑的分析命令与看板共用步骤、配对和回访口径。
export { day, week, beijingDay, dayLabel, rate, features, newcomerSteps, returnDays, newcomers, product }

function stepsWithCounts(steps, counts) {
  return steps.map(([name, label], i) => ({
    name, label, users: counts[i],
    overallConversion: rate(counts[i], counts[0]),
    conversionFromPrevious: i ? rate(counts[i], counts[i - 1]) : null,
    dropOff: i ? counts[i - 1] - counts[i] : null,
  }))
}

function newcomers(histories, now) {
  const counts = newcomerSteps.map(() => 0)
  const mature = newcomerSteps.map(() => 0)
  const retention = Object.keys(returnDays).map(name => ({ name, users: 0, eligible: 0 }))
  for (const history of histories.values()) {
    const start = history.get('newcomer_start')
    if (start == null) continue
    let previous = start
    for (const [i, [name]] of newcomerSteps.entries()) {
      const at = history.get(name)
      if (at == null || at < previous || at > start + week) break
      counts[i]++
      if (now >= start + week) mature[i]++
      previous = at
      if (name !== 'newcomer_value') continue
      // 回访按北京时间自然日计算。等对应日期过完，才知道这一天有没有回来。
      for (const item of retention) {
        const last = returnDays[item.name]
        if (beijingDay(now) - beijingDay(at) <= last) continue
        item.eligible++
        const elapsed = beijingDay(history.get(item.name)) - beijingDay(at)
        if (elapsed === last || (item.name === 'week_return' && elapsed >= 1 && elapsed <= 7)) item.users++
      }
    }
  }
  return {
    newcomerFunnel: stepsWithCounts(newcomerSteps, counts),
    matureNewcomerFunnel: stepsWithCounts(newcomerSteps, mature),
    retention,
  }
}

function increment(map, name, user) {
  if (!map.has(name)) map.set(name, { name, count: 0, people: new Set() })
  const item = map.get(name)
  item.count++
  item.people.add(user)
}
const breakdown = map => [...map.values()].map(({ name, count, people }) =>
  ({ name, count, users: people.size })).sort((a, b) => b.count - a.count)
const population = records => new Set(records.map(r => r.user)).size

export function recordStep(request, name, at) {
  request.times.set(name, Math.min(at, request.times.get(name) ?? Infinity))
  if (['failed', 'stopped', 'retry', 'prepare_failed', 'submit_failed'].includes(name) &&
    at >= (request.last?.at ?? -Infinity)) request.last = { name, at }
}

export function resultTimes(times, start) {
  const generated = times.get('generated')
  if (!(generated >= start)) return {}
  const shown = times.get('result_visible')
  return { generated, shown: shown >= generated && shown <= generated + week ? shown : undefined }
}

// 以时间而非网络到达顺序为准。同一毫秒内写入的不同步骤也能匹配。
function product([mode, key, title, firstLabel], bucket, now) {
  const auto = mode === 'favorite'
  const start = auto ? 'discovered' : 'submitted'
  const starts = [], generated = [], shown = [], asked = []
  const manual = [], bound = []
  const progress = { saved: 0, failed: 0, stopped: 0, pending: 0, notShown: 0, notShownAfterWeek: 0 }
  for (const request of bucket.requests.values()) {
    const { times } = request
    if (auto && times.has('bind_submit')) {
      manual.push(request)
      if (times.get('bind_ok') >= times.get('bind_submit')) bound.push(request)
    }
    const at = times.get(start)
    if (at == null) continue
    if (!auto) manual.push(request)
    starts.push(request)
    if (times.get('accepted') >= at) progress.saved++
    const { generated: done, shown: visible } = resultTimes(times, at)
    if (done == null) {
      // 只看最近一次尝试。重试成功后不再把先前报错的那次算为失败。
      const outcome = request.last
      if (outcome && outcome.at >= at && outcome.name === 'stopped') progress.stopped++
      else if (outcome && outcome.at >= at && outcome.name !== 'retry') progress.failed++
      else progress.pending++
      continue
    }
    generated.push(request)
    if (visible == null) {
      progress.notShown++
      if (now >= done + week) progress.notShownAfterWeek++
      continue
    }
    shown.push(request)
    if (times.get('followup') >= visible) asked.push(request)
  }
  const repeat = manual.filter(r => r.use === 'repeat')
  const noun = mode === 'question' ? '回答' : '解读'
  return {
    key, mode, title,
    steps: stepsWithCounts([[start, firstLabel], ['generated', '共读写好' + noun],
      ['result_visible', noun + '出现在屏幕上']], [starts, generated, shown].map(population)),
    entryUsers: bucket.entries.size, followupUsers: population(asked),
    usage: { users: population(manual), count: manual.length, repeatUsers: population(repeat),
      first: manual.filter(r => r.use === 'first').length, repeat: repeat.length },
    ...(auto && { binding: { opens: bucket.opens.size, submitted: population(manual), bound: population(bound) } }),
    progress: { ...progress, started: starts.length, generated: generated.length, shown: shown.length },
  }
}

export function summarize(rows, now = Date.now()) {
  const histories = new Map(), events = new Map(), surfaces = new Map(), versions = new Map()
  const buckets = new Map(features.map(([mode]) => [mode, { requests: new Map(), entries: new Set(), opens: new Set() }]))
  const today = beijingDay(now)
  const days = new Map(Array.from({ length: 14 }, (_, i) => [today - 13 + i, {
    activeUsers: new Set(), newcomers: new Set(), shownUsers: new Set(), valueUsers: new Set(), events: 0,
  }]))
  const weekUsers = new Set(), actors = new Set(), shownUsers = new Set(), repeatUsers = new Set()
  for (const row of rows) {
    const { user_unique_id: user, event, params: p = {} } = row
    if (!user || typeof event !== 'string' || !/^coread_[a-z0-9_]+$/.test(event)) continue
    const name = event.slice(7)
    const raw = Number(row.local_time_ms)
    const at = raw > 0 && raw <= 8640000000000000 ? raw : Number(row.received_at)
    if (!Number.isFinite(at)) continue
    increment(events, event, user)
    if (!histories.has(user)) histories.set(user, new Map())
    const history = histories.get(user)
    if (name.startsWith('newcomer_') || Object.hasOwn(returnDays, name)) {
      history.set(name, Math.min(at, history.get(name) ?? Infinity))
    }
    const daily = days.get(beijingDay(at))
    if (daily) {
      daily.events++
      if (name === 'newcomer_start') daily.newcomers.add(user)
      if (name === 'newcomer_value') daily.valueUsers.add(user)
    }
    const mode = p?.mode
    const bucket = buckets.get(mode)
    if (!bucket) continue
    const entry = mode === 'question' ? 'book_ready' : mode === 'favorite' ? 'settings_visible' : 'mode_visible'
    if (name === entry) bucket.entries.add(user)
    if (name === 'settings_open') bucket.opens.add(user)
    if (name === 'result_visible') {
      shownUsers.add(user)
      daily?.shownUsers.add(user)
    }
    // 没有请求编号的旧记录可单独计数，但不能据此把两次独立操作拼成一次成功。
    const id = typeof p.flow_id === 'string' && p.flow_id ? JSON.stringify([user, p.flow_id]) : Symbol()
    const manual = name === (mode === 'favorite' ? 'bind_submit' : 'submitted')
    if (!manual && !['discovered', 'accepted', 'generated', 'result_visible', 'followup',
      'failed', 'stopped', 'retry', 'prepare_failed', 'submit_failed', 'bind_ok'].includes(name)) continue
    if (!bucket.requests.has(id)) bucket.requests.set(id, { user, times: new Map() })
    const request = bucket.requests.get(id)
    if (manual && !request.times.has(name)) {
      request.use = p.feature_use
      actors.add(user)
      if (p.feature_use === 'repeat') repeatUsers.add(user)
      daily?.activeUsers.add(user)
      if (daily && today - beijingDay(at) < 7) weekUsers.add(user)
      increment(surfaces, typeof p.surface === 'string' ? p.surface : 'unknown', user)
      increment(versions, /^\d{1,6}(\.\d{1,6}){1,3}$/.test(p.app_version) ? p.app_version : 'unknown', user)
    }
    recordStep(request, name, at)
  }

  const productFunnels = features.map(def => product(def, buckets.get(def[0]), now))
  const featureUse = { first: 0, repeat: 0, count: 0, users: actors.size, repeatUsers: repeatUsers.size }
  const quality = { submitted: 0, generated: 0, failed: 0, resultVisible: 0 }
  for (const { mode, progress, usage } of productFunnels) {
    featureUse.first += usage.first
    featureUse.repeat += usage.repeat
    featureUse.count += usage.count
    if (mode === 'favorite') continue
    quality.submitted += progress.started
    quality.generated += progress.generated
    quality.failed += progress.failed
    quality.resultVisible += progress.shown
  }
  quality.generationRate = rate(quality.generated, quality.submitted)
  quality.failureRate = rate(quality.failed, quality.submitted)
  const trend = [...days].map(([n, d]) => ({
    date: dayLabel(n), events: d.events, activeUsers: d.activeUsers.size, newcomers: d.newcomers.size,
    shownUsers: d.shownUsers.size, valueUsers: d.valueUsers.size,
  }))
  const eventBreakdown = breakdown(events).map(({ name, ...item }) => ({ event: name, ...item }))
  return {
    users: histories.size, shownUsers: shownUsers.size, totalEvents: rows.length, featureUse,
    events: Object.fromEntries(eventBreakdown.map(item => [item.event, item.count])), eventBreakdown,
    productFunnels, ...newcomers(histories, now), trend, weekUsers: weekUsers.size, quality,
    modes: productFunnels.map(({ mode, usage }) => ({ name: mode, ...usage })).sort((a, b) => b.count - a.count),
    surfaces: breakdown(surfaces), versions: breakdown(versions),
  }
}
