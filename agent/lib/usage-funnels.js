import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { writeFileAtomic } from './atomic-write.js'
import { FUNNEL_STATE_FILE } from './paths.js'
import { readEnvFile } from './api-config.js'

// 问题、回答的数字编号只在本机配对，统计服务收到的是随机编号。
const modes = ['question', 'selection', 'chapter', 'onward', 'favorite']
const surfaces = ['sidebar', 'reader', 'toolbox', 'shortcut', 'bilibili', 'douyin', 'xiaohongshu']
const actions = ['entry_visible', 'connected', 'model_missing', 'model_ready', 'book_ready', 'input_started', 'mode_visible',
  'mode_selected', 'dialog_cancel', 'submitted', 'submit_failed', 'settings_visible',
  'settings_open', 'bind_submit', 'bind_ok', 'bind_failed', 'no_new', 'discovered',
  'waiting_window', 'waiting_queue', 'eligible', 'prepare_failed', 'back_to_source']
const allowed = new Set([...actions, 'accepted', 'first_text', 'generated', 'failed',
  'stopped', 'retry', 'result_visible', 'followup', 'first_value', 'next_day_active',
  'week_return', 'day_seven_active', 'newcomer_start', 'newcomer_action',
  'newcomer_accepted', 'newcomer_generated', 'newcomer_value'])
const versionPattern = /^\d{1,6}(\.\d{1,6}){1,3}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const day = t => Math.floor((t + 8 * 3600000) / 86400000)
const week = 7 * 86400000
const validId = id => Number.isSafeInteger(id) && id > 0
function fields(data, forUpload = false) {
  return {
    ...(modes.includes(data.mode) && { mode: data.mode }),
    ...(surfaces.includes(data.surface) && { surface: data.surface }),
    ...(['scheduled', 'manual'].includes(data.trigger) && { trigger: data.trigger }),
    ...(['existing', 'new'].includes(data.batch) && { batch: data.batch }),
    ...(['existing', 'new'].includes(data.cohort) && { cohort: data.cohort }),
    ...(forUpload && ['first', 'repeat'].includes(data.use) && { feature_use: data.use }),
    ...(forUpload && Number.isInteger(data.age) && data.age >= 0 && { entry_day: data.age }),
    ...(forUpload && typeof data.newcomerWeek === 'boolean' && { newcomer_week: data.newcomerWeek }),
    ...(typeof data.flow === 'string' && uuid.test(data.flow) && { [forUpload ? 'flow_id' : 'flow']: data.flow }),
  }
}

// 只从预设字段构造请求，不转发扩展传来的对象、报错文本、原始消息或本机文件。
function payload(uid, rows) {
  return {
    user: { user_unique_id: uid },
    events: rows.filter(r => allowed.has(r.name)).map(r => ({
      event: 'coread_' + r.name, local_time_ms: Number(r.at),
      params: JSON.stringify({ ...fields(r, true), duration_ms: Number(r.duration) || 0,
        attempt: Number(r.attempt) || 1, event_id: r.id, app_version: r.version }),
    })),
  }
}

const bundledDefaultsFile = fileURLToPath(new URL('./analytics-defaults.json', import.meta.url))
// 发行包在打包时写入默认统计服务配置；仓库源码里没有这个文件。环境变量与 data/config/env 仍可覆盖。
function readBundledDefaults(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      ...(typeof data?.COREAD_ANALYTICS_ENDPOINT === 'string' && { COREAD_ANALYTICS_ENDPOINT: data.COREAD_ANALYTICS_ENDPOINT }),
      ...(typeof data?.COREAD_ANALYTICS_KEY === 'string' && { COREAD_ANALYTICS_KEY: data.COREAD_ANALYTICS_KEY }),
    }
  } catch { return {} }
}

export function createFunnels({
  file = FUNNEL_STATE_FILE, env = process.env, now = Date.now, request = fetch,
  save = state => writeFileAtomic(file, JSON.stringify(state)),
  load = () => JSON.parse(fs.readFileSync(file, 'utf8')),
  defaultsFile = bundledDefaultsFile,
} = {}) {
  const configured = { ...readBundledDefaults(defaultsFile), ...(env === process.env ? readEnvFile() : {}), ...env }
  const target = String(configured.COREAD_ANALYTICS_ENDPOINT || '').trim().replace(/\/$/, '')
  const analyticsKey = String(configured.COREAD_ANALYTICS_KEY || '').trim()
  // 页面只显示实际接收站点，不传上传密钥、路径或查询参数。
  const url = URL.parse(target)
  const recipient = url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
    ? url.origin : ''
  const ready = !!recipient && !!analyticsKey
  let state, controller, dirty = false, failures = 0, next = 0
  // 未配置统计服务、用户明确关闭、或旧授权已失效时都不进入默认开启。
  // 从未选择过的本机程序在服务配置完整时默认开启；首次动作到来时才落盘。
  let defaultOn = false, defaultEpoch = null
  try {
    let old, absent = false
    try { old = load() } catch (e) { old = null; if (e && e.code === 'ENOENT') absent = true }
    if (old === undefined) absent = true
    // 旧开发版未展示实际接收方。它的授权和待发记录不能沿用到新设置。
    if (recipient && old?.enabled === true && old.recipient === recipient && old.target === target &&
        typeof old.uid === 'string' && uuid.test(old.uid) &&
        Array.isArray(old.queue) && old.queue.every(r => r && uuid.test(r.id) && allowed.has(r.name)) &&
        Array.isArray(old.jobs) && old.jobs.every(j => j && validId(j.q) && uuid.test(j.flow))) state = old
    else if (absent && ready) { defaultOn = true; defaultEpoch = randomUUID() }
  } catch { /* 无记录或损坏时保持关闭 */ }
  const status = () => ({ ready, recipient, enabled: !!state || defaultOn, pending: state?.queue.length || 0, failed: failures > 0 })
  function createState(info = {}, deferCohort = false) {
    const initial = { enabled: true, recipient, target, uid: randomUUID(), epoch: defaultEpoch || randomUUID(), jobs: [], queue: [] }
    if (!deferCohort) {
      initial.cohort = info.installedToday === true ? 'new' : 'existing'
      if (typeof info.version === 'string' && versionPattern.test(info.version)) initial.version = info.version
      // 只有首次授权当天能确认是新安装，升级、旧版布尔标记、历史授权都不回填。
      if (initial.cohort === 'new') {
        initial.entry = now()
        initial.onboarding = { bound: [] }
      }
    }
    state = initial
    dirty = true
    if (initial.cohort === 'new') record('newcomer_start', { surface: 'sidebar' })
    return state
  }
  function ensureDefault() {
    if (!defaultOn) return !!state
    if (!state) createState({}, true)
    return true
  }
  function consent(on, info = {}) {
    if (on && (!ready || info.recipient !== recipient)) return false
    if (!on) {
      controller?.abort()
      state = null
      defaultOn = false
      defaultEpoch = null
      dirty = false
      failures = next = 0
      if (save({ enabled: false })) return true
      try { fs.rmSync(file, { force: true }); return true } catch { return false }
    }
    if (state) return true
    const wasDefault = defaultOn
    defaultOn = false
    createState(info)
    if (!save(state)) { state = null; dirty = false; defaultOn = wasDefault; return false }
    defaultEpoch = null
    return true
  }
  function returnVisit(data) {
    // 新人只从亲自发起的体验算起，不能让旧收藏的自动结果提前开始计时。
    const first = state.onboarding ? state.onboarding.value : state.first
    if (!first) return
    const elapsed = day(now()) - day(first)
    if (elapsed < 1 || elapsed > 7) return
    if (elapsed === 1 && !state.returned) {
      state.returned = true
      record('next_day_active', data)
    }
    if (!state.weekReturn) {
      state.weekReturn = true
      record('week_return', data)
    }
    if (elapsed === 7 && !state.daySeven) {
      state.daySeven = true
      record('day_seven_active', data)
    }
  }
  // 新人按安装走到的最远一步计数。失败后换功能成功也能继续，不要求走同一条路。
  function onboardingStep(name, data) {
    const path = state.onboarding
    if (!path || path.value || now() - state.entry > week || !modes.includes(data.mode)) return
    const auto = data.mode === 'favorite'
    let step
    if (name === (auto ? 'bind_submit' : 'submitted')) step = 'action'
    else if (path.action && name === (auto ? 'bind_ok' : 'accepted')) {
      if (auto && surfaces.includes(data.surface) && !path.bound.includes(data.surface)) path.bound.push(data.surface)
      step = 'accepted'
    } else if (path.accepted && data.onboardingTask) {
      if (name === 'generated') step = 'generated'
      if (name === 'result_visible' && path.generated) step = 'value'
    }
    if (!step || path[step]) return
    path[step] = now()
    record('newcomer_' + step, data)
  }
  function record(name, data = {}) {
    if (!state || !ready || !allowed.has(name)) return
    const at = now()
    // 首次是本次授权后第一次主动提交。任务重试、分片和展示继承该任务的标记。
    if ((name === 'submitted' || name === 'bind_submit') && modes.includes(data.mode) &&
        typeof data.flow === 'string' && uuid.test(data.flow)) {
      state.firstFlows ??= {}
      state.firstFlows[data.mode] ??= data.flow
    }
    const firstFlow = data.mode !== 'favorite' || name.startsWith('bind_') ? state.firstFlows?.[data.mode] : undefined
    const row = { name, at, id: randomUUID(), ...fields(data), cohort: state.cohort,
      age: state.entry ? day(at) - day(state.entry) : undefined,
      newcomerWeek: !!state.onboarding && at >= state.entry && at - state.entry <= week,
      use: firstFlow && data.flow ? (firstFlow === data.flow ? 'first' : 'repeat') : undefined,
      version: state.version || 'unknown', attempt: data.attempt || 1,
      duration: data.started ? Math.max(0, at - data.started) : 0 }
    state.queue.push(row)
    if (state.queue.length > 1000) state.queue.shift()
    dirty = true
    if (name === 'submitted' || name === 'followup' || name === 'bind_submit') returnVisit(data)
    if (!name.startsWith('newcomer_')) onboardingStep(name, data)
  }
  function event(data) {
    if (!ready || !data || (!state && !ensureDefault())) return
    if (data.name === 'view') {
      const task = state.jobs.find(j => j.result === data.result && j.done)
      if (!task) return
      // 代读的入口卡和真正的结果页共享编号，必须核对显示位置。
      if ((task.mode === 'question') !== (data.kind === 'answer')) return
      // 第七个自然日的主动重看仍算回访，即使生成已超过 168 小时。
      if (data.active === true) returnVisit(task)
      if (task.viewed || task.done < now() - week) return
      task.viewed = now()
      record('result_visible', task)
      if (!state.first) {
        state.first = now()
        if (state.entry && state.first - state.entry <= week) record('first_value', task)
      }
      return
    }
    if (!actions.includes(data.name)) return
    if (data.name === 'submitted' && data.flow && (state.submissions?.includes(data.flow) ||
        state.jobs.some(job => job.flow === data.flow))) return
    if (data.name === 'entry_visible' && !state.entry) {
      state.entry = now()
      if (state.cohort == null) state.cohort = data.installedToday === true ? 'new' : 'existing'
      if (state.cohort === 'new' && !state.onboarding) {
        state.onboarding = { bound: [] }
        record('newcomer_start', { surface: 'sidebar' })
      }
    }
    if (typeof data.version === 'string' && versionPattern.test(data.version)) state.version = data.version
    if (data.name === 'submitted' && typeof data.flow === 'string' && uuid.test(data.flow)) {
      state.submissions = [...(state.submissions || []).slice(-49), data.flow]
    }
    record(data.name, { ...fields(data), ...(['bind_submit','bind_ok'].includes(data.name) && { mode: 'favorite' }) })
  }
  function accepted(meta, queued, conv) {
    if (!ready || !validId(queued?.id) || !(modes.includes(meta?.mode) || meta?.mode === 'followup')) return
    if (!state && !ensureDefault()) return
    conv = createHmac('sha256', state.uid).update(String(conv)).digest('hex')
    if (state.jobs.some(j => j.q === queued.id)) return
    const prior = state.jobs.findLast(j => j.viewed && j.viewed > now() - week && j.conv === conv)
    if (['question', 'followup'].includes(meta.mode) && prior) record('followup', prior)
    if (meta.mode === 'followup' || typeof meta.flow !== 'string' || !uuid.test(meta.flow)) return
    const job = { ...fields(meta), flow: meta.flow, q: queued.id, started: queued.ts, conv, attempt: 1 }
    // 已有收藏任务自动执行不能代替用户亲自绑定收藏夹。
    job.onboardingTask = !!state.onboarding && !state.onboarding.value &&
      (job.mode !== 'favorite' || state.onboarding.bound.includes(job.surface))
    // 页面发出的统计请求和提问请求可能乱序抵达，保证同一任务先提交再接收。
    if (job.mode !== 'favorite' && !state.submissions?.includes(meta.flow)) record('submitted', job)
    state.jobs = state.jobs.filter(j => j.started >= now() - 2 * week).slice(-499)
    state.jobs.push(job)
    record('accepted', job)
  }
  function finish(m) {
    if (!state || !ready || m?.role !== 'assistant' || !validId(m.replyTo)) return
    const job = state.jobs.find(j => j.q === m.replyTo)
    if (!job || job.done || job.failed || job.stopped) return
    if (m.status === 'failed') {
      job.failed = m.id
      record('failed', job)
    } else if (m.status === 'ok' && (job.mode === 'question' ? m.content : m.payload?.guidedReading)) {
      job.result = m.id
      job.done = now()
      record('generated', job)
    }
  }
  function signal(name, id, timestamp = now()) {
    if (!state || !ready || !validId(id)) return
    const job = state.jobs.find(j => name === 'retry' ? j.failed === id : j.started === id)
    if (!job || job.stopped || job.done) return
    if (name === 'retry') { job.failed = 0; job.firstText = false; job.attempt++; job.started = timestamp }
    else if (name === 'stopped') job.stopped = true
    else if (name === 'first_text' && !job.firstText) job.firstText = true
    else return
    record(name, job)
  }
  function persist() {
    if (state && dirty && save(state)) dirty = false
  }
  async function flush() {
    if (state?.jobs.some(job => job.started < now() - 2 * week)) {
      state.jobs = state.jobs.filter(job => job.started >= now() - 2 * week)
      dirty = true
    }
    if (state?.queue.length && state.queue[0].at < now() - week) {
      state.queue = state.queue.filter(row => row.at >= now() - week)
      dirty = true
    }
    persist()
    if (!state?.queue.length || !ready || controller || now() < next) return
    const owner = state
    const rows = owner.queue.slice(0, 20)
    controller = new AbortController()
    const timeout = setTimeout(() => controller?.abort(), 8000)
    try {
      const response = await request(target, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'CoRead-Analytics/1.0',
          'X-CoRead-Analytics-Key': analyticsKey },
        body: JSON.stringify(payload(owner.uid, rows)),
      })
      const answer = await response.json()
      if (!response.ok || answer?.message !== 'success' || ![0, '0'].includes(answer.e) ||
          (answer.sc != null && Number(answer.sc) !== rows.length)) throw Error('not accepted')
      if (owner !== state) return
      const sent = new Set(rows.map(r => r.id))
      state.queue = state.queue.filter(r => !sent.has(r.id))
      failures = next = 0
      dirty = true
      persist()
    } catch {
      if (owner === state) next = now() + Math.min(600000, 5000 * 2 ** Math.min(++failures, 7))
    } finally { clearTimeout(timeout); controller = null }
  }
  return { event, consent, status, accepted, finish, signal, flush, persist,
    epoch: () => ready ? (state?.epoch ?? (defaultOn ? defaultEpoch : undefined)) : undefined }
}
