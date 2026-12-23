// 在 Linux 上用独立目录、随机密钥和本机端口验收，绝不访问运营数据。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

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
  const read = (path, method = 'GET', host = '127.0.0.1:8000') => new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, headers: { Host: host } }, res => {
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
  const response = await read('/analytics/summary', 'GET', 'analytics.internal')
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
})
