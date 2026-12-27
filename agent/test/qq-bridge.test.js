import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultQqConfig, normalizeQqConfig, loadOrCreateQqConfig, qqWebSocketUrl, publicWsLabel,
  ensureQqConversation, extractIncomingMessage, extractIncomingText, extractQuotedText, formatQuotedQuestion, splitTextForQq, splitReplyTextSegments, QqBridge, QqRuntime,
} from '../../receiver/qq-bridge.js'
import { isFreeKey, readRegistry } from '../lib/free-conversation.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(check, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await check()) return
    await delay(5)
  }
  throw new Error('waitFor 超时')
}

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this._listeners = new Map()
    this.autoAck = true
    this.ackData = {}
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, [])
    this._listeners.get(type).push(fn)
  }
  _emit(type, event) {
    for (const fn of this._listeners.get(type) || []) fn(event)
  }
  open() { this.readyState = 1; this._emit('open', {}) }
  message(obj) { this._emit('message', { data: JSON.stringify(obj) }) }
  send(raw) {
    const action = JSON.parse(raw)
    this.sent.push(action)
    if (this.autoAck && action.echo) {
        queueMicrotask(() => this.message({ status: 'ok', retcode: 0, echo: action.echo, data: this.ackData }))
    }
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this._emit('close', {})
  }
}

function privateEvent({ id = 1, userId = 111, selfId = 222, text = '你好' } = {}) {
  return {
    post_type: 'message', message_type: 'private', message_id: id,
    user_id: userId, self_id: selfId,
    message: [{ type: 'text', data: { text } }],
  }
}

test('qq 配置：不存在时生成未启用模板；坏 JSON 不覆盖；数值规整', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-config-'))
  try {
    const file = path.join(dir, 'config', 'qq.json')
    const first = loadOrCreateQqConfig(file)
    assert.equal(first.created, true)
    assert.equal(first.error, null)
    assert.deepEqual(first.config, defaultQqConfig())
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.enabled, false)
    assert.equal(onDisk.conversationKey, '')

    fs.writeFileSync(file, '{这不是 JSON', 'utf8')
    const bad = loadOrCreateQqConfig(file)
    assert.ok(bad.error)
    assert.equal(bad.config.enabled, false)
    assert.equal(fs.readFileSync(file, 'utf8'), '{这不是 JSON', '坏文件应原样保留，不能被默认值覆盖')

    assert.equal(normalizeQqConfig({ enabled: 'true' }).enabled, false)
    assert.equal(normalizeQqConfig({ enabled: true, waitSeconds: 99999 }).waitSeconds, 1800)
    assert.equal(normalizeQqConfig({ waitSeconds: 1 }).waitSeconds, 30)
    const n = normalizeQqConfig({ conversationKey: '  __coread_free_12345678__ ', extra: '丢掉' })
    assert.equal(n.conversationKey, '__coread_free_12345678__')
    assert.ok(!('extra' in n))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('qq 地址：只允许本机 WebSocket；令牌走查询参数且不出现在日志标签里', () => {
  const url = qqWebSocketUrl('ws://127.0.0.1:3001/ws', 'a b&c')
  const parsed = new URL(url)
  assert.equal(parsed.protocol, 'ws:')
  assert.equal(parsed.hostname, '127.0.0.1')
  assert.equal(parsed.pathname, '/ws')
  assert.equal(parsed.searchParams.get('access_token'), 'a b&c')
  assert.equal(new URL(qqWebSocketUrl('ws://localhost:3001', '')).searchParams.has('access_token'), false)
  assert.throws(() => qqWebSocketUrl('ws://192.168.1.20:3001', 't'), /只能指向本机/)
  assert.throws(() => qqWebSocketUrl('http://127.0.0.1:3001', 't'), /必须以 ws/)
  const label = publicWsLabel('ws://127.0.0.1:3001/ws?access_token=secret')
  assert.ok(!label.includes('secret'))
})

test('QQ 专用对话：在自由对话注册表里新建并记住；再次启动复用同一场', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-conv-'))
  try {
    const configFile = path.join(dir, 'qq.json')
    const base = normalizeQqConfig({ enabled: true })
    const first = ensureQqConversation({ agentDir: dir, configFile, config: base, now: 1000 })
    assert.ok(isFreeKey(first.key))
    assert.equal(first.config.conversationKey, first.key)
    const reg = readRegistry(dir)
    assert.equal(reg.conversations.length, 1)
    assert.equal(reg.conversations[0].key, first.key)
    assert.equal(reg.conversations[0].title, 'QQ')
    assert.equal(reg.conversations[0].status, 'active')
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).conversationKey, first.key)

    const second = ensureQqConversation({ agentDir: dir, configFile, config: first.config, now: 2000 })
    assert.equal(second.key, first.key)
    assert.equal(readRegistry(dir).conversations.length, 1)

    // 配置里是个无效/非自由对话的 key：不能直接采信，应另建一场自由的
    const third = ensureQqConversation({ agentDir: dir, configFile, config: { ...base, conversationKey: '_common' }, now: 3000 })
    assert.ok(isFreeKey(third.key))
    assert.notEqual(third.key, '_common')
    assert.equal(readRegistry(dir).conversations.length, 2)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('入站消息识别：纯文本私聊才收；非文字段、群聊、自己发的、空消息各自处理', () => {
  assert.deepEqual(extractIncomingText(privateEvent({ text: ' 帮我看看 ' })), { kind: 'text', text: '帮我看看', userId: 111 })
  const multi = { ...privateEvent(), message: [{ type: 'text', data: { text: 'a' } }, { type: 'text', data: { text: 'b' } }] }
  assert.equal(extractIncomingText(multi).text, 'ab')
  assert.deepEqual(extractIncomingText({ ...privateEvent(), message: [{ type: 'text', data: { text: '看' } }, { type: 'image', data: {} }] }), { kind: 'unsupported', reason: 'image' })
  assert.equal(extractIncomingText({ ...privateEvent(), message_type: 'group', group_id: 1 }).kind, 'ignore')
  assert.equal(extractIncomingText(privateEvent({ userId: 222, selfId: 222 })).kind, 'ignore')
  assert.equal(extractIncomingText(privateEvent({ text: '   ' })).kind, 'ignore')
  assert.equal(extractIncomingText({ ...privateEvent(), message: '看[CQ:image,file=a.png]' }).kind, 'unsupported')
  assert.equal(extractIncomingText({ ...privateEvent(), message: '直接纯文本' }).text, '直接纯文本')
})

test('QQ 小黄脸 emoji：face 段按 id 翻成中文名进文字，混在文字里也能读', () => {
  const face = (id) => ({ type: 'face', data: { id } })
  assert.deepEqual(extractIncomingMessage({ ...privateEvent(), message: [{ type: 'text', data: { text: '手机怎么写代码' } }, face('14')] }), { kind: 'text', text: '手机怎么写代码[微笑]', userId: 111 })
  assert.deepEqual(extractIncomingMessage({ ...privateEvent(), message: [face(13), { type: 'text', data: { text: ' 笑死' } }, face('14'), face('9999'), { type: 'face', data: {} }] }), { kind: 'text', text: '[呲牙] 笑死[微笑][表情#9999][表情]', userId: 111 })
  assert.equal(extractIncomingMessage({ ...privateEvent(), message: [{ type: 'mface', data: { summary: '[狗头]' } }] }).text, '[狗头]')
  assert.equal(extractIncomingMessage({ ...privateEvent(), message: [{ type: 'face', data: { id: 14 } }, { type: 'text', data: { text: ' 在吗' } }] }).text, '[微笑] 在吗')
  assert.deepEqual(extractIncomingMessage({ ...privateEvent(), message: [{ type: 'text', data: { text: '看' } }, { type: 'image', data: {} }] }), { kind: 'unsupported', reason: 'image' })
})

test('引用回复：reply 段只作为被引用消息编号，正文照常识别；引用里夹图片仍不支持', () => {
  const quoted = { ...privateEvent(), message: [{ type: 'reply', data: { id: '9001' } }, { type: 'text', data: { text: ' 深度带读 ' } }] }
  assert.deepEqual(extractIncomingMessage(quoted), { kind: 'text', text: '深度带读', userId: 111, replyId: '9001' })
  const quotedVoice = { ...privateEvent(), message: [{ type: 'reply', data: { id: 9002 } }, { type: 'record', data: { file: 'x.amr' } }] }
  assert.deepEqual(extractIncomingMessage(quotedVoice), { kind: 'voice', userId: 111, file: 'x.amr', replyId: '9002' })
  const replyOnly = { ...privateEvent(), message: [{ type: 'reply', data: { id: '9003' } }, { type: 'text', data: { text: '  ' } }] }
  assert.deepEqual(extractIncomingMessage(replyOnly), { kind: 'ignore' })
  const quotedImage = { ...privateEvent(), message: [{ type: 'reply', data: { id: '9004' } }, { type: 'image', data: {} }] }
  assert.deepEqual(extractIncomingMessage(quotedImage), { kind: 'unsupported', reason: 'image' })
})

test('引用内容转文字：保留文字和表情占位，分清 AI 回复与用户原话，过长会截断', () => {
  assert.equal(extractQuotedText({ message: [
    { type: 'reply', data: { id: '1' } },
    { type: 'text', data: { text: '我认为 ' } },
    { type: 'face', data: { id: 14 } },
    { type: 'image', data: {} },
    { type: 'record', data: {} },
  ] }), '我认为 [微笑][图片][语音]')
  assert.equal(extractQuotedText({ raw_message: '[CQ:reply,id=1]前一句[CQ:face,id=14]&#91;重点&#93;' }), '前一句[表情][重点]')
  const ai = formatQuotedQuestion('这句什么意思？', { text: '这是 AI 之前的回答第一行\n第二行', fromSelf: true })
  assert.equal(ai, '【引用你之前的回复】\n> 这是 AI 之前的回答第一行\n> 第二行\n\n【用户现在说】\n这句什么意思？')
  const mine = formatQuotedQuestion('再解释下', { text: '我自己之前问的话', fromSelf: false })
  assert.match(mine, /^【引用用户之前发的话】\n> 我自己之前问的话/)
  assert.match(formatQuotedQuestion('然后呢', { text: '', fromSelf: null }), /> （没有可读的文字）/)
  const cut = formatQuotedQuestion('继续', { text: '甲'.repeat(260), fromSelf: true }, 200)
  assert.match(cut, /被引用内容较长，后面已省略/)
  assert.ok(cut.length < 500)
})

test('长回答切段：优先在换行处切，每段不超过上限，不丢文字', () => {
  assert.deepEqual(splitTextForQq('', 10), [])
  assert.deepEqual(splitTextForQq('短', 10), ['短'])
  const text = '第一行内容\n第二行内容\n第三行内容\n第四行'
  const chunks = splitTextForQq(text, 12)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= 12)
  assert.equal(chunks.join('').replace(/\n/g, ''), text.replace(/\n/g, ''))
})

test('回答文字分段：按空行切成多条 QQ 消息；单换行保留在段内', () => {
  assert.deepEqual(splitReplyTextSegments(''), [])
  assert.deepEqual(splitReplyTextSegments('  \n \t\n '), [])
  assert.deepEqual(splitReplyTextSegments('只有一段'), ['只有一段'])
  assert.deepEqual(splitReplyTextSegments('第一段\n\n第二段'), ['第一段', '第二段'])
  assert.deepEqual(splitReplyTextSegments('第一段\r\n \t\r\n第二段\r\n\r\n\r\n第三段'), ['第一段', '第二段', '第三段'])
  assert.deepEqual(splitReplyTextSegments(' 第一行\n第二行 \n\n 下一段 '), ['第一行\n第二行', '下一段'], '单换行不拆，代码/列表留在同一条里')
})

function makeBridge(overrides = {}) {
  const sockets = []
  const logs = []
  const env = { sockets, logs }
  const bridge = new QqBridge({
    config: {
      enabled: true, wsUrl: 'ws://127.0.0.1:3001', accessToken: 'tk', conversationKey: '__coread_free_deadbeef__', waitSeconds: 1,
      ...(overrides.config || {}),
    },
    pollIntervalMs: 5,
    actionTimeoutMs: 200,
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s },
    log: (line) => logs.push(line),
    submitQuestion: overrides.submitQuestion || (async (text) => { env.submitted.push(text); return 7 }),
    getReply: overrides.getReply || (() => ({ status: 'ok', content: '收到' })),
    ...(overrides.interceptText ? { interceptText: overrides.interceptText } : {}),
  })
  env.bridge = bridge
  env.submitted = []
  return env
}

test('私聊纯文本：提交原文；按提问编号拿到回答后，只用一段文字发回原 QQ 用户', async () => {
  const env = makeBridge()
  env.bridge.start()
  const sock = env.sockets[0]
  assert.match(sock.url, /access_token=tk/)
  sock.open()
  sock.message(privateEvent({ text: '  今天读什么？ ' }))
  await waitFor(() => sock.sent.length >= 1)
  assert.deepEqual(env.submitted, ['今天读什么？'])
  const action = sock.sent[0]
  assert.equal(action.action, 'send_private_msg')
  assert.equal(action.params.user_id, 111)
  assert.deepEqual(action.params.message, [{ type: 'text', data: { text: '收到' } }])
  env.bridge.stop()
})

test('普通聊天引用 AI 回复或用户自己的话：取回被引用原文，和新问题一起交给 CoRead', async () => {
  const env = makeBridge({ getReply: () => ({ status: 'ok', content: '这是解释' }) })
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.ackData = { message_id: 700, sender: { user_id: 222 }, message: [{ type: 'text', data: { text: 'AI 之前说的原话' } }] }
  sock.message({ ...privateEvent({ id: 701, text: '这句话什么意思？' }), message: [{ type: 'reply', data: { id: '888' } }, { type: 'text', data: { text: '这句话什么意思？' } }] })
  await waitFor(() => env.submitted.length >= 1)
  assert.equal(sock.sent[0].action, 'get_msg')
  assert.deepEqual(sock.sent[0].params, { message_id: 888 })
  assert.equal(env.submitted[0], '【引用你之前的回复】\n> AI 之前说的原话\n\n【用户现在说】\n这句话什么意思？')
  await waitFor(() => sock.sent.some((a) => a.action === 'send_private_msg' && a.params.message[0].data.text === '这是解释'))

  sock.ackData = { sender: { user_id: 111 }, message: [{ type: 'text', data: { text: '我自己之前发的话' } }, { type: 'image', data: {} }] }
  sock.message({ ...privateEvent({ id: 702, text: '继续说说' }), message: [{ type: 'reply', data: { id: '889' } }, { type: 'text', data: { text: '继续说说' } }] })
  await waitFor(() => env.submitted.length >= 2)
  assert.equal(env.submitted[1], '【引用用户之前发的话】\n> 我自己之前发的话[图片]\n\n【用户现在说】\n继续说说')
  env.bridge.stop()
})

test('多段文字回答：每个空行分段发成一条 QQ 文字消息，顺序和用户不变', async () => {
  const env = makeBridge({ getReply: () => ({ status: 'ok', content: '第一段。\n\n第二段。\n\n\n第三段。' }) })
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.message(privateEvent({ id: 91, text: '在吗？' }))
  await waitFor(() => sock.sent.filter(a => a.action === 'send_private_msg').length >= 3)
  await delay(20)
  const texts = sock.sent.filter(a => a.action === 'send_private_msg')
  assert.equal(texts.length, 3, '三段文字就是三条 QQ 消息，不再挤在一条里换行')
  assert.deepEqual(texts.map(a => a.params.message[0].data.text), ['第一段。', '第二段。', '第三段。'])
  assert.ok(texts.every(a => a.params.user_id === 111))
  env.bridge.stop()
})

test('两条私聊同时进来：按提问编号各取各的回答，谁问的发给谁；重复事件只提交一次；群聊不进', async () => {
  const polls = {}
  const env = makeBridge({
    submitQuestion: async (text) => { env.submitted.push(text); return text === '甲的问题' ? 11 : 12 },
    getReply: (id) => {
      polls[id] = (polls[id] || 0) + 1
      if (id === 11 && polls[id] >= 4) return { status: 'ok', content: '回答给甲' }
      if (id === 12) return { status: 'ok', content: '回答给乙' }
      return null
    },
  })
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.message(privateEvent({ id: 501, userId: 111, text: '甲的问题' }))
  sock.message(privateEvent({ id: 502, userId: 333, text: '乙的问题' }))
  sock.message(privateEvent({ id: 501, userId: 111, text: '甲的问题' }))
  sock.message({ post_type: 'message', message_type: 'group', message_id: 503, group_id: 999, user_id: 111, self_id: 222, message: [{ type: 'text', data: { text: '群消息' } }] })
  await waitFor(() => sock.sent.length >= 2)
  await delay(30)
  assert.equal(env.submitted.length, 2)
  assert.deepEqual(env.submitted.sort(), ['乙的问题', '甲的问题'].sort())
  const byUser = Object.fromEntries(sock.sent.map((a) => [a.params.user_id, a.params.message[0].data.text]))
  assert.equal(byUser[111], '回答给甲')
  assert.equal(byUser[333], '回答给乙')
  assert.equal(sock.sent.length, 2)
  env.bridge.stop()
})

test('图片等非纯文本私聊：不进 CoRead，直接回一句暂不支持', async () => {
  const env = makeBridge()
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.message({ ...privateEvent({ id: 77 }), message: [{ type: 'image', data: { file: 'x.png' } }] })
  await waitFor(() => sock.sent.length >= 1)
  assert.deepEqual(env.submitted, [])
  assert.equal(sock.sent[0].params.user_id, 111, '不支持提示也要发给来消息的人，不能丢 user_id')
  assert.match(sock.sent[0].params.message[0].data.text, /只支持纯文本/)
  env.bridge.stop()
})

test('回答失败：不把内部错误原文发给 QQ；等待超时：提示还在处理而不是说失败', async () => {
  const env = makeBridge({ getReply: () => ({ status: 'failed', content: '⚠️ 内部错误密钥之类的原文' }) })
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.message(privateEvent({ id: 81 }))
  await waitFor(() => sock.sent.length >= 1)
  assert.equal(sock.sent[0].params.message[0].data.text, 'CoRead 这次没能完成回答，请稍后再试。')
  env.bridge.stop()

  const env2 = makeBridge({ config: { waitSeconds: 0.05 }, getReply: () => null })
  env2.bridge.start()
  const sock2 = env2.sockets[0]
  sock2.open()
  sock2.message(privateEvent({ id: 82 }))
  await waitFor(() => sock2.sent.length >= 1)
  assert.match(sock2.sent[0].params.message[0].data.text, /等待超时/)
  env2.bridge.stop()
})

test('运行控制器：设置页可即时开关、保存设置、重启连接；状态里不泄露令牌', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-runtime-'))
  try {
    const configFile = path.join(dir, 'config', 'qq.json')
    const bridges = []
    const makeRuntime = () => new QqRuntime({
      configFile, agentDir: path.join(dir, 'sessions'), log: () => {},
      createBridge: (config) => {
        const b = {
          config, calls: [], state: 'stopped', connected: false, lastError: '', selfId: '',
          start() { this.calls.push('start'); this.state = 'connected'; this.connected = true },
          stop() { this.calls.push('stop'); this.state = 'stopped'; this.connected = false },
          status() { return { state: this.state, connected: this.connected, lastError: this.lastError, selfId: this.selfId } },
        }
        bridges.push(b)
        return b
      },
    })
    const rt = makeRuntime()
    const initial = rt.init()
    assert.equal(initial.enabled, false)
    assert.equal(initial.state, 'stopped')
    assert.equal(bridges.length, 0)
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).enabled, false)

    // 打开开关：保存配置 → 自动建专用对话 → 立即开始连接（不重启 CoRead）
    const on = rt.setEnabled(true)
    assert.equal(on.ok, true)
    assert.equal(on.status.enabled, true)
    assert.equal(on.status.connected, true)
    assert.ok(isFreeKey(on.status.conversationKey))
    assert.equal(bridges.length, 1)
    assert.equal(bridges[0].config.conversationKey, on.status.conversationKey)
    assert.deepEqual(bridges[0].calls, ['start'])
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    assert.equal(saved.enabled, true)
    assert.equal(saved.conversationKey, on.status.conversationKey)

    // 改等待时间：保存并重建连接；改非法地址：拒绝，原配置和现连接不被破坏
    const patched = rt.updateSettings({ waitSeconds: 60, accessToken: 'top-secret-token' })
    assert.equal(patched.ok, true)
    assert.equal(patched.status.waitSeconds, 60)
    assert.equal(patched.status.hasAccessToken, true)
    assert.ok(!JSON.stringify(patched.status).includes('top-secret-token'))
    assert.equal(bridges.length, 2)
    assert.equal(bridges[0].calls.includes('stop'), true)
    const rejected = rt.updateSettings({ wsUrl: 'ws://192.168.1.9:3001' })
    assert.equal(rejected.ok, false)
    assert.match(rejected.error, /本机/)
    assert.equal(bridges.length, 2, '非法地址不应重启连接')
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).wsUrl, 'ws://127.0.0.1:3001')

    // 关闭开关：立即停连，配置保留 conversationKey 以便下次复用
    const off = rt.setEnabled(false)
    assert.equal(off.ok, true)
    assert.equal(off.status.enabled, false)
    assert.equal(off.status.state, 'stopped')
    assert.equal(bridges[1].calls.includes('stop'), true)
    const savedOff = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    assert.equal(savedOff.enabled, false)
    assert.equal(savedOff.conversationKey, on.status.conversationKey)

    // 下次 CoRead 启动读到 enabled=true：自动恢复并复用同一场 QQ 对话，不会再新建一场
    const on2 = rt.setEnabled(true)
    assert.equal(on2.status.conversationKey, on.status.conversationKey)
    const rt2 = makeRuntime()
    const afterRestart = rt2.init()
    assert.equal(afterRestart.enabled, true)
    assert.equal(afterRestart.conversationKey, on.status.conversationKey)
    assert.equal(readRegistry(path.join(dir, 'sessions')).conversations.length, 1)
    rt2.stop()
    rt.stop()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('登录后立即催重连：跳过剩余退避间隔；已有连接尝试或已连上时不重复新建连接', () => {
  const sockets = []
  const b = new QqBridge({
    config: normalizeQqConfig({ enabled: true }), log: () => {},
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s },
    reconnectDelaysMs: [10000],
  })
  try {
    b.start()
    assert.equal(sockets.length, 1)
    sockets[0].close()
    assert.equal(b.status().state, 'connecting', '断线后退避等待中')
    assert.equal(b.nudgeReconnect(), true, '登录成功不必空等 10 秒')
    assert.equal(sockets.length, 2, '立刻创建新的连接尝试')
    assert.equal(b.nudgeReconnect(), false, '已有 socket 在尝试连接时不再叠一个')
    assert.equal(sockets.length, 2)
    sockets[1].open()
    assert.equal(b.status().connected, true)
    assert.equal(b.nudgeReconnect(), false, '已经连上不重连')
    assert.equal(sockets.length, 2)
  } finally { b.stop() }
})

test('主动发文字返回 QQ 消息编号：推荐卡编号可用于引用回复定位', async () => {
  const sockets = []
  const b = new QqBridge({
    config: normalizeQqConfig({ enabled: true }), log: () => {},
    createSocket: (url) => { const s = new FakeSocket(url); sockets.push(s); return s },
  })
  try {
    b.start()
    const sock = sockets[0]
    sock.open()
    sock.ackData = { message_id: 987654321 }
    const ids = await b.sendPrivateText(111, '【视频推荐】《示例》')
    assert.deepEqual(ids, ['987654321'])
  } finally { b.stop() }
})

test('绑定账号的「深读」指令：在提交自由对话前拦截并回执；不匹配或不归本人时仍走原聊天', async () => {
  const seen = []
  const env = makeBridge({
    submitQuestion: async (text) => { env.submitted.push(text); return 7 },
    interceptText: async (userId, text, meta) => {
      const replyId = (meta && meta.replyId) || ''
      seen.push({ userId, text, replyId })
      if (String(userId) !== '111') return null
      if (text === '深读') return { handled: true, reply: '已开始深度带读《示例视频》。' }
      if (text === '深读 88') return { handled: true, reply: '没有找到编号为 88 的待深读视频。' }
      if (text === '深度带读' && replyId === '9001') return { handled: true, reply: '已开始深度带读《被引用的视频》。' }
      return null
    },
  })
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.message(privateEvent({ id: 601, text: '深读' }))
  await waitFor(() => sock.sent.length >= 1)
  await delay(20)
  assert.deepEqual(seen, [{ userId: 111, text: '深读', replyId: '' }])
  assert.deepEqual(env.submitted, [], '被指令接走后不能再写进自由对话')
  assert.equal(sock.sent[0].params.message[0].data.text, '已开始深度带读《示例视频》。')
  sock.message({ ...privateEvent({ id: 602, text: '深度带读' }), message: [{ type: 'reply', data: { id: '9001' } }, { type: 'text', data: { text: '深度带读' } }] })
  await waitFor(() => sock.sent.length >= 2)
  assert.equal(sock.sent[1].params.message[0].data.text, '已开始深度带读《被引用的视频》。')
  sock.message(privateEvent({ id: 603, text: '帮我读一下这篇' }))
  await waitFor(() => env.submitted.includes('帮我读一下这篇'))
  sock.message(privateEvent({ id: 604, userId: 333, text: '深读' }))
  await waitFor(() => env.submitted.includes('深读'))
  await delay(20)
  assert.deepEqual(env.submitted, ['帮我读一下这篇', '深读'])
  assert.deepEqual(seen, [
    { userId: 111, text: '深读', replyId: '' },
    { userId: 111, text: '深度带读', replyId: '9001' },
    { userId: 111, text: '帮我读一下这篇', replyId: '' },
    { userId: 333, text: '深读', replyId: '' },
  ])
  env.bridge.stop()
})

test('普通聊天引用但取不到被引用原文：告诉用户只按新话回答，不丢掉这次提问', async () => {
  const env = makeBridge()
  env.bridge.start()
  const sock = env.sockets[0]
  sock.open()
  sock.autoAck = false
  sock.message({ ...privateEvent({ id: 711, text: '普通问题' }), message: [{ type: 'reply', data: { id: '998' } }, { type: 'text', data: { text: '普通问题' } }] })
  await waitFor(() => sock.sent.some((a) => a.action === 'get_msg'))
  const getAction = sock.sent.find((a) => a.action === 'get_msg')
  sock.autoAck = true
  sock.message({ status: 'failed', retcode: 1200, echo: getAction.echo, message: '消息已过期' })
  await waitFor(() => env.submitted.includes('普通问题'))
  const notice = sock.sent.find((a) => a.action === 'send_private_msg' && a.params.message[0].data.text.includes('被引用的那条消息暂时读取不到'))
  assert.ok(notice, '要明确告诉用户这次没有带上引用内容')
  assert.deepEqual(env.submitted, ['普通问题'], '取不到引用仍按用户新打的话继续提问')
  env.bridge.stop()
})
