import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { NapCatClient } from '../../receiver/qq-napcat.js'

test('NapCat 管理客户端：自动换凭证、读登录状态与二维码、不把管理令牌发给页面', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-napcat-client-'))
  try {
    const file = path.join(dir, 'webui.json')
    fs.writeFileSync(file, JSON.stringify({ token: 'local-admin-token' }), 'utf8')
    const calls = []
    let statusReply = { code: 0, data: { isLogin: false, isOffline: false, loginPhase: 'waiting_qrcode', qrLoginAccepted: false, loginError: '', qrcodeurl: 'https://example.test/qr-login-token' } }
    let savedAutoLogin = ''
    const fakeFetch = async (url, opts) => {
      const body = JSON.parse(opts.body)
      calls.push({ url, auth: opts.headers.Authorization || '', body })
      if (url.endsWith('/api/auth/login')) {
        assert.equal(body.hash, crypto.createHash('sha256').update('local-admin-token.napcat').digest('hex'))
        return { status: 200, json: async () => ({ code: 0, data: { Credential: 'cred-1' } }) }
      }
      if (url.endsWith('/api/QQLogin/CheckLoginStatus')) return { status: 200, json: async () => statusReply }
      if (url.endsWith('/api/QQLogin/RefreshQRcode')) return { status: 200, json: async () => ({ code: 0, data: { qrcodeurl: 'https://example.test/qr-new' } }) }
      if (url.endsWith('/api/QQLogin/GetQQLoginInfo')) return { status: 200, json: async () => ({ code: 0, data: { uin: '2939076928', nick: '机器人' } }) }
      if (url.endsWith('/api/QQLogin/GetQuickLoginQQ')) return { status: 200, json: async () => ({ code: 0, data: savedAutoLogin }) }
      if (url.endsWith('/api/QQLogin/SetQuickLoginQQ')) { assert.equal(body.uin, '2939076928'); savedAutoLogin = body.uin; return { status: 200, json: async () => ({ code: 0, data: null }) } }
      throw new Error('unexpected ' + url)
    }
    const c = new NapCatClient({ configFile: file, baseUrl: 'http://127.0.0.1:6099/', fetchImpl: fakeFetch })
    const s = await c.loginStatus()
    assert.deepEqual(s, { isLogin: false, isOffline: false, phase: 'waiting_qrcode', qrAccepted: false, error: '', qrcode: 'https://example.test/qr-login-token', autoLoginSaved: false, uin: '' })
    assert.equal(calls.length, 2)
    assert.equal(calls[1].auth, 'Bearer cred-1')
    assert.equal(calls[1].body && Object.keys(calls[1].body).length, 0)
    assert.ok(!JSON.stringify(s).includes('local-admin-token'))
    // 第二次调用复用凭证，不重复登录
    await c.loginStatus()
    assert.equal(calls.filter(x => x.url.endsWith('/api/auth/login')).length, 1)
    const refreshed = await c.refreshQr()
    assert.deepEqual(refreshed, { qrcode: 'https://example.test/qr-new', restarting: false })
    // 登录成功后状态如实返回
    statusReply = { code: 0, data: { data: { isLogin: true, isOffline: false, loginPhase: 'ready', qrLoginAccepted: false, loginError: '', qrcodeurl: '' } } }
    const s2 = await c.loginStatus()
    assert.equal(s2.isLogin, true)
    assert.equal(s2.qrcode, '')
    assert.equal(s2.autoLoginSaved, true, '登录成功后把机器人自己的 QQ 写入 NapCat 自动登录账号')
    assert.equal(s2.uin, '2939076928', '状态带上当前登录的 QQ，切换期间不必等 WebSocket 先推送')
    assert.equal(savedAutoLogin, '2939076928')
    assert.equal(calls.filter(x => x.url.endsWith('/api/QQLogin/SetQuickLoginQQ')).length, 1)
    // 后续轮询不再重复写自动登录账号
    await c.loginStatus()
    assert.equal(calls.filter(x => x.url.endsWith('/api/QQLogin/SetQuickLoginQQ')).length, 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('NapCat 管理客户端：凭证失效时自动重新登录并重试一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-napcat-retry-'))
  try {
    const file = path.join(dir, 'webui.json')
    fs.writeFileSync(file, JSON.stringify({ token: 't' }), 'utf8')
    let logins = 0
    let statusCalls = 0
    const fakeFetch = async (url, opts) => {
      if (url.endsWith('/api/auth/login')) { logins++; return { status: 200, json: async () => ({ code: 0, data: { Credential: 'c' + logins } }) } }
      if (url.endsWith('/api/QQLogin/GetQQLoginInfo')) return { status: 200, json: async () => ({ code: 0, data: { uin: '' } }) }
      statusCalls++
      if (statusCalls === 1) return { status: 200, json: async () => ({ code: -1, message: 'Unauthorized' }) }
      return { status: 200, json: async () => ({ code: 0, data: { isLogin: true, loginPhase: 'ready' } }) }
    }
    const c = new NapCatClient({ configFile: file, fetchImpl: fakeFetch })
    const s = await c.loginStatus()
    assert.equal(s.isLogin, true)
    assert.equal(logins, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('NapCat 自动登录账号：已保存为同一个机器人 QQ 时不再重复写，非合法号码忽略', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-napcat-auto-'))
  try {
    const file = path.join(dir, 'webui.json')
    fs.writeFileSync(file, JSON.stringify({ token: 't' }), 'utf8')
    const writes = []
    const fakeFetch = async (url, opts) => {
      if (url.endsWith('/api/auth/login')) return { status: 200, json: async () => ({ code: 0, data: { Credential: 'c' } }) }
      if (url.endsWith('/api/QQLogin/CheckLoginStatus')) return { status: 200, json: async () => ({ code: 0, data: { isLogin: true, isOffline: false, loginPhase: 'ready', qrcodeurl: '' } }) }
      if (url.endsWith('/api/QQLogin/GetQQLoginInfo')) return { status: 200, json: async () => ({ code: 0, data: { uin: '2939076928' } }) }
      if (url.endsWith('/api/QQLogin/GetQuickLoginQQ')) return { status: 200, json: async () => ({ code: 0, data: '2939076928' }) }
      if (url.endsWith('/api/QQLogin/SetQuickLoginQQ')) { writes.push(JSON.parse(opts.body)); return { status: 200, json: async () => ({ code: 0, data: null }) } }
      throw new Error('unexpected ' + url)
    }
    const c = new NapCatClient({ configFile: file, fetchImpl: fakeFetch })
    const s = await c.loginStatus()
    assert.equal(s.autoLoginSaved, true)
    assert.deepEqual(writes, [], 'NapCat 已经记住同一个账号时不重复写配置')
    assert.equal(await c.rememberLoginAccount('not-a-qq'), false)
    await c.rememberLoginAccount('123')
    assert.deepEqual(writes, [], '非法号码不调写接口')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('NapCat 切换账号准备：清掉自动登录旧号但保留凭据；新号登录后记住新号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-napcat-forget-'))
  try {
    const file = path.join(dir, 'webui.json')
    fs.writeFileSync(file, JSON.stringify({ token: 't' }), 'utf8')
    let saved = '2939076928'
    const writes = []
    const fakeFetch = async (url, opts) => {
      if (url.endsWith('/api/auth/login')) return { status: 200, json: async () => ({ code: 0, data: { Credential: 'c' } }) }
      if (url.endsWith('/api/QQLogin/GetQuickLoginQQ')) return { status: 200, json: async () => ({ code: 0, data: saved }) }
      if (url.endsWith('/api/QQLogin/SetQuickLoginQQ')) { writes.push(JSON.parse(opts.body)); saved = JSON.parse(opts.body).uin; return { status: 200, json: async () => ({ code: 0, data: null }) } }
      throw new Error('unexpected ' + url)
    }
    const c = new NapCatClient({ configFile: file, fetchImpl: fakeFetch })
    await c.forgetAutoLoginAccount()
    assert.equal(saved, '')
    assert.deepEqual(writes.at(-1), { uin: '' }, '只清 NapCat 自动登录账号，不删本机登录凭据文件')
    assert.equal(await c.rememberLoginAccount('1234567890'), true)
    assert.equal(saved, '1234567890', '新号扫码登录成功后记住新号')
    assert.ok(fs.existsSync(file), '管理配置仍在')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
