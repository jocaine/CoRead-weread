import test from 'node:test'
import assert from 'node:assert/strict'
import { runOnwardReading as runOnwardReadingRaw } from '../lib/onward-reading.js'

function runOnwardReading(options) {
  const complete = options.complete
  return runOnwardReadingRaw({ ...options, ...(complete ? { complete: async args => {
    const result = await complete(args)
    return args.kind === '自主代读交代' && result && !String(result).trim().startsWith('{')
      ? JSON.stringify({ parts: [{ text: result, kind: 'judgment', sourceIds: [] }] }) : result
  } } : {}) })
}

async function read(actions, extra = {}) {
  const prompts = [], events = []
  const stream = runOnwardReading({ message: { selectedText: '调查开始', bookId: 'book' }, request: { input: '调查方法略过' },
    chapterText: () => '前文。调查开始。' + '方法。'.repeat(36) + '研究结果。剧透。',
    complete: ({ kind, messages }) => {
      prompts.push(JSON.parse(messages[0].content))
      return kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '调查对象限于在职者。'
    }, onEvent: e => events.push(e), ...extra })
  const result = await stream.next()
  const preview = events[0].meta.sourceUnits.filter(u => u.kind === 'preview').map(u => u.text).join('\n')
  return { content: result.value.accumulated, prompts, preview, resume: events[0].meta.resume, meta: events[0].meta }
}

test('连续前进、回看后仍能交还到前一句；判断看原文，交代只拿方向，读者能回查原句', async () => {
  const r = await read([{ action: 'next', note: '仅调查在职者' }, { action: 'review', at: 1 }, { action: 'stop', at: 38, reason: '作者开始解释结果。' }])
  assert.equal(r.prompts[1].rows[0][0], 31)
  assert.equal(r.prompts[2].rows[0][0], 1)
  assert.equal(r.resume.selectedText, '研究结果。')
  assert.match(r.meta.coveredSourceText, /调查开始/)
  assert.doesNotMatch(r.meta.coveredSourceText, /研究结果|剧透|前文/, '只保存起点至交还点之前的原文，不混入预览和起点之前的内容')
  assert.equal(r.content, '调查对象限于在职者。')
  // 2026-12-10 用户定：交还要"启下"——告诉读者为什么 AI 不读了、后面有什么。
  assert.match(r.preview, /研究结果。\n剧透。/, '完整后文仍在读者的结果里')
  assert.deepEqual(r.prompts[1].rows.at(-1), [39, '剧透。'])
  assert.doesNotMatch(JSON.stringify(r.prompts.at(-1)), /研究结果|剧透/)
  assert.equal(r.prompts.at(-1).reason, '作者开始解释结果。')
  assert.doesNotMatch(r.content, /研究结果|剧透|从这句接着读/, '返回给读者的正文不复制后面原文')
})
test('判断正文里先带一句人话，后面的 JSON 仍能被读出', async () => {
  // 2026-12-08 实报：模型偶尔先说“好的，我继续”，再给 JSON。
  // 整串 JSON.parse 会失败，但那不该让整次代读作废。
  const actions = ['好的，我继续。\n{"action":"stop","at":2,"reason":"样本选择值得亲读。"}']
  const stream = runOnwardReading({
    message: { selectedText: '调查开始', bookId: 'book' }, request: { input: '调查方法略过' },
    chapterText: () => '前文。调查开始。' + '方法。'.repeat(36) + '研究结果。',
    complete: ({ kind }) => kind === '自主代读判断' ? actions.shift() : '调查对象限于在职者。',
    onEvent: () => {},
  })
  const result = await stream.next()
  assert.match(result.value.accumulated, /调查对象限于在职者/)
})
test('允许原地交还，或因本章末尾停止', async () => {
  const immediate = await read([{ action: 'stop', at: 1, reason: '样本选择值得亲读。' }])
  // 原地交还也写一段交代：承上为空，但要说清为什么交还、后面有什么。
  assert.equal(immediate.prompts.length, 2)
  assert.equal(immediate.content, '调查对象限于在职者。')
  assert.equal(immediate.prompts.at(-1).reason, '样本选择值得亲读。')
  assert.match(immediate.preview, /方法/, '原地交还也保留接读位置原文')
  assert.match((await read([{ action: 'next' }, { action: 'next' }])).content, /这一章到这儿就结束了/)
})
test('交还那段要按口语写：提示给出语体标准与反例，不能只说"自然"', async () => {
  let summarySystem = ''
  let judgeSystem = ''
  const seen = []
  const stream = runOnwardReading({
    message: { selectedText: '调查开始', bookId: 'book' },
    request: { input: '调查方法略过' },
    chapterText: () => '前文。调查开始。' + '方法。'.repeat(36) + '研究结果。',
    complete: ({ kind, system, thinking, maxTokens }) => {
      seen.push({ kind, thinking, maxTokens })
      if (kind === '自主代读交代') { summarySystem = system; return '调查只找了在职的人。' }
      judgeSystem = system
      return JSON.stringify({ action: 'stop', at: 3, reason: '看看访谈是怎么问的。' })
    },
    onEvent: () => {},
  })
  await stream.next()
  assert.match(summarySystem, /口语/, '要明说写成口语')
  assert.match(summarySystem, /书面说法/, '要列出不要用的书面词')
  assert.match(summarySystem, /不要写成/, '要给一段反例，模型才分得清书面语')
  // 2026-12-10 用户定：给读者看的话只做定性白话，不报数字（判断/交代两步都要管）
  assert.match(summarySystem, /不报数字/, '交代段要明确不报数字')
  // 2026-12-24 用户实报：交代读起来像内部笔记，陌生人物和关系被压成一团。
  assert.match(summarySystem, /宁可多一两句/, '不能为了省字把人物和关系压成一团')
  assert.match(summarySystem, /第一次提到一个人时/, '第一次出现的人物要交代身份和关系')
  assert.match(summarySystem, /不要只端出一个名字/, '不能只丢出读者不认识的人名')
  assert.match(summarySystem, /不要用“能分清”/, '接读提示不能再用“能分清”这种模板话')
  assert.match(summarySystem, /接着看哪一段/, '接读提示直接说接着看什么')
  assert.match(summarySystem, /接着看什么/, '要交代后面会读到什么（启下）')
  assert.match(summarySystem, /reason 来自紧接着的原文/, '预告只能依据判断时看到的接读处')
  assert.match(judgeSystem, /reason 是给读者看的一句话/, '交还理由也要按白话定性写')
  assert.match(judgeSystem, /为什么在这里把阅读交还/, '交还理由要说清为什么交还')
  assert.match(judgeSystem, /不报数字/)
  // 用户明确要求这两步都开深度思考；关掉会让交还那段退回书面语。
  assert.ok(seen.every(call => call.thinking === true), '判断与交代两步都要开深度思考')
  // 也不给预算上限：给足到不会被 max_tokens 截断为止。
  assert.ok(seen.every(call => call.maxTokens >= 32768), '预算不设限，别让 max_tokens 截断思考或正文')
  assert.ok(seen.some(call => call.kind === '自主代读判断'))
  assert.ok(seen.some(call => call.kind === '自主代读交代'))
})

test('重复起点、越界位置、用户中止均不产生完成结果', async () => {
  await assert.rejects(read([], { chapterText: () => '调查开始。调查开始。' }), /唯一/)
  await assert.rejects(read([{ action: 'stop', at: 42, reason: '结束' }]), /有效阅读位置/)
  let calls = 0
  await assert.rejects(read([], { checkStop: () => { if (++calls === 3) throw Error('用户停止') } }), /用户停止/)
})

test('PDF 从页内起点按需跨页取文，回看不重复取页，交还携带页内位置', async () => {
  const requests = [], prompts = [], events = []
  const actions = [
    { action: 'next', note: '首段方法' },
    { action: 'review', at: 1 },
    { action: 'stop', at: 2, reason: '从结果开始亲读。' },
  ]
  const stream = runOnwardReading({
    request: { anchors: [{ page: 4, start: 17, end: 25 }] },
    message: { bookId: 'rd_abcdef', selectedText: '首段方法' },
    chapterText: () => { throw Error('PDF 不应读取章节缓存') },
    complete: ({ kind, messages }) => {
      prompts.push(JSON.parse(messages[0].content))
      return kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '方法只覆盖在职者。'
    },
    readPage: async position => {
      requests.push(position)
      return position.page === 4
        ? { units: [{ text: '首段方法。', anchor: { page: 4, start: 17, end: 80 } }], eof: false, next: { page: 5, offset: 0 } }
        : { units: [{ text: '结果。', anchor: { page: 5, start: 0, end: 20 } }], eof: true, next: null }
    },
    onEvent: e => events.push(e),
  })
  await stream.next()
  assert.deepEqual(requests.map(p => [p.page, p.offset]), [[4, 17], [5, 0]])
  assert.equal(prompts[2].rows[0][0], 1)
  assert.deepEqual(prompts.at(-1).sourceUnits.filter(u => u.kind === 'covered').map(u => u.text), ['首段方法。'])
  assert.deepEqual(events[0].meta.resume.anchors, [{ page: 5, start: 0, end: 20 }])
})

test('PDF 无文字页或关闭阅读器的错误不会被伪装成正常读完', async () => {
  const stream = runOnwardReading({
    request: { anchors: [{ page: 1, start: 0, end: 5 }] },
    message: { bookId: 'rd_abcdef', selectedText: '开头' },
    readPage: async () => { throw Error('阅读器已关闭') },
  })
  await assert.rejects(stream.next(), /阅读器已关闭/)
})

test('PDF 文字批次与原坐标连续，跨页和书末边界明确', async () => {
  const { readOnwardChunk } = await import('../../extension/reader-onward.js')
  const text = '调查方法。'.repeat(450)
  const source = { totalPages: 2, pageTextAt: async page => page === 1
    ? { total: text.length, slice: (a, b) => text.slice(a, b) }
    : { total: 3, slice: (a, b) => '结束。'.slice(a, b) } }
  const first = await readOnwardChunk({ page: 1, offset: 17 }, source)
  const second = await readOnwardChunk(first.next, source)
  assert.equal(first.units.map(u => u.text).join('') + second.units.map(u => u.text).join(''), text.slice(17))
  assert.deepEqual(second.next, { page: 2, offset: 0 })
  const last = await readOnwardChunk(second.next, source)
  assert.equal(last.eof, true)
  assert.equal(last.next, null)
  await assert.rejects(readOnwardChunk({ page: 1, offset: 0 }, { totalPages: 1, pageTextAt: async () => null }), /没有可读取/)
  await assert.rejects(readOnwardChunk({ page: 1, offset: text.length + 1 }, source), /起点超过/)
})

test('PDF 取文通过本机请求返回正文，用户停止能取消等待', async () => {
  const { createServer } = await import('node:http')
  const { fetchOnwardPage } = await import('../lib/onward-source.js')
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(request)
    if (request.page === 2) return
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ units: [{ text: '原文', anchor: { page: 1, start: 5, end: 7 } }], eof: true, next: null }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const oldPort = process.env.COREAD_PORT
  process.env.COREAD_PORT = String(server.address().port)
  try {
    const result = await fetchOnwardPage({ bookId: 'rd_abcdef', page: 1, offset: 5 })
    assert.equal(result.units[0].text, '原文')
    let checks = 0
    await assert.rejects(fetchOnwardPage({ bookId: 'rd_abcdef', page: 2, offset: 0 }, {
      checkStop: () => { if (++checks > 1) throw Error('用户停止') },
    }), /用户停止/)
    assert.deepEqual(requests.map(r => r.page), [1, 2])
  } finally {
    if (oldPort === undefined) delete process.env.COREAD_PORT
    else process.env.COREAD_PORT = oldPort
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('PDF 按句末分块，保留换行坐标，交还不会被固定300字截在句中', async () => {
  const { readOnwardChunk } = await import('../../extension/reader-onward.js')
  const raw = '前文。调查开始。\n样本只含在职者。调查结果显示……'
  const batch = await readOnwardChunk({ page: 1, offset: 3 }, {
    totalPages: 1, pageTextAt: async () => ({ raw, total: raw.length, slice: (a,b) => raw.slice(a,b) }),
  })
  assert.equal(batch.units[0].text, '调查开始。')
  assert.equal(batch.units[1].text, '样本只含在职者。')
  assert.equal(batch.units[1].anchor.start, raw.indexOf('样本'))
  assert.equal(batch.units.at(-1).anchor.end, raw.length)
})

test('PDF 实时进度按模型实际阅读、回看、整理、交还发送，取回缓存不冒充已读', async () => {
  const states = []
  const actions = [{ action: 'next', note: '前情' }, { action: 'review', at: 1 }, { action: 'stop', at: 2, reason: '接手' }]
  const stream = runOnwardReading({
    request: { anchors: [{ page: 1, start: 0, end: 3 }] },
    message: { bookId: 'rd_abcdef', selectedText: '前情。' },
    readPage: async p => p.page === 1
      ? { units: [{ text: '前情。', anchor: { page: 1, start: 0, end: 3 } }], next: { page: 2, offset: 0 }, eof: false }
      : { units: [{ text: '转折。', anchor: { page: 2, start: 0, end: 3 } }], next: null, eof: true },
    complete: async o => o.kind === '自主代读判断' ? JSON.stringify(actions.shift()) : '前情已交代。',
    progress: async p => states.push(p),
  })
  await stream.next()
  // 第一个进度必须在取文之前就发出去：起点这时候已经知道，不能等正文回来才显示。
  assert.deepEqual(states.map(s => s.phase), ['reading', 'reading', 'reading', 'reviewing', 'summarizing', 'done'])
  assert.deepEqual(states[0].current, [{ page: 1, start: 0, end: 3 }], '先把起点画出来')
  assert.deepEqual(states[0].passed, [])
  assert.deepEqual(states[1].passed, [])
  assert.equal(states[2].current[0].page, 2)
  assert.equal(states[2].passed[0].page, 1)
  assert.equal(states[3].current[0].page, 1)
  assert.equal(states.at(-1).resume[0].page, 2)
  assert.equal(states.at(-1).passed.length, 1)
  assert.equal(new Set(states.map(s => s.runId)).size, 1)
})
test('一次性停止信号被消费后，进度仍结束为已停止', async () => {
  const states = []
  const stream = runOnwardReading({
    request: { anchors: [{ page: 1, start: 0, end: 3 }] },
    message: { bookId: 'rd_abcdef', selectedText: '前情。' },
    readPage: async () => { const e = Error('用户停止'); e.code = 'COREAD_USER_STOPPED'; throw e },
    progress: async p => states.push(p),
  })
  await assert.rejects(stream.next(), /用户停止/)
  assert.equal(states.at(-1).phase, 'stopped')
})

test('交代在同一次调用返回编号映射，已读和预览分开保存，正文不暴露编号', async () => {
  const calls = [], events = []
  const stream = runOnwardReadingRaw({
    message: { bookId: 'book', selectedText: '起点' }, request: {}, chapterText: () => '前文。起点。结果。后文。',
    onEvent: e => events.push(e),
    complete: ({ kind, messages }) => {
      calls.push(kind)
      if (kind === '自主代读判断') return JSON.stringify({ action: 'stop', at: 2, reason: '接着看结果。' })
      const input = JSON.parse(messages[0].content)
      assert.deepEqual(input.sourceUnits.map(u => [u.id, u.kind]), [[1, 'covered']])
      assert.equal(input.preview, true)
      return JSON.stringify({ parts: [
        { text: '前面先交代起点。', kind: 'covered', sourceIds: [1] },
        { text: '这里交给你读。', kind: 'judgment', sourceIds: [] },
      ], lead: '后面会讲结果。' })
    },
  })
  const result = await stream.next()
  assert.equal(result.value.accumulated, '前面先交代起点。这里交给你读。后面会讲结果。')
  assert.deepEqual(calls, ['自主代读判断', '自主代读交代'])
  const meta = events[0].meta
  assert.equal(meta.coveredSourceText, '起点。')
  assert.equal(meta.handoff.units[1].text, '结果。', '预览从交还的第一句开始，不漏掉接读句')
  assert.deepEqual(meta.handoff.parts[2].sourceIds, [2])
  assert.deepEqual(meta.sourceUnits.map(u => u.kind), ['covered', 'preview', 'preview'])
  assert.equal(meta.handoff.parts[1].kind, 'judgment')
  for (const p of meta.handoff.parts) assert.ok(result.value.accumulated.slice(p.start, p.end))
})

test('交代映射越界、把预览当已读、缺少对应关系均明确失败，不另加模型调用', async () => {
  for (const summary of [
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [999] }] },
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [2] }] },
    { parts: [{ text: '结论。', kind: 'covered', sourceIds: [] }] },
    '没有编号的纯文字',
  ]) {
    let calls = 0, finished = false
    const stream = runOnwardReadingRaw({
      message: { bookId: 'book', selectedText: '起点' }, request: {}, chapterText: () => '起点。后文。',
      onEvent: () => { finished = true },
      complete: ({ kind }) => { calls++; return kind === '自主代读判断'
        ? JSON.stringify({ action: 'stop', at: 2, reason: '交还。' })
        : typeof summary === 'string' ? summary : JSON.stringify(summary) },
    })
    await assert.rejects(stream.next(), /交代/)
    assert.equal(calls, 2)
    assert.equal(finished, false)
  }
})
