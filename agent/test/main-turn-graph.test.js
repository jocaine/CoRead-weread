import test from 'node:test'
import assert from 'node:assert/strict'
import { createMainTurnRun, MAIN_TURN_NODE_IDS } from '../lib/main-turn-graph.js'

function makeDeps(overrides = {}) {
  const calls = []
  let stopped = overrides.stopped ?? false
  const base = {
    async resolveCitations() { calls.push('resolveCitations'); if (overrides.resolveError) throw new Error(overrides.resolveError); return { l3: 'L3', candidates: [1], retrievalQuery: 'q' } },
    isStopped() { calls.push('isStopped'); return typeof stopped === 'function' ? stopped() : stopped },
    discardStopped() { calls.push('discardStopped') },
    reportResolveFailure(error) { calls.push('reportResolveFailure:' + error.message) },
    async prepareTurn(citesR) { calls.push('prepareTurn'); return { preparedFrom: citesR?.l3 || 'none' } },
    async judgeStack(prepared) { calls.push('judgeStack'); return { stack: prepared.preparedFrom } },
    async answer(prepared, stack) {
      calls.push('answer')
      const reply = overrides.reply ?? '好的回答'
      return { reply, fatalError: overrides.fatalError || null, aborted: overrides.aborted === true, sayOpts: { turnUsed: ['A'] } }
    },
    async handleFatal() { calls.push('handleFatal') },
    async markFailed() { calls.push('markFailed') },
    async persistSuccess() { calls.push('persistSuccess') },
  }
  return { deps: { ...base, ...overrides, setStopped(v) { stopped = v } }, calls, setStopped(v) { stopped = v } }
}

test('主对话图：节点齐全，顺序是 查引用 → 准备 → 判栈 → 回答 → 落库', async () => {
  const { deps, calls } = makeDeps()
  const { app, run } = createMainTurnRun(deps)
  const raw = app.getGraph()
  for (const id of MAIN_TURN_NODE_IDS) assert.ok(Object.keys(raw.nodes).includes(id), '缺节点 ' + id)
  const outcome = await run()
  assert.equal(outcome, 'ok')
  assert.deepEqual(calls.filter((c) => c !== 'isStopped'), ['resolveCitations', 'prepareTurn', 'judgeStack', 'answer', 'persistSuccess'])
})

test('主对话图：引用检索失败且未停止 → 写失败提示，后续节点不跑', async () => {
  const { deps, calls } = makeDeps({ resolveError: '检索挂了' })
  const { run } = createMainTurnRun(deps)
  assert.equal(await run(), 'failed')
  assert.ok(calls.includes('reportResolveFailure:检索挂了'))
  assert.ok(!calls.includes('prepareTurn'))
  assert.ok(!calls.includes('answer'))
  assert.ok(!calls.includes('persistSuccess'))
})

test('主对话图：开始时已停止 → 只丢弃，不查引用不回答', async () => {
  const { deps, calls } = makeDeps({ stopped: true })
  const { run } = createMainTurnRun(deps)
  assert.equal(await run(), 'stopped')
  assert.deepEqual(calls.filter((c) => c !== 'isStopped'), ['discardStopped'])
})

test('主对话图：引用检索失败后收到停止 → 按停止丢弃，不写失败提示', async () => {
  let n = 0
  const { deps, calls } = makeDeps({ resolveError: '检索挂了', stopped: () => ++n >= 2 })
  const { run } = createMainTurnRun(deps)
  assert.equal(await run(), 'stopped')
  assert.ok(calls.includes('discardStopped'))
  assert.ok(!calls.some((c) => c.startsWith('reportResolveFailure')))
  assert.ok(!calls.includes('persistSuccess'))
})

test('主对话图：引用检索成功后收到停止 → 不进判栈与回答', async () => {
  let n = 0
  const { deps, calls } = makeDeps({ stopped: () => ++n >= 2 })
  const { run } = createMainTurnRun(deps)
  assert.equal(await run(), 'stopped')
  assert.ok(calls.includes('discardStopped'))
  assert.ok(!calls.includes('judgeStack'))
  assert.ok(!calls.includes('answer'))
})

test('主对话图：致命错误 / 普通失败 / 停止回复分别走不同收尾', async () => {
  let t = makeDeps({ reply: '⚠️ 额度用完了', fatalError: { status: 402 } })
  assert.equal(await createMainTurnRun(t.deps).run(), 'fatal')
  assert.ok(t.calls.includes('handleFatal'))
  assert.ok(!t.calls.includes('markFailed'))
  assert.ok(!t.calls.includes('persistSuccess'))

  t = makeDeps({ reply: '⚠️ 网络失败' })
  assert.equal(await createMainTurnRun(t.deps).run(), 'failed')
  assert.ok(t.calls.includes('markFailed'))
  assert.ok(!t.calls.includes('handleFatal'))
  assert.ok(!t.calls.includes('persistSuccess'))

  t = makeDeps({ reply: 'x', aborted: true })
  assert.equal(await createMainTurnRun(t.deps).run(), 'stopped')
  assert.ok(t.calls.includes('discardStopped'))
  assert.ok(!t.calls.includes('markFailed'))
  assert.ok(!t.calls.includes('persistSuccess'))
})

test('主对话图：状态由本轮运行独有，两次运行不串账', async () => {
  const seen = []
  const make = (tag) => makeDeps({
    async prepareTurn() { return { tag } },
    async judgeStack(prepared) { return { got: prepared.tag } },
    async answer(prepared, stack) { seen.push(tag + ':' + stack.got); return { reply: 'ok' } },
  })
  const a = make('甲'), b = make('乙')
  const [ra, rb] = await Promise.all([createMainTurnRun(a.deps).run(), createMainTurnRun(b.deps).run()])
  assert.equal(ra, 'ok'); assert.equal(rb, 'ok')
  assert.deepEqual(seen.sort(), ['乙:乙', '甲:甲'])
})


test('接线：普通问答默认进主对话图，命令仍留在 processMessage 旧处理器', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const src = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  assert.match(src, /import \{ createMainTurnRun \} from '\.\/lib\/main-turn-graph\.js'/)
  assert.match(src, /if \(mainEngineWanted\(\)\) return processMessageGraph\(msg, key, fixedReading, onFirstText\)/)
  assert.match(src, /const turn = createMainTurnRun\(\{/)
  assert.match(src, /processMessageGraph\(msg, key, fixedReading, onFirstText\)/)
  // 命令处理器仍在旧入口里（图版从普通问答开始接管）
  assert.match(src, /command === '\/归档视频对话'/)
  assert.match(src, /if \(command === '\/归档' \|\| command === '\/自动整理自由对话'\)/)
  const paths = fs.readFileSync(path.join(root, 'agent', 'lib', 'paths.js'), 'utf8')
  assert.match(paths, /MAIN_ENGINE_FILE = path\.join\(CONFIG_DIR, 'main-engine'\)/)
  // 旧路径保留可回退：mainEngineWanted 显式 legacy/old/off 时返回 false
  assert.match(src, /return raw !== 'legacy' && raw !== 'old' && raw !== 'off'/)
})
