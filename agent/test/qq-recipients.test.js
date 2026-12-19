import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeQqConfig, searchQqFriends, QqBridge, QqRuntime } from '../../receiver/qq-bridge.js'

test('保存的 QQ 账号：旧配置自动补进列表；去重、去控制字符、保留昵称备注与时间', () => {
  const cfg = normalizeQqConfig({
    autoShareQq: '2508087548', autoShareEnabled: true,
    autoShareRecipients: [
      { qq: '2014312654', nickname: '是拽姐\n不是甜妹', remark: ' 徐 ', savedAt: '123', verifiedAt: -1, phone_num: '不应保留' },
      { qq: '2014312654', nickname: '重复项' },
      { qq: '000123' }, { qq: 'abc' }, null,
    ],
  })
  assert.deepEqual(cfg.autoShareRecipients, [
    { qq: '2508087548', nickname: '', remark: '', savedAt: 0, verifiedAt: 0 },
    { qq: '2014312654', nickname: '是拽姐 不是甜妹', remark: '徐', savedAt: 123, verifiedAt: 0 },
  ])
  assert.equal('phone_num' in cfg.autoShareRecipients[0], false)
  assert.equal(cfg.autoShareQq, '2508087548')
  assert.equal(cfg.autoShareEnabled, true)
  // 主动清空当前接收人不会清掉保存过的账号列表
  const unbound = normalizeQqConfig({ ...cfg, autoShareQq: '', autoShareEnabled: false })
  assert.equal(unbound.autoShareRecipients.length, 2)
  assert.equal(unbound.autoShareEnabled, false)
})

test('好友搜索：按 QQ、昵称、备注匹配，排除机器人自己，只回 QQ/昵称/备注', () => {
  const friends = [
    { user_id: 2939076928, nickname: 'vistpelg', remark: '', phone_num: 'secret', email: 'bot@example.com' },
    { user_id: 2014312654, nickname: '是拽姐不是甜妹', remark: '徐', phone_num: 'secret', email: 'a@example.com' },
    { user_id: 2014312655, nickname: '徐同学', remark: '', phone_num: 'secret' },
  ]
  const byRemark = searchQqFriends(friends, '徐', { selfId: '2939076928' })
  assert.deepEqual(byRemark.map((x) => x.qq), ['2014312654', '2014312655'])
  for (const item of byRemark) assert.deepEqual(Object.keys(item).sort(), ['displayName', 'nickname', 'qq', 'remark'])
  const byNumber = searchQqFriends(friends, '2014312654', { selfId: '2939076928' })
  assert.equal(byNumber.length, 1)
  assert.equal(byNumber[0].displayName, '徐')
  assert.deepEqual(searchQqFriends(friends, 'vistpelg', { selfId: '2939076928' }), [])
  assert.deepEqual(searchQqFriends(friends, '   ', { selfId: '2939076928' }), [])
})

test('QQ 运行控制器：多个接收账号落盘；切换不重连；移除、停发不清错人', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-recipients-'))
  const configFile = path.join(dir, 'config', 'qq.json')
  const agentDir = path.join(dir, 'sessions')
  const A = { qq: '2014312654', nickname: '是拽姐不是甜妹', remark: '徐' }
  const B = { qq: '2508087548', nickname: 'Here, There and Everywhere', remark: '' }
  const make = () => {
    const bridges = []
    const rt = new QqRuntime({
      configFile, agentDir, log: () => {},
      createBridge: (config) => {
        const b = {
          config, calls: [], state: 'stopped', connected: false, lastError: '', selfId: '2939076928',
          start() { this.calls.push('start'); this.state = 'connected'; this.connected = true },
          stop() { this.calls.push('stop'); this.state = 'stopped'; this.connected = false },
          status() { return { state: this.state, connected: this.connected, lastError: this.lastError, selfId: this.selfId } },
        }
        bridges.push(b)
        return b
      },
    })
    return { rt, bridges }
  }
  try {
    const first = make()
    first.rt.init()
    assert.equal(first.bridges.length, 0)
    assert.equal(first.rt.setEnabled(true).status.connected, true)
    assert.equal(first.bridges.length, 1)

    const savedA = first.rt.saveAutoShareRecipient(A, 1000)
    assert.equal(savedA.ok, true)
    assert.equal(savedA.status.autoShareQq, A.qq)
    assert.equal(savedA.status.autoShareEnabled, true)
    assert.equal(savedA.status.autoShareRecipients.length, 1)
    assert.equal(first.bridges.length, 1, '保存接收账号不应重启 QQ 连接')

    const savedB = first.rt.saveAutoShareRecipient(B, 2000)
    assert.equal(savedB.ok, true)
    assert.deepEqual(savedB.status.autoShareRecipients.map((x) => x.qq), [B.qq, A.qq], '新保存的排最前')
    assert.equal(first.bridges.length, 1)
    const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    assert.deepEqual(onDisk.autoShareRecipients.map((x) => x.qq), [B.qq, A.qq])
    assert.equal(onDisk.autoShareRecipients[1].remark, '徐')
    assert.equal(onDisk.autoShareRecipients[1].savedAt, 1000)
    assert.equal(onDisk.autoShareRecipients[1].verifiedAt, 1000)
    assert.equal(onDisk.autoShareFormat, 'pdf', '旧配置默认继续发 PDF')

    // 格式可选 HTML，写入配置且不重启 QQ 连接；非法格式拒绝且不改磁盘
    const toHtml = first.rt.updateSettings({ autoShareFormat: 'html' })
    assert.equal(toHtml.ok, true)
    assert.equal(toHtml.status.autoShareFormat, 'html')
    assert.equal(first.bridges.length, 1)
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).autoShareFormat, 'html')
    const badFormat = first.rt.updateSettings({ autoShareFormat: 'docx' })
    assert.equal(badFormat.ok, false)
    assert.match(badFormat.error, /PDF 或网页 HTML/)
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).autoShareFormat, 'html')
    assert.equal(first.bridges.length, 1)

    // 重启后仍记得两个账号、当前接收人和发送格式
    const second = make()
    const loaded = second.rt.init()
    assert.equal(loaded.autoShareQq, B.qq)
    assert.equal(loaded.autoShareEnabled, true)
    assert.equal(loaded.autoShareFormat, 'html')
    assert.deepEqual(loaded.autoShareRecipients.map((x) => x.qq), [B.qq, A.qq])

    const used = second.rt.useAutoShareRecipient(A.qq, 3000)
    assert.equal(used.ok, true)
    assert.equal(used.status.autoShareQq, A.qq)
    assert.equal(used.status.autoShareEnabled, true)
    assert.deepEqual(used.status.autoShareRecipients.map((x) => x.qq), [B.qq, A.qq])
    assert.equal(second.bridges.length, 1, '切换接收账号不应重启 QQ 连接')

    const unbound = second.rt.unbindAutoShare()
    assert.equal(unbound.ok, true)
    assert.equal(unbound.status.autoShareEnabled, false)
    assert.equal(unbound.status.autoShareQq, '')
    assert.equal(unbound.status.autoShareRecipients.length, 2, '停止自动发送只解绑，不删保存记录')
    assert.equal(unbound.status.enabled, true)

    const reused = second.rt.useAutoShareRecipient(A.qq)
    assert.equal(reused.ok, true)
    assert.equal(reused.status.autoShareEnabled, true)

    // 调整当前接收人：新保存的排前，不产生重复项
    const updatedA = second.rt.saveAutoShareRecipient({ ...A, nickname: '新昵称' }, 4000)
    assert.equal(updatedA.ok, true)
    assert.deepEqual(updatedA.status.autoShareRecipients.map((x) => x.qq), [A.qq, B.qq])
    assert.equal(updatedA.status.autoShareRecipients[0].savedAt, 1000, '重存保留最初保存时间')
    assert.equal(updatedA.status.autoShareRecipients[0].verifiedAt, 4000)
    assert.equal(updatedA.status.autoShareRecipients[0].nickname, '新昵称')

    // 移除当前接收人：解绑，但整体开关仍想保持开启，不能偷偷转给列表里另一个人
    const removedActive = second.rt.removeAutoShareRecipient(A.qq)
    assert.equal(removedActive.ok, true)
    assert.equal(removedActive.status.autoShareQq, '')
    assert.equal(removedActive.status.autoShareEnabled, false)
    assert.equal(removedActive.status.enabled, true)
    assert.deepEqual(removedActive.status.autoShareRecipients.map((x) => x.qq), [B.qq])
    assert.equal(second.rt.removeAutoShareRecipient(A.qq).ok, false)
    assert.equal(second.rt.useAutoShareRecipient(A.qq).ok, false)
    const removedLast = second.rt.removeAutoShareRecipient(B.qq)
    assert.equal(removedLast.ok, true)
    assert.deepEqual(removedLast.status.autoShareRecipients, [])
    assert.equal(removedLast.status.enabled, true)
    second.rt.stop(); first.rt.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QqBridge.getFriendList：真实动作只读取 QQ、昵称、备注，不透传好友手机号邮箱', async () => {
  class AckSocket {
    constructor() { this.readyState = 0; this._listeners = new Map() }
    addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, []); this._listeners.get(type).push(fn) }
    emit(type, ev) { for (const fn of this._listeners.get(type) || []) fn(ev) }
    send(raw) {
      const action = JSON.parse(raw)
      assert.equal(action.action, 'get_friend_list')
      queueMicrotask(() => this.emit('message', { data: JSON.stringify({ status: 'ok', retcode: 0, echo: action.echo, data: [{ user_id: 2014312654, nickname: '是拽姐不是甜妹', remark: '徐', phone_num: 'secret', email: 'a@example.com' }] }) }))
    }
    close() { this.readyState = 3 }
  }
  const sock = new AckSocket()
  // QqBridge 的 createSocket 返回模拟连接：open 后把 readyState 设成 1，模拟已连上 NapCat。
  const bridge = new QqBridge({
    config: { enabled: true, wsUrl: 'ws://127.0.0.1:3001', accessToken: '', conversationKey: '__coread_free_deadbeef__', waitSeconds: 1 },
    createSocket: () => sock, log: () => {}, actionTimeoutMs: 200, pollIntervalMs: 5,
    submitQuestion: async () => 1, getReply: () => null,
  })
  bridge.start()
  sock.readyState = 1
  sock.emit('open', {})
  const friends = await bridge.getFriendList()
  assert.deepEqual(friends, [{ qq: '2014312654', nickname: '是拽姐不是甜妹', remark: '徐' }])
  bridge.stop()
})
