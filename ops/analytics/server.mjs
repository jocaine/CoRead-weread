import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const port = Number(process.env.PORT || 8003)
// 现有的客户端密钥从现在起只用于写入。读取不走端口，只走受文件权限保护的本机套接字。
const ingestKey = Buffer.from(String(process.env.COREAD_ANALYTICS_TOKEN || '').trim())
const dataDir = process.env.COREAD_ANALYTICS_DATA || path.resolve(import.meta.dirname, 'data')
const socket = process.env.COREAD_DASHBOARD_SOCKET || '/var/lib/coread-analytics/dashboard.sock'
const dashboard = fs.readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const inlineScript = dashboard.match(/<script>([\s\S]*?)<\/script>/)[1]
const scriptHash = crypto.createHash('sha256').update(inlineScript).digest('base64')
if (!ingestKey.length) throw Error('Missing ingestion configuration')
const eventsFile = path.join(dataDir, 'events.ndjson')
const maxBody = 2 * 1024 * 1024
const seen = new Set()

fs.mkdirSync(dataDir, { recursive: true })
if (fs.existsSync(eventsFile)) for (const line of fs.readFileSync(eventsFile, 'utf8').split('\n')) {
  try { const row = JSON.parse(line); if (row.dedupe) seen.add(row.dedupe) } catch {}
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(body))
}
function sameSecret(got) {
  const bytes = Buffer.from(got || '')
  return bytes.length === ingestKey.length && crypto.timingSafeEqual(bytes, ingestKey)
}
function canUpload(req) {
  const got = String(req.headers['x-coread-analytics-key'] || '')
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1]
  return sameSecret(got) || sameSecret(bearer)
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > maxBody) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch { reject(Object.assign(new Error('invalid json'), { status: 400 })) }
    })
    req.on('error', reject)
  })
}
function safeParams(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return {}
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {} } catch { return {} }
}
function appendRows(packet) {
  const user = packet?.user?.user_unique_id
  const events = Array.isArray(packet?.events) ? packet.events.slice(0, 100) : []
  if (typeof user !== 'string' || user.length < 8 || user.length > 128 || !events.length) throw Object.assign(new Error('invalid event packet'), { status: 400 })
  const rows = []
  for (const item of events) {
    if (!item || typeof item.event !== 'string' || !/^coread_[a-z0-9_]+$/.test(item.event)) continue
    const params = safeParams(item.params)
    const eventId = typeof params.event_id === 'string' ? params.event_id : ''
    const dedupe = eventId ? user + ':' + eventId : ''
    if (dedupe && seen.has(dedupe)) continue
    const row = { received_at: Date.now(), user_unique_id: user, event: item.event, local_time_ms: Number.isFinite(Number(item.local_time_ms)) ? Number(item.local_time_ms) : Date.now(), params }
    if (dedupe) { row.dedupe = dedupe; seen.add(dedupe) }
    rows.push(row)
  }
  if (rows.length) fs.appendFileSync(eventsFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  return events.length
}
function readRows() {
  const rows = []
  if (!fs.existsSync(eventsFile)) return rows
  for (const line of fs.readFileSync(eventsFile, 'utf8').split('\n')) try { const row = JSON.parse(line); if (row?.user_unique_id && row?.event) rows.push(row) } catch {}
  return rows
}
function summary() {
  const rows = readRows(), counts = {}, users = new Set(), perUser = new Map(), featureUse = { first: 0, repeat: 0 }
  const modes = Object.create(null), surfaces = Object.create(null), versions = Object.create(null)
  const modeUsers = new Map(), surfaceUsers = new Map(), versionUsers = new Map(), daily = new Map()
  const ensureDaily = date => { if (!daily.has(date)) daily.set(date, { date, activeUsers: new Set(), events: 0, newcomers: new Set(), valueUsers: new Set(), returnUsers: new Set() }); return daily.get(date) }
  const localDate = timestamp => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp))
  for (const row of rows) {
    counts[row.event] = (counts[row.event] || 0) + 1
    users.add(row.user_unique_id)
    if (!perUser.has(row.user_unique_id)) perUser.set(row.user_unique_id, new Set())
    perUser.get(row.user_unique_id).add(row.event)
    const use = row.params?.feature_use
    if (use === 'first' || use === 'repeat') featureUse[use]++
    if (row.params?.mode) { modes[row.params.mode] = (modes[row.params.mode] || 0) + 1; if (!modeUsers.has(row.params.mode)) modeUsers.set(row.params.mode, new Set()); modeUsers.get(row.params.mode).add(row.user_unique_id) }
    if (row.params?.surface) { surfaces[row.params.surface] = (surfaces[row.params.surface] || 0) + 1; if (!surfaceUsers.has(row.params.surface)) surfaceUsers.set(row.params.surface, new Set()); surfaceUsers.get(row.params.surface).add(row.user_unique_id) }
    if (row.params?.app_version) { versions[row.params.app_version] = (versions[row.params.app_version] || 0) + 1; if (!versionUsers.has(row.params.app_version)) versionUsers.set(row.params.app_version, new Set()); versionUsers.get(row.params.app_version).add(row.user_unique_id) }
    const at = Number(row.local_time_ms)
    const day = ensureDaily(localDate(at > 0 && at <= 8640000000000000 ? at : row.received_at))
    day.activeUsers.add(row.user_unique_id)
    day.events++
    if (row.event === 'coread_newcomer_start') day.newcomers.add(row.user_unique_id)
    if (row.event === 'coread_newcomer_value') day.valueUsers.add(row.user_unique_id)
    if (['coread_next_day_active', 'coread_week_return', 'coread_day_seven_active'].includes(row.event)) day.returnUsers.add(row.user_unique_id)
  }
  const unique = name => [...perUser.values()].filter(set => set.has('coread_' + name)).length
  const funnelNames = ['newcomer_start', 'newcomer_action', 'newcomer_accepted', 'newcomer_generated', 'newcomer_value']
  const funnelUsers = funnelNames.map(name => unique(name))
  const newcomerFunnel = funnelNames.map((name, index) => ({ name, users: funnelUsers[index], conversionFromPrevious: index ? (funnelUsers[index - 1] ? Math.round(funnelUsers[index] / funnelUsers[index - 1] * 1000) / 10 : 0) : 100, overallConversion: funnelUsers[0] ? Math.round(funnelUsers[index] / funnelUsers[0] * 1000) / 10 : 0, dropOff: index ? Math.max(0, funnelUsers[index - 1] - funnelUsers[index]) : 0 }))
  const usersFor = (event, mode) => new Set(rows.filter(row => row.event === 'coread_' + event && (!mode || row.params?.mode === mode)).map(row => row.user_unique_id)).size
  const funnelFor = (key, title, subtitle, mode, steps) => {
    const values = steps.map(step => usersFor(step[0], mode))
    return { key, title, subtitle, mode, steps: steps.map((step, index) => ({ name: step[0], label: step[1], users: values[index], conversionFromPrevious: index ? (values[index - 1] ? Math.round(values[index] / values[index - 1] * 1000) / 10 : 0) : 100, overallConversion: values[0] ? Math.round(values[index] / values[0] * 1000) / 10 : 0, dropOff: index ? Math.max(0, values[index - 1] - values[index]) : 0 })) }
  }
  const productFunnels = [
    funnelFor('book_qa', '书籍问答漏斗', '从提交问题到看到回答，再到继续追问。', 'question', [['submitted', '提交问题'], ['accepted', '接受任务'], ['generated', '生成回答'], ['result_visible', '看到回答'], ['followup', '继续追问']]),
    funnelFor('auto_guided_reading', '自动带读漏斗', '从绑定入口到带读结果展示。', 'favorite', [['bind_submit', '提交绑定'], ['bind_ok', '绑定成功'], ['accepted', '接受带读任务'], ['generated', '生成带读内容'], ['result_visible', '看到带读结果']]),
    funnelFor('paragraph_guided_reading', '段落带读漏斗', '从选中段落到完成一次带读。', 'selection', [['submitted', '提交段落'], ['accepted', '接受任务'], ['generated', '生成带读内容'], ['result_visible', '看到带读结果']]),
    funnelFor('onward_guided_reading', '从这里开始带读漏斗', '从当前位置开始阅读，到结果展示。', 'onward', [['submitted', '提交带读'], ['accepted', '接受任务'], ['generated', '生成带读内容'], ['result_visible', '看到带读结果']]),
    funnelFor('chapter_guided_reading', '章节带读漏斗', '从章节入口到带读结果展示。', 'chapter', [['submitted', '提交章节'], ['accepted', '接受任务'], ['generated', '生成带读内容'], ['result_visible', '看到带读结果']]),
  ]
  const eventBreakdown = Object.entries(counts).map(([event, count]) => ({ event, count, users: [...perUser.values()].filter(set => set.has(event)).length })).sort((a, b) => b.count - a.count).slice(0, 12)
  const toBreakdown = (values, userMap) => Object.entries(values).map(([name, count]) => ({ name, count, users: userMap.get(name)?.size || 0 })).sort((a, b) => b.count - a.count).slice(0, 8)
  const now = Date.now(), today = new Date(now), trend = []
  for (let i = 13; i >= 0; i--) {
    const date = new Date(today); date.setDate(today.getDate() - i)
    const key = localDate(date.getTime()), item = daily.get(key)
    trend.push({ date: key, activeUsers: item?.activeUsers.size || 0, events: item?.events || 0, newcomers: item?.newcomers.size || 0, valueUsers: item?.valueUsers.size || 0, returnUsers: item?.returnUsers.size || 0 })
  }
  const generated = counts.coread_generated || 0, failed = counts.coread_failed || 0, submitted = counts.coread_submitted || 0
  return { users: users.size, events: counts, totalEvents: rows.length, newcomerFunnel, productFunnels, retention: ['next_day_active', 'week_return', 'day_seven_active'].map(name => ({ name, users: unique(name) })), featureUse, trend, eventBreakdown, modes: toBreakdown(modes, modeUsers), surfaces: toBreakdown(surfaces, surfaceUsers), versions: toBreakdown(versions, versionUsers), quality: { submitted, generated, failed, resultVisible: counts.coread_result_visible || 0, generationRate: submitted ? Math.round(generated / submitted * 1000) / 10 : 0, failureRate: submitted ? Math.round(failed / submitted * 1000) / 10 : 0 } }
}

// 上传入口保留 /events、/health。即使拿到上传密钥并直接连到服务，也不能读取看板。
const ingest = http.createServer(async (req, res) => {
  const route = req.url?.split('?')[0]
  if (req.method === 'GET' && route === '/health') {
    return json(res, 200, { ok: true, service: 'coread-analytics' })
  }
  if (route !== '/events' || req.method !== 'POST') return json(res, 404, { ok: false })
  if (!canUpload(req)) return json(res, 401, { ok: false, error: 'unauthorized' })
  try {
    const count = appendRows(await readBody(req))
    json(res, 200, { Type: ' ', e: 0, message: 'success', sc: count })
  } catch (error) {
    json(res, error.status || 500, { ok: false, error: error.status ? error.message : 'write_failed' })
  }
})

// 网页入口由 Nginx 先验证密码，SSH 入口由服务器验证登录身份。两边都只读。
// 不依靠请求头判断对方是否通过了验证，也不接收从外网转发来的任意 Host。
const readOnly = http.createServer((req, res) => {
  const host = req.headers.host || ''
  const route = req.url?.split('?')[0]
  if (host !== 'analytics.internal' && !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)) {
    return json(res, 403, { ok: false })
  }
  if (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') {
    return json(res, 403, { ok: false })
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false })
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  if (route === '/analytics/dashboard' || route === '/analytics/dashboard/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'sha256-" + scriptHash +
        "'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    return res.end(dashboard)
  }
  if (route === '/analytics/summary') {
    try { return json(res, 200, { ok: true, ...summary() }) }
    catch { return json(res, 500, { ok: false, error: 'read_failed' }) }
  }
  return json(res, 404, { ok: false })
})

// 目录由部署时创建，仅服务账号可写。先独占上传端口，再处理异常退出遗留的套接字。
const parent = fs.statSync(path.dirname(socket))
if (parent.uid !== process.getuid() || (parent.mode & 0o027)) throw Error('Unsafe dashboard socket directory')
ingest.listen(port, '127.0.0.1', () => {
  const old = fs.lstatSync(socket, { throwIfNoEntry: false })
  if (old) {
    if (!old.isSocket() || old.uid !== process.getuid()) throw Error('Unexpected dashboard path')
    fs.unlinkSync(socket)
  }
  readOnly.listen(socket, () => {
    fs.chmodSync(socket, 0o660)
    console.log('CoRead analytics ready')
  })
})
