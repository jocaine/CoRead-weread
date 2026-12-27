import {
  beijingDay, day, dayLabel, features, newcomers, newcomerSteps, product, rate,
  recordStep, resultTimes, returnDays, week,
} from '../summary.mjs'
import { plan, schema, validVersion } from './options.mjs'

const newcomerNames = new Set([...newcomerSteps.map(([name]) => name), ...Object.keys(returnDays)])
const taskNames = new Set(['submitted', 'discovered', 'accepted', 'first_text', 'generated',
  'result_visible', 'followup', 'failed', 'stopped', 'retry', 'prepare_failed', 'submit_failed',
  'waiting_window', 'waiting_queue', 'eligible'])
const bindNames = new Set(['bind_submit', 'bind_ok', 'bind_failed'])
const knownEvents = new Set([...newcomerNames, ...taskNames, ...bindNames, 'entry_visible', 'connected',
  'model_missing', 'model_ready', 'book_ready', 'input_started', 'mode_visible', 'mode_selected',
  'dialog_cancel', 'settings_visible', 'settings_open', 'no_new', 'back_to_source', 'first_value'])
const matches = (range, event) => event.date >= range.start && event.date <= range.end &&
  (range.version === 'all' || range.version === event.version)
const fraction = (count, eligible) => ({ count, eligible, percent: rate(count, eligible) })
const change = (a, b) => a == null || b == null ? null : Math.round((a - b) * 10) / 10

function coverage() {
  return { events: 0, firstDate: null, lastDate: null }
}
function observe(item, date) {
  item.events++
  if (item.firstDate == null || date < item.firstDate) item.firstDate = date
  if (item.lastDate == null || date > item.lastDate) item.lastDate = date
}
function dates(item) {
  return { ...item, firstDate: item.firstDate == null ? null : dayLabel(item.firstDate),
    lastDate: item.lastDate == null ? null : dayLabel(item.lastDate) }
}
function totals() {
  return { active: new Set(), manualActions: 0, newUsers: 0, requests: 0, generated: 0, shown: 0,
    eligible24h: 0, shown24h: 0 }
}
function countTask(t, request, now) {
  const { generated, shown } = resultTimes(request.times, request.at)
  t.requests++
  if (generated != null) t.generated++
  if (shown != null) t.shown++
  if (request.at + day <= now) {
    t.eligible24h++
    if (shown != null && shown <= request.at + day) t.shown24h++
  }
}
function presentTotals(t, includeNewcomers) {
  return {
    ...(includeNewcomers && { newUsers: t.newUsers }),
    activeUsers: t.active.size, manualActions: t.manualActions,
    requests: t.requests, generated: t.generated, shown: t.shown,
    shownWithin24h: fraction(t.shown24h, t.eligible24h),
  }
}
function timings(samples) {
  samples.sort((a, b) => a - b)
  const p = n => samples.length ? samples[Math.ceil(samples.length * n) - 1] : null
  const mid = Math.floor(samples.length / 2)
  const medianMs = !samples.length ? null : samples.length % 2 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2
  return { samples: samples.length, medianMs, p90Ms: p(.9) }
}

// 版本与日期都按发起时归属。发起后再换版本、跨午夜、乱序到达，仍跟随原来的请求。
function summarizeFeature(def, bucket, now) {
  const f = product(def, bucket, now)
  const firstText = [], generated = []
  const all = totals(), first = totals(), repeat = totals(), newWeek = totals()
  const waits = { window: 0, queue: 0 }
  const causes = { submission: 0, preparation: 0, processing: 0 }
  let bound = 0, bindingFailed = 0
  let oldEnough = 0, shown = 0, missingFlow = 0, retried = 0
  for (const req of bucket.requests.values()) {
    if (req.noFlow) missingFlow++
    if (req.binding) {
      if (req.times.get('bind_ok') >= req.at) bound++
      else if (req.times.get('bind_failed') >= req.at) bindingFailed++
      continue
    }
    countTask(all, req, now)
    if (req.use === 'first') countTask(first, req, now)
    if (req.use === 'repeat') countTask(repeat, req, now)
    if (req.newWeek) countTask(newWeek, req, now)
    const { times, at } = req
    const result = resultTimes(times, at)
    if (times.get('retry') >= at) retried++
    const text = times.get('first_text')
    if (text >= at && (result.generated == null || text <= result.generated)) firstText.push(text - at)
    if (result.generated != null) {
      generated.push(result.generated - at)
      if (result.generated + week <= now) {
        oldEnough++
        if (result.shown != null) shown++
      }
    } else if (req.last?.at >= at && req.last.name !== 'retry') {
      if (req.last.name === 'submit_failed') causes.submission++
      if (req.last.name === 'prepare_failed') causes.preparation++
      if (req.last.name === 'failed') causes.processing++
    } else if (times.get('accepted') == null) {
      if (times.get('eligible') == null && times.get('waiting_window') >= at) waits.window++
      else if (times.get('waiting_queue') >= at) waits.queue++
    }
  }
  const segment = t => ({ requests: t.requests, shown: t.shown, shownWithin24h: fraction(t.shown24h, t.eligible24h) })
  return {
    mode: f.mode, title: f.title, steps: f.steps, entryUsers: f.entryUsers, followupUsers: f.followupUsers,
    manualUse: f.usage, progress: { ...f.progress, missingFlow, retried, failuresByStage: causes },
    shownWithin24h: fraction(all.shown24h, all.eligible24h),
    shownWithin7dOfGeneration: fraction(shown, oldEnough),
    elapsedFromStart: { firstText: timings(firstText), generated: timings(generated) },
    newcomerWeek: segment(newWeek),
    ...(f.binding ? { binding: { users: f.binding, attempts: f.usage.count, succeeded: bound,
      failed: bindingFailed, pending: f.usage.count - bound - bindingFailed }, waiting: waits }
      : { firstUse: segment(first), repeatUse: segment(repeat) }),
  }
}

function period(range, query, defs, now) {
  const { mode, by, today } = query
  const withNewcomers = mode === 'all' || mode === 'newcomer'
  const groups = new Map(), history = new Map(), total = totals()
  const buckets = new Map(defs.map(([key]) => [key, { requests: new Map(), entries: new Set(), opens: new Set() }]))
  const sampled = coverage()
  function group(key) {
    if (!groups.has(key)) groups.set(key, { ...totals(), history: new Map() })
    return groups.get(key)
  }
  if (by === 'day') for (let i = range.start; i <= range.end; i++) group(dayLabel(i))
  function count(anchor, add) {
    add(total)
    if (by) add(group(by === 'day' ? dayLabel(anchor.date) : anchor.version))
  }
  return {
    observeEvent(e, user, name, key) {
      if (!matches(range, e)) return
      if (mode === 'newcomer' ? !newcomerNames.has(name) : mode !== 'all' && key !== mode) return
      observe(sampled, e.date)
      const bucket = buckets.get(key)
      if (!bucket) return
      const entry = key === 'favorite' ? 'settings_visible' : key === 'question' ? 'book_ready' : 'mode_visible'
      if (name === entry) bucket.entries.add(user)
      if (key === 'favorite' && name === 'settings_open') bucket.opens.add(user)
    },
    addPerson(user, person) {
      if (!withNewcomers || !matches(range, person)) return
      history.set(user, person.times)
      count(person, t => {
        t.newUsers++
        t.history?.set(user, person.times)
      })
    },
    addRequest(req) {
      if (!matches(range, req)) return
      buckets.get(req.mode).requests.set(req, req)
      count(req, t => {
        if (req.binding || req.mode !== 'favorite') {
          t.manualActions++
          t.active.add(req.user)
        }
        if (!req.binding) countTask(t, req, now)
      })
    },
    result() {
      const base = {
        from: dayLabel(range.start), to: dayLabel(range.end), includesToday: range.end === today,
        version: range.version, observations: dates(sampled),
        status: !sampled.events ? 'no_matching_events' :
          total.requests || total.manualActions || history.size ? 'ok' : 'no_starts',
      }
      if (mode !== 'newcomer') {
        base.totals = presentTotals(total, withNewcomers)
        base.features = defs.map(def => summarizeFeature(def, buckets.get(def[0]), now))
      }
      if (withNewcomers) {
        const { newcomerFunnel, matureNewcomerFunnel, retention } = newcomers(history, now)
        base.newcomers = {
          started: history.size, waitingFor7d: history.size - matureNewcomerFunnel[0].users,
          observed: newcomerFunnel, full7d: matureNewcomerFunnel,
          retention: retention.map(r => ({ ...r, percent: rate(r.users, r.eligible) })),
        }
      }
      if (by) {
        const rows = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
        base.groups = rows.slice(-366).map(([key, t]) => {
          const row = { [by]: key, ...(mode === 'newcomer' ? { started: t.newUsers } : presentTotals(t, withNewcomers)) }
          if (withNewcomers) {
            const { matureNewcomerFunnel: funnel, retention } = newcomers(t.history, now)
            row.newcomerShown7d = fraction(funnel.at(-1).users, funnel[0].users)
            if (mode === 'newcomer') row.retention = Object.fromEntries(retention.map(r =>
              [r.name, fraction(r.users, r.eligible)]))
          }
          return row
        })
        if (rows.length > 366) base.omittedGroups = rows.length - 366
      }
      return base
    },
  }
}

function differences(a, b) {
  if (!a.observations.events || !b.observations.events) return null
  const delta = {}
  if (a.totals) {
    delta.activeUsers = a.totals.activeUsers - b.totals.activeUsers
    delta.manualActions = a.totals.manualActions - b.totals.manualActions
    delta.features = a.features.map((f, i) => {
      const ref = b.features[i]
      return { mode: f.mode, requests: f.progress.started - ref.progress.started,
        failed: f.progress.failed - ref.progress.failed, pending: f.progress.pending - ref.progress.pending,
        shownWithin24hPoints: change(f.shownWithin24h.percent, ref.shownWithin24h.percent),
        medianGenerationMs: change(f.elapsedFromStart.generated.medianMs, ref.elapsedFromStart.generated.medianMs) }
    })
  }
  if (a.newcomers) {
    delta.newUsers = a.newcomers.started - b.newcomers.started
    delta.newcomerShown7dPoints = change(a.newcomers.full7d.at(-1).overallConversion, b.newcomers.full7d.at(-1).overallConversion)
    delta.retentionPoints = Object.fromEntries(a.newcomers.retention.map((r, i) =>
      [r.name, change(r.percent, b.newcomers.retention[i].percent)]))
  }
  return delta
}

export function createReport(input, now = Date.now()) {
  const query = plan(input, now)
  const { mode, current, baseline, catalog } = query
  const defs = features.filter(([key]) => mode === 'all' || key === mode)
  const selected = new Set(defs.map(([key]) => key))
  const periods = [current, baseline].filter(Boolean).map(range => period(range, query, defs, now))
  const earliest = Math.min(...[current, baseline].filter(Boolean).map(range => range.start))
  const people = new Map(), tasks = new Map(), versions = new Map()
  const source = { ...coverage(), ignored: 0, future: 0, lastReceivedAt: null }
  function observeRow(row) {
    const id = row?.user_unique_id
    const name = typeof row?.event === 'string' && row.event.startsWith('coread_') ? row.event.slice(7) : ''
    const at = row?.local_time_ms > 0 ? row.local_time_ms : row?.received_at
    if (typeof id !== 'string' || !id || !knownEvents.has(name) || !Number.isSafeInteger(at) || at <= 0) {
      source.ignored++
      return
    }
    if (at > now) { source.future++; return }
    const date = beijingDay(at)
    observe(source, date)
    if (Number.isSafeInteger(row.received_at) && row.received_at > (source.lastReceivedAt ?? 0) && row.received_at <= now) {
      source.lastReceivedAt = row.received_at
    }
    const p = row.params || {}
    const version = validVersion(p.app_version) ? p.app_version : 'unknown'
    if (catalog) {
      if (!versions.has(version)) versions.set(version, coverage())
      observe(versions.get(version), date)
      return
    }
    if (date < earliest) return
    const e = { date, version }
    for (const scope of periods) scope.observeEvent(e, id, name, p.mode)
    if ((mode === 'all' || mode === 'newcomer') && newcomerNames.has(name)) {
      if (!people.has(id)) people.set(id, { times: new Map() })
      const person = people.get(id)
      if (at < (person.times.get(name) ?? Infinity)) {
        person.times.set(name, at)
        if (name === 'newcomer_start') Object.assign(person, e)
      }
    }
    if (!selected.has(p.mode)) return
    const binding = p.mode === 'favorite' && bindNames.has(name)
    if (!binding && !taskNames.has(name)) return
    const start = binding ? 'bind_submit' : p.mode === 'favorite' ? 'discovered' : 'submitted'
    const noFlow = typeof p.flow_id !== 'string' || !p.flow_id
    // 没有请求编号的孤立发起只计发起，不能把同一人别的结果接上去。
    if (noFlow && name !== start) return
    const key = noFlow ? Symbol() : JSON.stringify([id, p.mode, binding, p.flow_id])
    if (!tasks.has(key)) tasks.set(key, { user: id, mode: p.mode, times: new Map(), binding, noFlow })
    const task = tasks.get(key)
    if (name === start && at < (task.at ?? Infinity)) {
      Object.assign(task, e, { at, use: p.feature_use, newWeek: p.newcomer_week === true })
    }
    recordStep(task, name, at)
  }
  function finish() {
    const report = { ok: true, schema, asOf: new Date(now).toISOString(), timeZone: 'Asia/Shanghai',
      coverage: dates(source), warnings: [] }
    if (report.coverage.lastReceivedAt) report.coverage.lastReceivedAt = new Date(source.lastReceivedAt).toISOString()
    if (!source.events) report.warnings.push('没有可分析的记录，不能推断无人使用或全部流失。')
    if (source.ignored || source.future) report.warnings.push('已排除无法识别或时间在未来的记录，详见 coverage。')
    if (catalog) {
      const ordered = [...versions].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
      report.versions = ordered.slice(-366).map(([version, item]) => ({ version, ...dates(item) }))
      report.omittedVersions = Math.max(0, ordered.length - 366)
      report.modes = Object.fromEntries([['newcomer', '新人首次使用'], ...features.map(([key, , title]) => [key, title])])
      return report
    }
    for (const scope of periods) {
      for (const [user, person] of people) if (person.date != null) scope.addPerson(user, person)
      for (const req of tasks.values()) if (req.at != null) scope.addRequest(req)
    }
    report.mode = mode
    report.current = periods[0].result()
    if (baseline) {
      report.baseline = periods[1].result()
      report.delta = differences(report.current, report.baseline)
      if (!report.delta) report.warnings.push('至少一组没有记录，不计算差值。')
    }
    if (report.current.includesToday) report.warnings.push('含尚未过完的今天。')
    if (source.events && report.current.status === 'no_matching_events') report.warnings.push('指定范围内没有匹配记录。')
    if (source.events && report.current.status === 'no_starts') report.warnings.push('有动作记录，但未找到符合条件的发起或新人首次计入。')
    report.rules = [
      '人数按已计入统计的安装去重，不能相加各组人数。日期含首尾，版本指扩展版本。未记录的比例为 null。',
      '按首次发起、发现收藏或首次计入统计的日期与版本分组，后续结果追踪至 asOf。observations 只计期间发生的事件。',
      '主动操作含书内提交和收藏绑定。requests 计书内提交和每条发现的收藏。显示不等于读完，缺少记录不代表卸载。',
      'shownWithin24h 按已满 24 小时的发起计次。full7d 只看已满 168 小时的新人。回访从首次显示后算，等目标日结束。',
      '差值为当前减对照，Points 表示百分点。样本数看 eligible 或 samples，未满观察期不能直接比较流失。',
    ]
    return report
  }
  return { observeRow, finish }
}
