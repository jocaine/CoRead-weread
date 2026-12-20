import assert from 'node:assert/strict'
import test from 'node:test'
import { probeQuotaReady } from '../lib/quota-probe.js'

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

test('DeepSeek：查余额接口 is_available=true → 恢复；不消耗对话额度', async () => {
  const calls = []
  const r = await probeQuotaReady({
    apiBase: 'https://api.deepseek.com/', apiKey: 'sk-test', model: 'deepseek-chat',
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return jsonResponse(200, { is_available: true }) },
  })
  assert.equal(r.ready, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/user/balance')
  assert.equal(calls[0].opts.method, 'GET')
})

test('DeepSeek：is_available=false → 未恢复，且不发对话请求', async () => {
  const calls = []
  const r = await probeQuotaReady({
    apiBase: 'https://api.deepseek.com', apiKey: 'sk-test', model: 'deepseek-chat',
    fetchImpl: async (url, opts) => { calls.push(url); return jsonResponse(200, { is_available: false }) },
  })
  assert.equal(r.ready, false)
  assert.deepEqual(calls, ['https://api.deepseek.com/user/balance'])
})

test('DeepSeek：余额接口不认识（非 200 / 非 JSON）→ 退回 max_tokens=1 的最小对话请求', async () => {
  const calls = []
  const r = await probeQuotaReady({
    apiBase: 'https://api.deepseek.com', apiKey: 'sk-test', model: 'deepseek-chat',
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts })
      if (url.endsWith('/user/balance')) return { ok: false, status: 404, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({}) }
    },
  })
  assert.equal(r.ready, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, 'https://api.deepseek.com/chat/completions')
  const body = JSON.parse(calls[1].opts.body)
  assert.equal(body.max_tokens, 1)
})

test('其它 OpenAI 兼容服务商：用最小对话请求探测；402 → 未恢复', async () => {
  const calls = []
  const mk = status => async (url, opts) => { calls.push({ url, opts }); return { ok: status === 200, status, json: async () => ({}) } }
  const r1 = await probeQuotaReady({ apiBase: 'https://api.example.com/v1', apiKey: 'k', model: 'm', fetchImpl: mk(200) })
  assert.equal(r1.ready, true)
  const r2 = await probeQuotaReady({ apiBase: 'https://api.example.com/v1', apiKey: 'k', model: 'm', fetchImpl: mk(402) })
  assert.equal(r2.ready, false)
  assert.equal(calls[0].url, 'https://api.example.com/v1/chat/completions')
  assert.equal(calls[0].opts.method, 'POST')
})

test('未配置 key → 不发请求、判未恢复', async () => {
  let called = false
  const r = await probeQuotaReady({ apiBase: 'https://api.deepseek.com', apiKey: '', model: 'm', fetchImpl: async () => { called = true } })
  assert.equal(r.ready, false)
  assert.equal(called, false)
})
