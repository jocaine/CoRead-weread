import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StateGraph, Annotation, START, END } from '@langchain/langgraph'
import {
  resolveLangSmithConfig, parseSseForTrace, outputsFromJsonResponse, normalizeUsage,
  providerOfModel, createLangSmithTracer, installLangSmithTracing, uninstallLangSmithTracingForTests,
} from '../lib/langsmith-trace.js'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: 'http://127.0.0.1:' + srv.address().port }))
  })
}
async function stopServer(srv) { srv.closeAllConnections?.(); await new Promise(r => srv.close(r)) }

function collectLangSmithRequests(reqs) {
  const bodies = reqs.filter(r => r.method === 'POST').map(r => r.body)
  const parts = new Map()
  for (const body of bodies) {
    for (const m of body.matchAll(/Content-Disposition: form-data; name="([^"]+)"\r?\nContent-Type: application\/json; length=\d+\r?\n\r?\n([\s\S]*?)\r?\n------/g)) {
      parts.set(m[1], m[2])
    }
  }
  return { bodies, parts }
}

function runObjects(parts) {
  const out = []
  for (const [name, data] of parts) {
    const m = name.match(/^post\.([0-9a-f-]+)$/)
    if (!m) continue
    let run; try { run = JSON.parse(data) } catch { continue }
    run._inputs = (() => { try { return JSON.parse(parts.get('post.' + m[1] + '.inputs') || 'null') } catch { return null } })()
    run._outputs = (() => { try { return JSON.parse(parts.get('post.' + m[1] + '.outputs') || 'null') } catch { return null } })()
    run._extra = (() => { try { return JSON.parse(parts.get('post.' + m[1] + '.extra') || 'null') } catch { return null } })()
    out.push(run)
  }
  return out
}

function mockLangSmith() {
  const reqs = []
  let srv, url
  return startServer((req, res) => {
    let body = ''
    req.on('data', c => body += c)
    req.on('end', () => {
      reqs.push({ method: req.method, url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: '00000000-0000-0000-0000-000000000000' }))
    })
  }).then((s) => { srv = s.srv; url = s.url; return { srv, url, reqs } })
}

function mockLlm() {
  return startServer((req, res) => {
    let body = ''
    req.on('data', c => body += c)
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}') } catch {}
      if (j.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想一下' }, index: 0 }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '你好' }, index: 0 }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '世界' }, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15, prompt_cache_hit_tokens: 3 } }) + '\n\n')
        res.end('data: [DONE]\n\n')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '非流式回答' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } }))
      }
    })
  })
}

test('LangSmith 配置：默认关闭；显式 true 且给 key 才启用；进程环境优先于 env 文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-ls-'))
  const file = path.join(dir, 'env')
  try {
    fs.writeFileSync(file, 'LANGSMITH_TRACING=true\nLANGSMITH_API_KEY=file-key\nLANGSMITH_PROJECT=from-file\n', 'utf8')
    const off = resolveLangSmithConfig({}, file)
    assert.equal(off.enabled, true)
    assert.equal(off.project, 'from-file')
    assert.equal(off.apiKey, 'file-key')
    assert.equal(resolveLangSmithConfig({ LANGSMITH_TRACING: 'false', LANGSMITH_API_KEY: 'k' }, file).enabled, false)
    const missing = resolveLangSmithConfig({ LANGSMITH_TRACING: 'true' }, path.join(dir, 'missing'))
    assert.equal(missing.requested, true)
    assert.equal(missing.enabled, false)
    assert.equal(missing.reason, 'missing-key')
    const fromProc = resolveLangSmithConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'proc-key', LANGSMITH_PROJECT: 'proc-proj', LANGSMITH_ENDPOINT: 'http://127.0.0.1:9' }, file)
    assert.equal(fromProc.enabled, true)
    assert.equal(fromProc.apiKey, 'proc-key')
    assert.equal(fromProc.project, 'proc-proj')
    assert.equal(fromProc.endpoint, 'http://127.0.0.1:9')
    assert.equal(resolveLangSmithConfig({}, path.join(dir, 'missing')).requested, false)
    const agent = resolveLangSmithConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k', LANGSMITH_AGENT_ID: 'coread', LANGSMITH_AGENT_ENVIRONMENT: 'LOCAL', LANGSMITH_PROJECT: 'should-be-ignored' }, path.join(dir, 'missing'))
    assert.equal(agent.enabled, true)
    assert.equal(agent.addressing, 'agent')
    assert.equal(agent.agentId, 'coread')
    assert.equal(agent.agentEnvironment, 'local')
    assert.equal(agent.project, '', 'Agent 寻址不能同时带项目名')
    const partial = resolveLangSmithConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k', LANGSMITH_AGENT_ID: 'coread' }, path.join(dir, 'missing'))
    assert.equal(partial.enabled, false)
    assert.equal(partial.reason, 'incomplete-agent')
    const badEnv = resolveLangSmithConfig({ LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'k', LANGSMITH_AGENT_ID: 'coread', LANGSMITH_AGENT_ENVIRONMENT: 'qa' }, path.join(dir, 'missing'))
    assert.equal(badEnv.enabled, false)
    assert.equal(badEnv.reason, 'invalid-agent-environment')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('流式/非流式输出整理：重建正文、思考、usage，并给出模型厂商标识', () => {
  assert.deepEqual(providerOfModel('deepseek-chat'), 'deepseek')
  assert.deepEqual(providerOfModel('claude-sonnet'), 'anthropic')
  assert.equal(providerOfModel('unknown-model'), 'custom')
  assert.deepEqual(normalizeUsage({ prompt_tokens: 8, completion_tokens: 3, prompt_cache_hit_tokens: 2 }), { input_tokens: 8, output_tokens: 3, total_tokens: 11, input_token_details: { cache_read: 2 } })
  const json = outputsFromJsonResponse(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '答' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }))
  assert.equal(json.outputs.messages[0].content, '答')
  assert.equal(json.outputs.usage_metadata.total_tokens, 4)
  const sse = 'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想' } }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [{ delta: { content: '你' } }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] }) + '\n\n'
    + 'data: ' + JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n' + 'data: [DONE]\n\n'
  const out = parseSseForTrace(sse)
  assert.equal(out.messages[0].content, '你好')
  assert.equal(out.messages[0].reasoning_content, '想')
  assert.equal(out.usage_metadata.total_tokens, 7)
  assert.equal(out.finish_reason, 'stop')
})

test('端到端：真实 fetch 包一层后，非流式和 SSE 流式都按 LLM run 上报完整提示词、返回和用量', async () => {
  const ls = await mockLangSmith(); const llm = await mockLlm()
  try {
    const tracer = createLangSmithTracer({ apiKey: 'test-key', addressing: 'agent', agentId: 'coread', agentEnvironment: 'local', endpoint: ls.url })
    let r = await tracer.wrappedFetch(llm.url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'system', content: '系统提示' }, { role: 'user', content: '问题' }], max_tokens: 100 }) })
    assert.equal((await r.json()).choices[0].message.content, '非流式回答')
    r = await tracer.wrappedFetch(llm.url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: '流式问题' }], stream: true }) })
    const sseRaw = await r.text()
    assert.match(sseRaw, /你好/)
    await tracer.waitForIdle(); await sleep(800)
    const { bodies, parts } = collectLangSmithRequests(ls.reqs)
    assert.ok(bodies.length >= 1, '应当向 LangSmith 发过请求')
    const runs = runObjects(parts)
    assert.equal(runs.length, 2, '两次模型调用各一条 run')
    const flat = runs.find(x => x._inputs?.messages?.[0]?.content === '系统提示')
    assert.ok(flat, '非流式 run 要带完整 system + user')
    assert.equal(flat.name, '模型调用 · deepseek-flash')
    assert.equal(flat.run_type, 'llm')
    assert.equal(flat.address, 'lrn:agents/coread/environments/local')
    assert.equal(flat.session_name, undefined)
    assert.equal(flat._inputs.messages[1].content, '问题')
    assert.equal(flat._outputs.messages[0].content, '非流式回答')
    assert.equal(flat._outputs.usage_metadata.total_tokens, 11)
    assert.equal(flat._extra.metadata.ls_provider, 'deepseek')
    assert.equal(flat._extra.metadata.ls_model_name, 'deepseek-flash')
    assert.equal(flat._extra.metadata.coread_max_tokens, 100)
    const streamed = runs.find(x => x._inputs?.messages?.[0]?.content === '流式问题')
    assert.ok(streamed, '流式 run 要带原始提示词')
    assert.equal(streamed.name, '流式模型调用 · deepseek-flash')
    assert.equal(streamed._outputs.messages[0].content, '你好世界')
    assert.equal(streamed._outputs.messages[0].reasoning_content, '想一下')
    assert.equal(streamed._outputs.usage_metadata.input_token_details.cache_read, 3)
    assert.ok(!bodies.join('\n').includes('test-key'), '请求体不能把 API Key 带出去')
  } finally { await stopServer(llm.srv); await stopServer(ls.srv) }
})

test('和 LangGraph 自动追踪联动：模型 run 挂在当前节点下面，整条 trace 有图节点层级', async () => {
  const ls = await mockLangSmith(); const llm = await mockLlm()
  try {
    const installed = installLangSmithTracing({ env: { LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'test-key', LANGSMITH_AGENT_ID: 'coread', LANGSMITH_AGENT_ENVIRONMENT: 'local', LANGSMITH_PROJECT: 'ignored-project', LANGSMITH_ENDPOINT: ls.url }, envFile: '' })
    assert.equal(installed.enabled, true)
    assert.equal(installed.addressing, 'agent')
    const State = Annotation.Root({ out: Annotation() })
    const graph = new StateGraph(State)
      .addNode('节点甲', async () => {
        const r = await fetch(llm.url + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: '节点里的问题' }] }) })
        const j = await r.json(); return { out: j.choices[0].message.content }
      })
      .addEdge(START, '节点甲').addEdge('节点甲', END).compile()
    assert.deepEqual(await graph.invoke({ out: '' }), { out: '非流式回答' })
    await sleep(2500)
    const { parts } = collectLangSmithRequests(ls.reqs)
    const runs = runObjects(parts)
    const llmRun = runs.find(x => x.run_type === 'llm')
    const nodeRun = runs.find(x => x.name === '节点甲')
    assert.ok(llmRun, '记录中应有模型 run')
    assert.ok(nodeRun, 'LangGraph 自动追踪应产生节点 run')
    assert.ok(llmRun.parent_run_id, '模型 run 必须挂在父 run 下')
    assert.equal(llmRun.parent_run_id, nodeRun.id, '模型的父 run 应是对应节点')
    assert.equal(llmRun.trace_id, nodeRun.trace_id)
    assert.equal(llmRun._inputs.messages[0].content, '节点里的问题')
    assert.equal(llmRun._outputs.messages[0].content, '非流式回答')
  } finally { uninstallLangSmithTracingForTests(); await stopServer(llm.srv); await stopServer(ls.srv) }
})

test('缺少 API Key 时 install 只返回未启用，不会包全局 fetch', async () => {
  const before = globalThis.fetch
  const st = installLangSmithTracing({ env: { LANGSMITH_TRACING: 'true' }, envFile: '' })
  assert.equal(st.enabled, false)
  assert.equal(st.requested, true)
  assert.equal(st.reason, 'missing-key')
  assert.equal(globalThis.fetch, before)
  uninstallLangSmithTracingForTests()
})
