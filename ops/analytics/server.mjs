import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import { summarize } from './summary.mjs'
import { createDashboardSessions } from './dashboard-sessions.mjs'

const port = Number(process.env.PORT || 8003)
// 现有的客户端密钥从现在起只用于写入。读取不走端口，只走受文件权限保护的本机套接字。
const ingestKey = Buffer.from(String(process.env.COREAD_ANALYTICS_TOKEN || '').trim())
const dataDir = process.env.COREAD_ANALYTICS_DATA || path.resolve(import.meta.dirname, 'data')
const socket = process.env.COREAD_DASHBOARD_SOCKET || '/var/lib/coread-analytics/dashboard.sock'
const sessions = createDashboardSessions()
const dashboard = htmlPage('./dashboard.html')
const login = htmlPage('./login.html')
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
function htmlPage(file) {
  const html = fs.readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const scriptHash = crypto.createHash('sha256').update(inlineScript).digest('base64')
  return res => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; script-src 'sha256-" + scriptHash +
        "'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    res.end(html)
  }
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

// 只有本机受保护的套接字接受这三种来源。公网入口由 Nginx 固定 Host，丢弃原始请求头。
// 只有通过密码验证的 POST 才能到 analytics.signin，普通网页每次读取都要检查登录状态。
const readOnly = http.createServer((req, res) => {
  const host = req.headers.host || ''
  const route = req.url?.split('?')[0]
  const direct = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)
  if (!direct && host !== 'analytics.web' && host !== 'analytics.signin') {
    return json(res, 403, { ok: false })
  }
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate') {
    return json(res, 403, { ok: false })
  }
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('X-Frame-Options', 'DENY')
  if (host === 'analytics.signin') {
    if (route !== '/analytics/session' || req.method !== 'POST' || !req.headers['x-coread-user'] ||
        (site && site !== 'same-origin')) return json(res, 403, { ok: false })
    sessions.signIn(req, res)
    return json(res, 200, { ok: true })
  }
  if (host === 'analytics.web' && route === '/analytics/logout' && req.method === 'POST') {
    if (!req.headers.origin || req.headers.origin !== req.headers['x-coread-origin'] ||
        (site && site !== 'same-origin')) return json(res, 403, { ok: false })
    sessions.signOut(req, res)
    return json(res, 200, { ok: true })
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false })
  const authenticated = direct || sessions.active(req)
  if (route === '/analytics/dashboard' || route === '/analytics/dashboard/') {
    return authenticated ? dashboard(res) : login(res)
  }
  if (route === '/analytics/summary') {
    if (!authenticated) return json(res, 401, { ok: false, error: 'login_required' })
    if (req.method === 'HEAD') return json(res, 200, { ok: true })
    try { return json(res, 200, { ok: true, ...summarize(readRows()) }) }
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
