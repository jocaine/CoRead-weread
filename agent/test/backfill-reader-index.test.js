import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  OpenCodeApiError,
  backfillReaderIndex,
  collectNodeExcerpts,
  createOpenCodeCallLLM,
  deriveNodeMaterials,
  readOpenCodeToken,
} from '../scripts/backfill-reader-index.mjs'
import { readReaderIndex } from '../lib/reader-index.js'

const validJson = (text, quote = '问题') => JSON.stringify({
  interests: [{ text, source: 'user', certainty: 'direct', evidence: [{ kind: 'question', ref: '1', quote }] }],
})

function verificationReply(prompt) {
  const batch = JSON.parse(prompt.trim().split('\n').at(-1))
  return batch.map(({ id }) => JSON.stringify({ id, verdict: 'supported', reason: '有原文支持', repairedText: '' })).join('\n')
}

test('只收拢已有节点的问答原文，空片段不送模型', () => {
  assert.deepEqual(collectNodeExcerpts({
    discussions: [
      { excerpts: [{ q: '问题一', a: '回答一' }] },
      { excerpts: [{ q: '', a: '' }, { q: '问题二', a: '' }] },
    ],
  }), [{ q: '问题一', a: '回答一' }, { q: '问题二', a: '' }])
  assert.deepEqual(collectNodeExcerpts({}), [])
})

test('模型输出被截断时提高输出上限再试，不把半截结果写进材料', async () => {
  const seen = []
  let calls = 0
  const result = await deriveNodeMaterials({
    id: 'n_a', discussions: [{ excerpts: [{ q: '我关心什么', a: '你关心这个' }] }],
  }, {
    maxTokens: 1024,
    attempts: 3,
    baseDelayMs: 1,
    callLLM: async (prompt, limit) => {
      if (prompt.includes('读者库的证据复核员')) return verificationReply(prompt)
      seen.push(limit)
      calls++
      if (calls === 1) throw new OpenCodeApiError('输出到上限', { code: 'truncated' })
      return validJson('用户关心这个问题', '我关心什么')
    },
  })
  assert.deepEqual(seen, [1024, 2048])
  assert.equal(result.calls, 2)
  assert.equal(result.aspects.interests[0].text, '用户关心这个问题')
  assert.deepEqual(result.aspects.values, [])
})

test('模型返回坏 JSON 会重试，连续坏输出则失败而不是当成空方面', async () => {
  let calls = 0
  const recovered = await deriveNodeMaterials({
    id: 'n_a', discussions: [{ excerpts: [{ q: '问题', a: '回答' }] }],
  }, {
    attempts: 3,
    baseDelayMs: 1,
    callLLM: async prompt => {
      if (prompt.includes('读者库的证据复核员')) return verificationReply(prompt)
      return ++calls === 1 ? '这不是 JSON' : validJson('用户关心这个问题')
    },
  })
  assert.equal(calls, 2)
  assert.equal(recovered.calls, 2)
  await assert.rejects(() => deriveNodeMaterials({
    id: 'n_a', discussions: [{ excerpts: [{ q: '问题', a: '回答' }] }],
  }, { attempts: 2, baseDelayMs: 1, callLLM: async () => '仍不是 JSON' }), /不是 JSON/)
})

test('令牌只从本机登录态读取，不打印到日志', () => {
  assert.equal(readOpenCodeToken({ env: { OPENCODE_CONSOLE_TOKEN: 'explicit-token' }, spawn: () => { throw new Error('不应启动') } }), 'explicit-token')
  const token = readOpenCodeToken({
    env: {}, cli: 'fake-opencode',
    spawn: (cli, args) => {
      assert.equal(cli, 'fake-opencode')
      assert.deepEqual(args, ['token', '--json'])
      return { status: 0, stdout: '{"access_token":"from-cli"}' }
    },
  })
  assert.equal(token, 'from-cli')
  assert.throws(() => readOpenCodeToken({ env: {}, spawn: () => ({ status: 1, stderr: '未登录' }) }), /令牌命令失败/)
})

test('OpenCode 请求带本机令牌与独立会话号，返回正文时只取 text 块', async () => {
  let request
  const callLLM = createOpenCodeCallLLM({
    sessionId: 'session-1',
    tokenSource: { get: async () => 'local-token', invalidate: () => {} },
    fetchImpl: async (url, init) => {
      request = { url, init }
      return new Response(JSON.stringify({
        content: [{ type: 'thinking', thinking: '内部推理' }, { type: 'text', text: '{"ok":true}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 3 },
      }), { status: 200 })
    },
  })
  const text = await callLLM('测试提示词', 512)
  assert.equal(text, '{"ok":true}')
  assert.equal(request.url, 'https://opencode.ai/inference/anthropic/v1/messages')
  assert.equal(request.init.headers['x-api-key'], 'local-token')
  assert.equal(request.init.headers['x-opencode-session'], 'session-1')
  assert.equal(request.init.headers['x-opencode-plugin'], 'opencode-console/0.1.18')
  const body = JSON.parse(request.init.body)
  assert.equal(body.model, 'opencode-go/glm-5.3')
  assert.equal(body.thinking.type, 'disabled')
  assert.equal(body.max_tokens, 512)
})

test('回填逐节点落盘，单节点失败不写坏数据，重跑跳过已完成节点并备份旧索引', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-backfill-'))
  try {
    const graphFile = path.join(dir, 'graph.json')
    const indexFile = path.join(dir, 'reader-index.json')
    const backupDir = path.join(dir, 'backups')
    const node = (id, closedAt, q) => ({ id, closedAt, discussions: [{ excerpts: [{ q, a: `回答${id}` }] }] })
    fs.writeFileSync(graphFile, JSON.stringify({ nodes: [
      node('n_a', 101, '问题A'), node('n_b', 102, 'FAIL 问题B'), node('n_c', 103, '问题C'),
    ], edges: [] }))

    const first = await backfillReaderIndex({
      graphFile, indexFile, backupDir, apply: true, concurrency: 2, attempts: 1,
      callLLM: async prompt => {
        if (prompt.includes('读者库的证据复核员')) return verificationReply(prompt)
        if (prompt.includes('FAIL')) throw new OpenCodeApiError('余额不足', { status: 402, retryable: false })
        return validJson('用户关心这个问题')
      },
    })
    assert.equal(first.succeeded, 2)
    assert.equal(first.failed, 1)
    assert.equal(first.done, false)
    assert.deepEqual(first.failedNodes.map(item => item.nodeId), ['n_b'])
    assert.equal(first.usage.input, 0)
    const partial = readReaderIndex(indexFile)
    assert.deepEqual(partial.nodes.map(item => item.nodeId), ['n_a', 'n_c'])
    assert.deepEqual(partial.nodes.map(item => item.closedAt), [101, 103])
    assert.equal(partial.nodes[0].aspects.values.length, 0)

    const second = await backfillReaderIndex({
      graphFile, indexFile, backupDir, apply: true, concurrency: 2, attempts: 1,
      callLLM: async prompt => prompt.includes('读者库的证据复核员') ? verificationReply(prompt) : validJson('用户后来补充的材料'),
    })
    assert.equal(second.existing, 2)
    assert.equal(second.pending, 1)
    assert.equal(second.succeeded, 1)
    assert.equal(second.done, true)
    assert.ok(second.backup && fs.existsSync(second.backup))
    assert.deepEqual(readReaderIndex(second.backup).nodes.map(item => item.nodeId), ['n_a', 'n_c'])
    const complete = readReaderIndex(indexFile)
    assert.deepEqual(complete.nodes.map(item => item.nodeId).sort(), ['n_a', 'n_b', 'n_c'])
    assert.equal(complete.nodes.find(item => item.nodeId === 'n_b').aspects.interests[0].text, '用户后来补充的材料')

    const force = await backfillReaderIndex({
      graphFile, indexFile, backupDir, apply: true, concurrency: 2, attempts: 1, force: true,
      callLLM: async prompt => prompt.includes('读者库的证据复核员') ? verificationReply(prompt) : validJson('全部重做'),
    })
    assert.equal(force.pending, 3)
    assert.equal(force.succeeded, 3)
    assert.ok(readReaderIndex(indexFile).nodes.every(item => item.aspects.interests[0].text === '全部重做'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('核对模式不调用模型也不创建索引文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-backfill-check-'))
  try {
    const graphFile = path.join(dir, 'graph.json')
    const indexFile = path.join(dir, 'reader-index.json')
    fs.writeFileSync(graphFile, JSON.stringify({ nodes: [{ id: 'n_a', discussions: [{ excerpts: [{ q: '问题', a: '回答' }] }] }] }))
    const result = await backfillReaderIndex({
      graphFile, indexFile, apply: false,
      callLLM: async () => { throw new Error('核对模式不应调用模型') },
    })
    assert.equal(result.pending, 1)
    assert.deepEqual(result.nodeIds, ['n_a'])
    assert.equal(fs.existsSync(indexFile), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('九个方面都为空也算完成过的节点，重跑不再调用模型', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reader-backfill-empty-'))
  try {
    const graphFile = path.join(dir, 'graph.json')
    const indexFile = path.join(dir, 'reader-index.json')
    const backupDir = path.join(dir, 'backups')
    fs.writeFileSync(graphFile, JSON.stringify({ nodes: [{ id: 'n_a', discussions: [{ excerpts: [{ q: '问题', a: '回答' }] }] }] }))
    const first = await backfillReaderIndex({ graphFile, indexFile, backupDir, apply: true, callLLM: async () => '{}' })
    assert.equal(first.succeeded, 1)
    assert.equal(first.entries, 0)
    assert.equal(readReaderIndex(indexFile).nodes.length, 1)
    const second = await backfillReaderIndex({
      graphFile, indexFile, backupDir, apply: true,
      callLLM: async () => { throw new Error('已完成的空节点不应再次调用模型') },
    })
    assert.equal(second.existing, 1)
    assert.equal(second.pending, 0)
    assert.equal(second.backup, undefined)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
