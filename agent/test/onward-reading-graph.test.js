import test from 'node:test'
import assert from 'node:assert/strict'
import { runOnwardReading as runOnwardReadingOld } from '../lib/onward-reading.js'
import { createOnwardReadingRun, ONWARD_GRAPH_NODE_IDS } from '../lib/onward-reading-graph.js'

/** 普通文字交代自动包成旧测试惯用的 judgment 片段；测原始 handoff JSON 时传 raw。 */
function wrapPlainSummary(complete) {
  return async args => {
    const result = await complete(args)
    return args.kind === '自主代读交代' && result && !String(result).trim().startsWith('{')
      ? JSON.stringify({ parts: [{ text: result, kind: 'judgment', sourceIds: [] }] }) : result
  }
}

async function drain(gen) {
  const chunks = []
  let r = await gen.next()
  while (!r.done) { chunks.push(r.value); r = await gen.next() }
  return { chunks, value: r.value }
}

function captureComplete(calls, impl) {
  return async args => {
    calls.push(JSON.parse(JSON.stringify(args)))
    return impl(args)
  }
}

/** 同一份场景分别喂旧版与图版，各自拿一套独立的数组/动作队列，返回两边的全部外部痕迹。 */
async function runPair(makeOptions, { raw = false } = {}) {
  const out = {}
  for (const kind of ['old', 'new']) {
    const calls = [], progress = [], events = []
    const options = makeOptions({ calls, progress, events })
    const base = { ...options, complete: raw ? options.complete : wrapPlainSummary(options.complete) }
    let result, error = null
    try {
      const gen = kind === 'old' ? runOnwardReadingOld(base) : createOnwardReadingRun(base).run()
      result = await drain(gen)
    } catch (e) { error = e }
    out[kind] = { result, error, calls, progress, events }
  }
  return out
}

const normProgress = list => list.map(({ runId, startedAt, ...rest }) => rest)
const normEvents = list => list.map(e => e.type === 'guided-reading'
  ? { ...e, meta: { ...e.meta, runId: '<runId>' } } : e)

function comparable(side) {
  return {
    chunks: side.result?.chunks, value: side.result?.value, calls: side.calls,
    progress: normProgress(side.progress), events: normEvents(side.events),
  }
}

function assertSameBehavior(pair, { events = true } = {}) {
  assert.equal(pair.old.error?.message, pair.new.error?.message, '错误信息一致')
  const a = comparable(pair.old)
  const b = comparable(pair.new)
  if (!events) { delete a.events; delete b.events }
  assert.deepEqual(b, a)
}

test('同书近期问题改变交还视角：两种执行方式都只把当选问题和已读前提交给讲解，原文仍完整', async () => {
  const pair = await runPair(({ calls, events }) => ({
    message: { bookId: 'book', selectedText: '起点' }, request: { input: '' },
    readerQuestions: ['怎么选演员？', '她怎么回应这个提议？'],
    readerProfile: '## 他是谁\n摄影师\n## 他的知识结构\n拆开讲：表决规则\n## 他长期关注的议题\n相机',
    chapterText: () => '前文。起点在会议室。她当场否决了提议。随后离开。',
    complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断'
      ? JSON.stringify({ action: 'stop', at: 2, keep: [1, 2], matched: true, question: 2, reason: '她为什么当场否决？' })
      : JSON.stringify({ parts: [{ text: '大家在开会。', kind: 'covered', sourceIds: [1] }], lead: '接着看她怎样回应提议。' })),
    onEvent: event => events.push(event),
  }), { raw: true })
  assertSameBehavior(pair)
  assert.equal(pair.new.error, null)
  const [judging, writing] = pair.new.calls.map(c => JSON.parse(c.messages[0].content))
  assert.deepEqual(judging.previousQuestions, ['怎么选演员？', '她怎么回应这个提议？'])
  assert.equal(writing.related, '她怎么回应这个提议？')
  assert.equal(writing.matched, true)
  assert.match(pair.new.calls[1].system, /不能添新问题/)
  assert.doesNotMatch(pair.new.calls[1].system, /reason 来自/)
  assert.deepEqual(writing.keep, [1])
  assert.equal(writing.explanationLevel, '拆开讲：表决规则')
  assert.doesNotMatch(JSON.stringify(writing), /演员|否决|摄影师|相机|随后离开/)
  const { handoff, resume } = pair.new.events[0].meta
  assert.equal(resume.selectedText, '她当场否决了提议。')
  assert.deepEqual(handoff.parts.at(-1).sourceIds, [2])
  assert.equal(handoff.units[1].text, resume.selectedText)
  assert.equal(pair.new.result.value, '大家在开会。接着看她怎样回应提议。')
})

test('只指定起读动作的请求不增加新问题，判断用过的理由和原文留在交代之外', async () => {
  const pair = await runPair(({ calls, events }) => ({
    message: { bookId: 'book', selectedText: '起点' },
    request: { input: '我想从她拉开抽屉的那句话开始自己读。' },
    chapterText: () => '起点在楼梯旁。她拉开抽屉。她取出了手稿。',
    complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断'
      ? JSON.stringify({ action: 'stop', at: 2, keep: [], matched: true, reason: '她发现手稿后如何反应？' })
      : JSON.stringify({ parts: [], lead: '就从她拉开抽屉那句看起。' })),
    onEvent: e => events.push(e),
  }), { raw: true })
  assertSameBehavior(pair)
  assert.equal(pair.new.error, null)
  const writing = pair.new.calls[1]
  const data = JSON.parse(writing.messages[0].content)
  assert.equal(data.matched, true)
  assert.equal(data.intent, '我想从她拉开抽屉的那句话开始自己读。')
  assert.deepEqual(data.sourceUnits, [])
  assert.doesNotMatch(JSON.stringify(data), /手稿|反应/)
  assert.match(writing.system, /只指了起点/)
  assert.equal(pair.new.events[0].meta.resume.selectedText, '她拉开抽屉。')
})

test('图结构：准备/首批/判断/三分支/取文/回看/收束/交代/校验/终稿/进度全在真实图里，带回看与续读环', () => {
  const deps = {
    request: {}, message: { bookId: 'book', selectedText: '起点' },
    chapterText: () => '起点。后文。',
    complete: async ({ kind }) => kind === '自主代读判断'
      ? JSON.stringify({ action: 'stop', at: 1, reason: '这里。' }) : '交代。',
  }
  const g = createOnwardReadingRun(deps)
  const graph = g.app.getGraph()
  const ids = Object.keys(graph.nodes)
  for (const id of ONWARD_GRAPH_NODE_IDS) assert.ok(ids.includes(id), '缺少节点 ' + id)
  assert.ok(ONWARD_GRAPH_NODE_IDS.includes('review_window'))
  assert.ok(ONWARD_GRAPH_NODE_IDS.includes('load_next_window'))
  assert.ok(ONWARD_GRAPH_NODE_IDS.includes('wrap_up'))
  const edges = new Set(graph.edges.map(e => e.source + '->' + e.target))
  for (const pair of ['review_window->announce_reading', 'load_next_window->announce_reading', 'stop_action->wrap_up', 'wrap_up->prepare_summary', 'summarize->finalize', 'finalize->notify_done']) {
    assert.ok(edges.has(pair), '缺少边 ' + pair)
  }
})

test('对照：连续前进、回看后交还到前一句——终稿、每次模型入参、事件与旧版完全一致', async () => {
  const chapter = '前文。调查开始。' + '方法。'.repeat(36) + '研究结果。剧透。'
  const pair = await runPair(({ calls, progress, events }) => {
    const actions = [{ action: 'next', note: '仅调查在职者' }, { action: 'review', at: 1 }, { action: 'stop', at: 38, reason: '作者开始解释结果。' }]
    return {
      message: { selectedText: '调查开始', bookId: 'book' }, request: { input: '调查方法略过' },
      chapterText: () => chapter,
      complete: captureComplete(calls, ({ kind, messages }) => {
        const data = JSON.parse(messages[0].content)
        return kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '调查对象限于在职者。'
      }),
      onEvent: e => events.push(e), progress: async p => progress.push(p),
    }
  })
  assert.equal(pair.new.error, null)
  assertSameBehavior(pair)
  const n = pair.new
  assert.equal(n.result.value, '调查对象限于在职者。')
  assert.deepEqual(n.result.chunks, [{ accumulated: '调查对象限于在职者。' }], '最后只 yield 一次累计正文')
  assert.equal(n.calls.length, 4, '三次判断 + 一次交代')
  assert.deepEqual(n.calls.map(c => c.kind), ['自主代读判断', '自主代读判断', '自主代读判断', '自主代读交代'])
  assert.ok(n.calls.every(c => c.maxTokens === 65536 && c.thinking === true && c.contentOnly === true && c.temperature === 0))
  const judgeInputs = n.calls.filter(c => c.kind === '自主代读判断').map(c => JSON.parse(c.messages[0].content))
  assert.deepEqual(judgeInputs.map(p => p.rows[0][0]), [1, 31, 1], '首窗 → 下一窗 → 回看窗口')
  assert.deepEqual(judgeInputs[1].notes, [{ from: 1, to: 30, note: '仅调查在职者' }])
  assert.equal(judgeInputs[2].seen, 39, '回看后 seen 不倒退（起点之后共 39 句）')
  const meta = n.events[0].meta
  assert.equal(meta.scope, 'onward')
  assert.equal(meta.finished, true)
  assert.equal(meta.resume.selectedText, '研究结果。')
  assert.match(meta.coveredSourceText, /调查开始/)
  assert.doesNotMatch(meta.coveredSourceText, /研究结果|剧透|前文/)
  const summary = JSON.parse(n.calls.at(-1).messages[0].content)
  assert.equal(summary.preview, true)
  assert.equal(summary.sourceUnits.length, 37)
  assert.equal(meta.sourceUnits[37].text, '研究结果。')
  assert.ok(!('after' in summary) && !('text' in summary), '交代只传一次编号原文')
})

test('对照：next 到章末收束——补原因、带 judgment 段、handoff 与旧版一致', async () => {
  const chapter = '前文。调查开始。' + '方法。'.repeat(36) + '研究结果。剧透。'
  const pair = await runPair(({ calls, progress, events }) => {
    const actions = [{ action: 'next' }, { action: 'next' }]
    return {
      message: { selectedText: '调查开始', bookId: 'book' }, request: {},
      chapterText: () => chapter,
      complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '交代完了。'),
      onEvent: e => events.push(e), progress: async p => progress.push(p),
    }
  })
  assertSameBehavior(pair)
  const n = pair.new
  assert.match(n.result.value, /交代完了。\n\n这一章到这儿就结束了。/)
  assert.equal(n.calls.filter(c => c.kind === '自主代读判断').length, 2)
  const meta = n.events[0].meta
  assert.equal(meta.resume, '', '到章末不交还，也不留接读句')
  assert.ok(meta.handoff.parts.some(p => p.kind === 'judgment' && p.start === '交代完了。'.length))
})

test('对照：判断正文解析失败会重问一次；两次都无效报错；都保留旧版调用次数与文案', async () => {
  const mk = actions0 => ({ calls, progress, events }) => {
    const actions = [...actions0]
    return {
      message: { selectedText: '调查开始', bookId: 'book' }, request: {},
      chapterText: () => '前文。调查开始。方法。结果。',
      complete: captureComplete(calls, ({ kind }) => {
        if (kind !== '自主代读判断') return '交代。'
        const next = actions.shift()
        return typeof next === 'string' ? next : JSON.stringify(next)
      }),
      onEvent: e => events.push(e), progress: async p => progress.push(p),
    }
  }

  // 第一次“好的，我继续”不是 JSON → 第二次 stop 成功。
  const ok = await runPair(mk(['好的，我继续', { action: 'stop', at: 2, reason: '从结果读。' }]))
  assertSameBehavior(ok)
  assert.deepEqual(ok.new.calls.map(c => c.kind), ['自主代读判断', '自主代读判断', '自主代读交代'])

  // 两次都解析不出 → 无效动作错误，只调用两次判断，不写终稿、不调交代。
  const bad = await runPair(mk(['不是 JSON', '仍然不是 JSON']))
  assert.match(bad.new.error.message, /模型未给出有效阅读位置/)
  assertSameBehavior(bad)
  assert.deepEqual(bad.new.calls.map(c => c.kind), ['自主代读判断', '自主代读判断'])
  assert.equal(bad.new.events.length, 0)

  // 动作有效但编号越界（review/stop 都要求 1..seen）→ 与旧版同样报错。
  const out = await runPair(mk([{ action: 'stop', at: 42, reason: '结束' }]))
  assert.match(out.new.error.message, /有效阅读位置/)
  assertSameBehavior(out)
  const out2 = await runPair(mk([{ action: 'review', at: 0 }]))
  assert.match(out2.new.error.message, /有效阅读位置/)
  assertSameBehavior(out2)
})

test('对照：PDF anchors 的 progress 阶段、回看不重复取页、交还坐标与旧版逐项一致', async () => {
  const make = ({ calls, progress, events }) => {
    const actions = [{ action: 'next', note: '首段方法' }, { action: 'review', at: 1 }, { action: 'stop', at: 2, reason: '从结果开始亲读。' }]
    const readRequests = []
    return {
      request: { anchors: [{ page: 4, start: 17, end: 25 }] },
      message: { bookId: 'rd_abcdef', selectedText: '首段方法' },
      chapterText: () => { throw Error('PDF 不应读取章节缓存') },
      complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '方法只覆盖在职者。'),
      readPage: async position => {
        readRequests.push(position)
        return position.page === 4
          ? { units: [{ text: '首段方法。', anchor: { page: 4, start: 17, end: 80 } }], eof: false, next: { page: 5, offset: 0 } }
          : { units: [{ text: '结果。', anchor: { page: 5, start: 0, end: 20 } }], eof: true, next: null }
      },
      progress: async p => progress.push(p), onEvent: e => events.push(e),
    }
  }
  const pair = await runPair(make)
  assertSameBehavior(pair)
  const states = pair.new.progress
  assert.deepEqual(states.map(s => s.phase), ['reading', 'reading', 'reading', 'reviewing', 'summarizing', 'done'])
  assert.deepEqual(states[0].current, [{ page: 4, start: 17, end: 25 }], '取文前先推起点')
  assert.deepEqual(states[0].passed, [])
  assert.deepEqual(states[1].passed, [])
  assert.equal(states[2].current[0].page, 5)
  assert.equal(states[2].passed[0].page, 4)
  assert.equal(states[3].current[0].page, 4, '回看窗口回到第 4 页')
  assert.equal(states[3].passed[0].page, 4)
  assert.equal(states.at(-1).resume[0].page, 5)
  assert.equal(states.at(-1).passed.length, 1)
  assert.equal(states.at(-1).summary, '方法只覆盖在职者。')
  assert.ok(states.at(-1).handoff, 'done 必须带 handoff')
  assert.equal(new Set(states.map(s => s.runId)).size, 1)
  assert.deepEqual(pair.new.events[0].meta.resume.anchors, [{ page: 5, start: 0, end: 20 }])
})

test('对照：用户停止（错误码）与一般错误都在 finally 通知 stopped/error，且传入上一次已确认范围', async () => {
  const makeBase = (readPage, checkStop) => ({ calls, progress, events }) => ({
    request: { anchors: [{ page: 1, start: 0, end: 3 }] },
    message: { bookId: 'rd_abcdef', selectedText: '前情。' },
    readPage, checkStop,
    complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断' ? JSON.stringify({ action: 'next', note: '前情' }) : '交代。'),
    progress: async p => progress.push(p), onEvent: e => events.push(e),
  })

  const stoppedErr = Object.assign(Error('用户停止'), { code: 'COREAD_USER_STOPPED' })
  const stopped = await runPair(makeBase(async () => { throw stoppedErr }))
  assert.match(stopped.new.error.message, /用户停止/)
  assertSameBehavior(stopped)
  assert.deepEqual(stopped.new.progress.map(s => s.phase), ['reading', 'stopped'])
  assert.deepEqual(stopped.new.progress.at(-1).current, [])
  assert.deepEqual(stopped.new.progress.at(-1).passed, [])

  const failed = await runPair(makeBase(async () => { throw Error('阅读器已关闭') }))
  assert.match(failed.new.error.message, /阅读器已关闭/)
  assertSameBehavior(failed)
  assert.deepEqual(failed.new.progress.map(s => s.phase), ['reading', 'error'])

  // 中途 checkStop：首轮 progress 已经发过 reading，问答前被叫停 → finally stopped，已确认范围保留在 passed。
  const mid = await runPair(({ calls, progress, events }) => {
    let checks = 0
    const stopErr = Object.assign(Error('用户停止'), { code: 'COREAD_USER_STOPPED' })
    return {
      request: { anchors: [{ page: 1, start: 0, end: 3 }] },
      message: { bookId: 'rd_abcdef', selectedText: '前情。' },
      readPage: async p => p.page === 1
        ? { units: [{ text: '前情。', anchor: { page: 1, start: 0, end: 3 } }], next: { page: 2, offset: 0 }, eof: false }
        : { units: [{ text: '转折。', anchor: { page: 2, start: 0, end: 3 } }], next: null, eof: true },
      checkStop: () => { if (++checks === 4) throw stopErr },
      complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断' ? JSON.stringify({ action: 'next', note: '前情' }) : '交代。'),
      progress: async p => progress.push(p), onEvent: e => events.push(e),
    }
  })
  assert.match(mid.new.error.message, /用户停止/)
  assertSameBehavior(mid)
  assert.deepEqual(mid.new.progress.map(s => s.phase), ['reading', 'reading', 'stopped'])

  // 一开始就已经处于停止状态：旧版 try 外 checkStop 直接抛，finally 不通知。
  const immediate = await runPair(makeBase(async () => ({ units: [], eof: true }), () => { throw stoppedErr }))
  assert.match(immediate.new.error.message, /用户停止/)
  assertSameBehavior(immediate)
  assert.equal(immediate.new.progress.length, 0)
})

test('对照：20 轮上限仍在——第 20 次 next 后不取新窗，走“太长了”的默认收束', async () => {
  const chapter = '起点。' + '句。'.repeat(700)
  const pair = await runPair(({ calls, progress, events }) => {
    const actions = Array.from({ length: 20 }, (_, i) => ({ action: 'next', note: '第' + (i + 1) + '窗' }))
    return {
      message: { selectedText: '起点', bookId: 'book' }, request: {},
      chapterText: () => chapter,
      complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '交代完了。'),
      onEvent: e => events.push(e), progress: async p => progress.push(p),
    }
  })
  assert.equal(pair.new.error, null)
  assertSameBehavior(pair, { events: false })
  const n = pair.new
  assert.deepEqual(n.calls.map(c => c.kind), [...Array(20).fill('自主代读判断'), '自主代读交代'])
  assert.equal(n.result.value, '交代完了。\n\n先读到这儿——再往后就太长了。')
  const judges = n.calls.filter(c => c.kind === '自主代读判断').map(c => JSON.parse(c.messages[0].content))
  assert.equal(judges.length, 20)
  assert.equal(judges.at(-1).rows[0][0], 571, '第 20 轮拿到的是第 571..600 句')
  assert.equal(judges.at(-1).seen, 600)
  const meta = n.events[0].meta
  assert.equal(meta.coveredSourceText.split('\n').length, 600)
  assert.equal(meta.resume.selectedText, '句。', '默认收束点停在已确认的下一句')
})

test('对照：交代返回编号映射时，已读/预览分开保存、正文不暴露编号（handoff 与旧版一致）', async () => {
  const pair = await runPair(({ calls, progress, events }) => ({
    message: { bookId: 'book', selectedText: '起点' }, request: {}, chapterText: () => '前文。起点。结果。后文。',
    onEvent: e => events.push(e), progress: async p => progress.push(p),
    complete: captureComplete(calls, ({ kind, messages }) => {
      if (kind === '自主代读判断') return JSON.stringify({ action: 'stop', at: 2, reason: '接着看结果。' })
      const input = JSON.parse(messages[0].content)
      assert.deepEqual(input.sourceUnits.map(u => [u.id, u.kind]), [[1, 'covered']])
      assert.equal(input.preview, true)
      return JSON.stringify({ parts: [
        { text: '前面先交代起点。', kind: 'covered', sourceIds: [1] },
        { text: '这里交给你读。', kind: 'judgment', sourceIds: [] },
        { text: '后面会讲结果。', kind: 'preview', sourceIds: [2, 3] },
      ] })
    }),
  }), { raw: true })
  assertSameBehavior(pair)
  const n = pair.new
  assert.equal(n.result.value, '前面先交代起点。这里交给你读。后面会讲结果。')
  assert.deepEqual(n.calls.map(c => c.kind), ['自主代读判断', '自主代读交代'])
  const meta = n.events[0].meta
  assert.equal(meta.coveredSourceText, '起点。')
  assert.equal(meta.handoff.units[1].text, '结果。')
  assert.equal(meta.handoff.parts[1].kind, 'judgment')
  for (const p of meta.handoff.parts) assert.ok(n.result.value.slice(p.start, p.end))
})

test('对照：交代的编号越界/把预览当已读/缺对应关系都明确失败，不另加模型调用', async () => {
  for (const summary of [
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [999] }] },
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [2] }] },
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [] }] },
    '没有编号的纯文字',
  ]) {
    const pair = await runPair(({ calls, progress, events }) => ({
      message: { bookId: 'book', selectedText: '起点' }, request: {}, chapterText: () => '起点。后文。',
      onEvent: e => events.push(e), progress: async p => progress.push(p),
      complete: captureComplete(calls, ({ kind }) => kind === '自主代读判断'
        ? JSON.stringify({ action: 'stop', at: 2, reason: '交还。' })
        : typeof summary === 'string' ? summary : JSON.stringify(summary)),
    }), { raw: true })
    assert.match(pair.new.error.message, /交代/)
    assertSameBehavior(pair)
    assert.equal(pair.new.calls.length, 2)
    assert.equal(pair.new.events.length, 0)
  }
})
