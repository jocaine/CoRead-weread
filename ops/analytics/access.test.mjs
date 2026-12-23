// 在 Linux 上用独立目录、随机密钥和本机端口验收，绝不访问运营数据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createDashboardSessions } from './dashboard-sessions.mjs'

test('网页登录 12 小时到期，重新登录和退出都会使旧凭证失效', () => {
  let time = 0
  const sessions = createDashboardSessions(() => time)
  let cookie
  const res = { setHeader: (name, value) => {
    assert.equal(name, 'Set-Cookie')
    cookie = value.split(';')[0]
  } }
  sessions.signIn({ headers: {} }, res)
  const first = { headers: { cookie } }
  assert.ok(sessions.active(first))
  assert.ok(!createDashboardSessions().active(first))
  sessions.signIn(first, res)
  const second = { headers: { cookie } }
  assert.ok(!sessions.active(first))
  time = 12 * 60 * 60 * 1000 - 1
  assert.ok(sessions.active(second))
  time++
  assert.ok(!sessions.active(second))
  sessions.signIn(second, res)
  const third = { headers: { cookie } }
  assert.ok(sessions.active(third))
  sessions.signOut(third, res)
  assert.ok(!sessions.active(third))
})

test('上传与读取分离，读取不需要客户端密钥，网页直接加载六条路径', {
  skip: process.platform !== 'linux', timeout: 15000,
}, async t => {
  const temp = mkdtempSync(join(tmpdir(), 'coread-analytics-'))
  const socketPath = join(temp, 'dashboard.sock')
  const token = randomUUID()
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: import.meta.dirname, stdio: ['ignore', 'ignore', 'inherit'],
    env: { PORT: String(port), COREAD_ANALYTICS_TOKEN: token, COREAD_ANALYTICS_DATA: temp,
      COREAD_DASHBOARD_SOCKET: socketPath },
  })
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) {
      const ended = once(child, 'exit')
      child.kill()
      await ended
    }
    rmSync(temp, { recursive: true, force: true })
  })
  for (let i = 0; i < 80 && !existsSync(socketPath) && child.exitCode == null; i++) await delay(50)
  assert.ok(existsSync(socketPath))
  const read = (path, method = 'GET', host = '127.0.0.1:8000', extra = {}) => new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { Host: host, ...extra } }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
  const write = (route, options) => fetch('http://127.0.0.1:' + port + route, options)
  const headers = { 'X-CoRead-Analytics-Key': token, 'Content-Type': 'application/json' }
  for (const route of ['/dashboard', '/summary', '/analytics/summary']) {
    assert.equal((await write(route, { headers })).status, 404)
  }
  assert.equal((await write('/events', { method: 'POST' })).status, 401)
  const body = JSON.stringify({ user: { user_unique_id: randomUUID() }, events: [{
    event: 'coread_submitted', local_time_ms: Date.now(),
    params: JSON.stringify({ event_id: randomUUID(), mode: 'question', app_version: '1.2.3' }),
  }] })
  for (let i = 0; i < 2; i++) {
    const result = await write('/events', { method: 'POST', headers, body })
    assert.equal(result.status, 200)
    assert.equal((await result.json()).e, 0)
  }
  assert.equal((await read('/analytics/events', 'POST')).status, 405)
  assert.equal((await read('/analytics/summary', 'GET', 'other.invalid')).status, 403)
  const web = (route, method = 'GET', extra) => read('/analytics/' + route, method, 'analytics.web', extra)
  const signIn = extra => read('/analytics/session', 'POST', 'analytics.signin', extra)
  const trusted = { 'X-CoRead-User': 'test-admin', 'Sec-Fetch-Site': 'same-origin' }
  for (const route of ['dashboard', 'dashboard/']) {
    const login = await web(route)
    assert.equal(login.status, 200)
    assert.equal(login.headers['www-authenticate'], undefined)
    assert.match(login.body, /autocomplete="username"/)
    assert.match(login.body, /type="password" autocomplete="current-password"/)
    assert.doesNotMatch(login.body, /代读整章|共读使用概览|localStorage|sessionStorage/)
    assert.ok(!login.body.includes(token))
    assert.match(login.headers['cache-control'], /no-store/)
    const script = login.body.match(/<script>([\s\S]*?)<\/script>/)[1]
    const hash = createHash('sha256').update(script).digest('base64')
    assert.ok(login.headers['content-security-policy'].includes("script-src 'sha256-" + hash + "'"))
  }
  for (const method of ['GET', 'HEAD']) {
    const denied = await web('summary', method, { ...headers, ...trusted })
    assert.equal(denied.status, 401)
    assert.equal(denied.headers['www-authenticate'], undefined)
    assert.doesNotMatch(denied.body, /totalEvents|productFunnels/)
  }
  assert.equal((await web('session', 'POST', trusted)).status, 405)
  assert.equal((await signIn({})).status, 403)
  assert.equal((await signIn({ ...trusted, 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  const login = await signIn(trusted)
  assert.equal(login.status, 200)
  const [setCookie] = login.headers['set-cookie']
  assert.match(setCookie, /Path=\/analytics\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200/)
  const cookie = { Cookie: 'other=abc; ' + setCookie.split(';')[0] }
  assert.equal((await web('summary', 'HEAD', cookie)).status, 200)
  assert.equal((await web('summary', 'GET', { ...cookie, 'Sec-Fetch-Site': 'cross-site' })).status, 403)
  const response = await web('summary', 'GET', cookie)
  assert.equal(response.status, 200)
  const data = JSON.parse(response.body)
  assert.equal(data.totalEvents, 1)
  assert.equal(data.productFunnels.length, 5)
  assert.equal(data.productFunnels[0].steps[0].users, 1)
  assert.deepEqual(data.productFunnels[0].steps.map(s => s.name), ['submitted', 'generated', 'result_visible'])
  assert.equal(data.productFunnels.find(f => f.mode === 'chapter').steps[0].overallConversion, null)
  assert.deepEqual(data.featureUse, { first: 0, repeat: 0, count: 1, users: 1, repeatUsers: 0 })
  assert.equal(data.newcomerFunnel.length, 5)
  for (const path of ['/analytics/dashboard', '/analytics/dashboard/']) {
    const page = await read(path)
    assert.equal((await read(path, 'GET', 'analytics.web', cookie)).body, page.body)
    assert.equal(page.status, 200)
    assert.equal(page.body.includes(token), false)
    assert.doesNotMatch(page.body, /令牌|X-CoRead-Analytics-Key|type="password"|localStorage/)
    assert.doesNotMatch(page.body, /接受任务|获得价值|100% 起点/)
    assert.match(page.body, /以下人数均为虚构示例/)
    assert.match(page.body, /代读整章/)
    assert.match(page.body, /void loadSummary\(\)/)
    assert.match(page.headers['cache-control'], /no-store/)
    assert.match(page.headers['content-security-policy'], /script-src 'sha256-/)
  }
  const origin = 'https://analytics.test'
  assert.equal((await web('logout', 'POST', cookie)).status, 403)
  const logout = await web('logout', 'POST', { ...cookie, Origin: origin, 'X-CoRead-Origin': origin })
  assert.equal(logout.status, 200)
  assert.match(logout.headers['set-cookie'][0], /Max-Age=0/)
  assert.equal((await web('summary', 'GET', cookie)).status, 401)
  assert.match((await web('dashboard', 'GET', cookie)).body, /登录统计看板/)
  assert.equal((await read('/analytics/summary')).status, 200)

  await t.test('写入临时服务后用只读程序跨周对比，网页和上报地址都没有新增查询入口', () => {
    // 这个子测试用同一份临时数据，验证查询程序读取的正是服务实际写入的位置。
    const result = spawnSync(process.execPath, [
      '--permission', '--allow-fs-read=./reports', '--allow-fs-read=./summary.mjs',
      '--allow-fs-read=./event-source.mjs', '--allow-fs-read=' + join(temp, 'events.ndjson'), 'reports/read.mjs',
    ], { cwd: import.meta.dirname, env: { COREAD_ANALYTICS_DATA: temp }, encoding: 'utf8',
      input: JSON.stringify({ mode: 'question', version: '1.2.3', days: '7', 'include-today': true, compare: 'previous' }) })
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.coverage.events, data.totalEvents)
    assert.equal(report.current.totals.manualActions, 1)
    assert.equal(report.current.features[0].progress.missingFlow, 1)
    assert.equal(report.baseline.observations.events, 0)
    assert.equal(report.delta, null)
    assert.doesNotMatch(result.stdout, /user_unique_id|event_id|flow_id/)
    assert.ok(!result.stdout.includes(JSON.parse(body).user.user_unique_id))
  })
  assert.equal((await web('reports', 'GET', cookie)).status, 404)
  assert.equal((await write('/reports', { headers })).status, 404)
})
