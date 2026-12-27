// 后台翻译请求体/地址单测（2026-12-27 这些函数从共享模块搬回后台后从扩展单测挪来）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeApiBase, chatCompletionsUrl, buildChatBody } from '../lib/translate-wire.js'

test('normalizeApiBase 去掉尾部斜杠与空白', () => {
  assert.equal(normalizeApiBase(' https://api.deepseek.com/v1/ '), 'https://api.deepseek.com/v1')
  assert.equal(normalizeApiBase(undefined), '')
})

test('chatCompletionsUrl 拼出 /chat/completions', () => {
  assert.equal(chatCompletionsUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/chat/completions')
  assert.equal(chatCompletionsUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions')
})

test('buildChatBody 只放 user 消息，图片不会落到 system', () => {
  const body = buildChatBody({ model: 'deepseek-flash', content: [{ type: 'text', text: 'hi' }] })
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.temperature, 0.2)
  assert.equal(body.max_tokens, 8192)
})

test('buildChatBody 默认开 JSON 模式、关思考（2026-11 那个"格式不正确"的两味药）', () => {
  const body = buildChatBody({ model: 'm', content: [] })
  assert.deepEqual(body.response_format, { type: 'json_object' })
  assert.deepEqual(body.thinking, { type: 'disabled' })
  // 关思考会把 max_tokens 全留给答案；额度也可按需指定
  assert.equal(buildChatBody({ model: 'm', content: [], maxTokens: 32 }).max_tokens, 32)
  // 连通性探测那种"不要 JSON"的调用要能单独关掉
  const probe = buildChatBody({ model: 'm', content: [], jsonMode: false, noThinking: false })
  assert.equal(probe.response_format, undefined)
  assert.equal(probe.thinking, undefined)
})

test('buildChatBody 支持单独的 system 消息（文本翻译的规则放这里）', () => {
  const body = buildChatBody({ model: 'm', system: '规则', content: [{ type: 'text', text: 'hi' }] })
  assert.equal(body.messages.length, 2)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[0].content, '规则')
  assert.equal(body.messages[1].role, 'user')
  // 空白 system 视为没给：图片那条路的消息形态必须与改动前逐字一致
  assert.equal(buildChatBody({ model: 'm', system: '   ', content: [] }).messages.length, 1)
})
