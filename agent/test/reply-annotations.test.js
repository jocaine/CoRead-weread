import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { parseMessage } from '../lib/chat-input.js'
import { openChatStore } from '../lib/chat-store.js'
import { isFreeKey, LEGACY_FREE_KEY } from '../lib/free-conversation.js'
import { normalizeReplyAnnotations, withReplyAnnotations, replyAnnotationsOf, plainReadingText } from '../lib/reply-annotations.js'
import { normalizeReadingAnchors } from '../../extension/guided-reading-model.js'

const makeAnnotation = id => ({
  id, text: '相同原文', comment: '这处为什么？',
  source: { messageId: 2, text: '相同原文。相同原文', startOffset: 5, endOffset: 9 },
})

test('注释独立保存，重开数据库仍保留来源编号与重复文字的位置', () => {
  const dir = path.resolve('test/scratch/reply-annotations')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'roundtrip-' + process.pid + '-' + Date.now() + '.db')
  let store = openChatStore(file)
  try {
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    const annotations = normalizeReplyAnnotations([makeAnnotation('a')], { store, conv: 'bookA' })
    const id = store.insertMessage({ conv: 'bookA', role: 'user', content: '继续解释', status: 'pending', payload: { replyAnnotations: annotations } })
    store.close(); store = openChatStore(file)
    const saved = store.listPending()[0]
    assert.equal(saved.id, id)
    assert.equal(saved.content, '继续解释')
    assert.equal(replyAnnotationsOf(saved)[0].source.messageId, 2)
    assert.equal(replyAnnotationsOf(saved)[0].source.startOffset, 5)
    const prompt = withReplyAnnotations(saved.content, replyAnnotationsOf(saved))
    assert.match(prompt, /这处为什么/)
    assert.match(prompt, /"messageId": 2/)
    assert.match(prompt, /逐条回应/)
    store.updateMessage(id, { status: 'failed' })
    const reply = store.insertMessage({ conv: 'bookA', role: 'assistant', content: '失败', status: 'failed', replyTo: id })
    assert.deepEqual(store.retryFailedReply(reply).payload.replyAnnotations, annotations)
  } finally {
    store.close()
    for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(file + suffix)) fs.unlinkSync(file + suffix)
  }
})

test('拒绝来源不存在、跨对话、选区不匹配、重复编号及越界位置', () => {
  const store = openChatStore(':memory:')
  try {
    store.insertMessage({ conv: 'bookB', role: 'assistant', content: '另一本书' })
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    const good = makeAnnotation('a')
    assert.equal(id, 2)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, messageId: 1 } }], { store, conv: 'bookA' }), /不属于当前对话/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, messageId: 999 } }], { store, conv: 'bookA' }), /不存在/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, source: { ...good.source, endOffset: 90 } }]), /位置无效/)
    assert.throws(() => normalizeReplyAnnotations([{ ...good, text: '不一样' }]), /位置无效/)
    assert.throws(() => normalizeReplyAnnotations([good, good]), /重复/)
    assert.deepEqual(normalizeReplyAnnotations(undefined), [])
    assert.equal(withReplyAnnotations('普通消息', []), '普通消息')
  } finally { store.close() }
})

test('注释带前后文：模型能看见选中那句的上下文，不会被喂整篇', () => {
  const head = '前文'.repeat(200)
  const tail = '后文'.repeat(200)
  const full = head + '选中这一句' + tail
  const start = head.length, end = start + 5
  const prompt = withReplyAnnotations('问', [{ id: 'a', text: '选中这一句', comment: '这句凭什么',
    source: { messageId: 1, startOffset: start, endOffset: end, text: full } }])
  const payload = JSON.parse(prompt.match(/\[回复注释\]\n[^\n]*\n([\s\S]*?)\n\[\/回复注释\]/)[1])
  assert.equal(payload[0].text, '选中这一句')
  assert.ok(payload[0].around.includes('前文'), '前面要看得到')
  assert.ok(payload[0].around.includes('后文'), '后面要看得到')
  assert.ok(payload[0].around.length < 1000, '只给一段，不是整篇')
  // 短原文不硬凑上下文（前后都在范围内时不需要补）
  const short = withReplyAnnotations('问', [{ id: 'b', text: '同', comment: '',
    source: { messageId: 1, startOffset: 0, endOffset: 1, text: '同' } }])
  assert.doesNotMatch(short, /"around"/)
})

test('往后读的交代也能加注释：来源必须是那条结果的正文', () => {
  const store = openChatStore(':memory:')
  try {
    const content = '你接着读就行。前面讲的是：债务关系让各部门联系更紧。'
    store.insertMessage({ conv: 'rd_book', role: 'assistant', content, payload: { guidedReading: { scope: 'onward', finished: true, runId: 'r1' } } })
    store.insertMessage({ conv: 'rd_book', role: 'assistant', content: '普通回复' })
    const quote = '债务关系让各部门联系更紧'
    const annotation = { id: 'a1', text: quote, comment: '这句指什么', source: {
      messageId: 1, startOffset: content.indexOf(quote), endOffset: content.indexOf(quote) + quote.length,
      text: content, format: 'onward-handoff-v1' } }
    const normalized = normalizeReplyAnnotations([annotation], { store, conv: 'rd_book' })
    assert.equal(normalized[0].source.format, 'onward-handoff-v1')
    assert.match(withReplyAnnotations('问', normalized), /这句指什么/)
    // 来源文字被改过就不收：不能把别处的话挂到这条结果上
    assert.throws(() => normalizeReplyAnnotations([{ ...annotation, source: { ...annotation.source, text: content + '改过' } }], { store, conv: 'rd_book' }), /位置无效|不符/)
    // 不是往后读结果（普通回复、别的格式）也不收
    assert.throws(() => normalizeReplyAnnotations([{ ...annotation, source: { ...annotation.source, messageId: 2 } }], { store, conv: 'rd_book' }), /往后读的结果不存在/)
    assert.throws(() => normalizeReplyAnnotations([{ ...annotation, source: { ...annotation.source, format: 'unknown-v9' } }], { store, conv: 'rd_book' }), /格式无效/)
  } finally { store.close() }
})

const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
const chatRoute = receiver.slice(receiver.indexOf("      // 来自侧栏或共读弹窗的用户消息"), receiver.indexOf("    } else if (url === '/session-stop')"))
test('实际 /chat 处理段：仅注释也能发送，正文保持空字符串；错误来源不入库', () => {
  const store = openChatStore(':memory:')
  try {
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    store.insertMessage({ conv: 'bookA', role: 'assistant', content: '相同原文。相同原文' })
    function send(data) {
      const result = {}
      vm.runInNewContext('(function(){' + chatRoute + '\n})()', {
        data, res: { writeHead: status => { result.status = status }, end: text => { result.body = text ? JSON.parse(text) : null } },
        chatStore: () => store, normalizeReplyAnnotations, baseBookId: id => id,
        // /chat 现在也会把 PDF 代读的覆盖锚点随提问落库（2026-12）；这一支要跟生产环境同名
        normalizeReadingAnchors, lastChatTimestamp: 0, deletedVideoKeys: new Map(), pushSSE() {},
        isFreeKey, LEGACY_FREE_KEY, origin: 'chrome-extension://test', console: { log() {} },
        req: {}, isExtensionOnly: () => true, funnels: { accepted() {} },
      })
      return result
    }
    const response = send({ content: '', bookId: 'bookA', replyAnnotations: [makeAnnotation('a')] })
    assert.equal(response.status, 200)
    assert.equal(store.listPending()[0].timestamp, response.body.timestamp, '只发批注也保留这次提问的时间')
    assert.equal(store.listPending()[0].content, '')
    assert.equal(store.listPending()[0].payload.replyAnnotations[0].id, 'a')
    const invalid = send({ content: '问题', bookId: 'bookB', replyAnnotations: [makeAnnotation('b')] })
    assert.equal(invalid.status, 400)
    assert.equal(store.listPending().length, 1)
    // 代读目的随提问落库（2026-12）：去首尾空白、截到 500 字；空的不留字段
    const withIntent = send({ content: '问题一', bookId: 'bookA', guidedReading: { version: 1, input: '原文', scope: 'selection', intent: '  只要结论  ' } })
    assert.equal(withIntent.status, 200)
    const intentRow = store.listPending().find(m => m.content === '问题一')
    assert.equal(intentRow.payload.guidedReading.intent, '只要结论')
    const withLongIntent = send({ content: '问题二', bookId: 'bookA', guidedReading: { version: 1, input: '原文', scope: 'selection', intent: '字'.repeat(600) } })
    assert.equal(withLongIntent.status, 200)
    assert.equal(store.listPending().find(m => m.content === '问题二').payload.guidedReading.intent.length, 500)
    const withoutIntent = send({ content: '问题三', bookId: 'bookA', guidedReading: { version: 1, input: '原文', scope: 'selection', intent: '   ' } })
    assert.equal(withoutIntent.status, 200)
    assert.equal(store.listPending().find(m => m.content === '问题三').payload.guidedReading.intent, undefined)
    const video = { content: '视频代读', bookId: 'video_BVABC', guidedReading: { version: 1, input: '', scope: 'video', text: '字幕' } }
    const previous = store.insertMessage({ conv: video.bookId, role: 'assistant', content: '旧稿',
      status: 'ok', payload: { guidedReading: { scope: '整个视频', sourceText: '字幕' } } })
    const ordinary = store.insertMessage({ conv: video.bookId, role: 'assistant', content: '普通答复', status: 'ok' })
    const first = send(video)
    const duplicate = send(video)
    const other = send({ ...video, bookId: 'video_BVDEF' })
    assert.equal(first.status, 200)
    assert.equal(duplicate.body.id, first.body.id)
    assert.notEqual(other.body.id, first.body.id)
    assert.equal(store.getMessage(previous), null)
    assert.equal(store.getMessage(ordinary).content, '普通答复')
  } finally { store.close() }
})

test('历史窗口外的原回复：草稿与已发送注释都会补回，重复来源只补一次', () => {
  const snippet = receiver.slice(receiver.indexOf('    const includedIds = new Set(chatWindow'), receiver.indexOf('    // 标注 + 聊天按时间戳交错排序：'))
  const oldReply = { id: 2, role: 'assistant', content: '旧回复' }
  const recent = { id: 9, role: 'user', replyAnnotations: [{ source: { messageId: 2 } }] }
  const chatWindow = [recent]
  vm.runInNewContext(snippet, {
    chatWindow, chatSorted: [oldReply, recent],
    u: new URL('http://localhost/history?replySources=2,2,999'),
  })
  assert.deepEqual(chatWindow.map(m => m.id), [9, 2])
})

test('后续讨论整理仍能读到注释，同时保留书中引用的身份', () => {
  const annotation = makeAnnotation('a')
  const parsed = parseMessage({
    content: '[引用]《一本书》第一章\n> "书中划线"\n\n继续解释',
    payload: { replyAnnotations: [annotation] },
  })
  assert.equal(parsed.quoted, true)
  assert.equal(parsed.sel, '书中划线')
  assert.match(parsed.note, /这处为什么/)
  assert.match(parsed.note, /继续解释/)
})

test('代读备注追问取回对应原文：去重、忽略浏览器伪造材料，旧结果说明缺失', () => {
  const store = openChatStore(':memory:')
  try {
    const content = '调查只找了在职的人。'
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content, payload: { guidedReading: {
      scope: 'onward', finished: true, coveredSourceText: '本次调查排除了退休人员。', source: { bookTitle: '调查报告' },
    } } })
    const annotation = { id: 'a', text: content, comment: '为什么', source: {
      messageId: id, text: content, startOffset: 0, endOffset: content.length, format: 'onward-handoff-v1',
      coveredSourceText: '伪造原文',
    } }
    const annotations = normalizeReplyAnnotations([annotation, { ...annotation, id: 'b' }], { store, conv: 'bookA' })
    const prompt = withReplyAnnotations('依据是什么', annotations, { store })
    assert.equal(prompt.split('本次调查排除了退休人员。').length - 1, 1)
    assert.match(prompt, /调查报告/)
    assert.doesNotMatch(prompt, /伪造原文/)
    assert.match(prompt, /先在对应 messageId 的原文中寻找相关内容/)
    const oldId = store.insertMessage({ conv: 'bookA', role: 'assistant', content, payload: { guidedReading: { scope: 'onward', finished: true } } })
    const old = { ...annotation, source: { ...annotation.source, messageId: oldId } }
    assert.match(withReplyAnnotations('', [old], { store }), /没有保存代读覆盖的原文/)
    const emptyId = store.insertMessage({ conv: 'bookA', role: 'assistant', content, payload: { guidedReading: { scope: 'onward', finished: true, coveredSourceText: '' } } })
    const empty = withReplyAnnotations('', [{ ...annotation, source: { ...annotation.source, messageId: emptyId } }], { store })
    assert.match(empty, /"originalText": ""/)
    assert.doesNotMatch(empty, /"unavailable"/)
  } finally { store.close() }
})

test('自主代读备注只带选中交代对应的原文与相邻片段，不混入其他交代和全文', () => {
  const store = openChatStore(':memory:')
  try {
    const content = '第一句。第二句。后面亲读。'
    const sourceUnits = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, text: '材料' + (i + 1) + '。', kind: i < 29 ? 'covered' : 'preview' }))
    const handoff = { version: 1, units: [sourceUnits[0], sourceUnits[19], sourceUnits[29]], parts: [
      { start: 0, end: 4, kind: 'covered', sourceIds: [1] },
      { start: 4, end: 8, kind: 'covered', sourceIds: [20] },
      { start: 8, end: content.length, kind: 'preview', sourceIds: [30] },
    ] }
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content, payload: { guidedReading: {
      scope: 'onward', finished: true, handoff, sourceUnits, coveredSourceText: '不应整篇传入的原文',
    } } })
    const annotations = [{ id: 'a', text: '第二句。', comment: '依据呢', source: { messageId: id, text: content, startOffset: 4, endOffset: 8 } }]
    const prompt = withReplyAnnotations('问', annotations, { store })
    assert.match(prompt, /材料19。/); assert.match(prompt, /材料20。/); assert.match(prompt, /材料21。/)
    assert.doesNotMatch(prompt, /材料1。|材料30。|不应整篇传入的原文/)
    assert.match(prompt, /本次未提供/)
    const preview = withReplyAnnotations('', [{ ...annotations[0], source: { ...annotations[0].source, startOffset: 8, endOffset: content.length } }], { store })
    assert.match(preview, /材料30。/); assert.match(preview, /"kind": "preview"/)
    assert.doesNotMatch(preview, /材料20。/)
  } finally { store.close() }
})

test('同一份普通带读结果的多处划线都能带入对应原文，同一片区只附一次', () => {
  const store = openChatStore(':memory:')
  try {
    const sourceText = '第一段原文。第二段原文。'
    const reading = {
      scope: 'selection', title: '书', sourceText,
      units: ['第一段原文。', '第二段原文。'],
      introduction: '导语',
      sections: [
        { kind: 'pass', from: 1, to: 1, title: '一段', body: '讲解一' },
        { kind: 'pass', from: 2, to: 2, title: '二段', body: '讲解二' },
      ],
    }
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content: '讲解一\n讲解二',
      payload: { guidedReading: reading } })
    const blockText = { 'section-0': '讲解一', 'section-1': '讲解二', 'source-1': '第二段原文。' }
    const make = (annotationId, selected, blockId, start = 0) => ({ id: annotationId, text: selected, comment: '为什么？',
      source: { messageId: id, startOffset: start, endOffset: start + selected.length, text: blockText[blockId],
        format: 'guided-reading-text-v1', blockId } })
    const annotations = normalizeReplyAnnotations([
      make('a', '讲解一', 'section-0'),
      make('b', '讲解二', 'section-1'),
      make('c', '第二段', 'source-1'),
      make('d', '讲解', 'section-0'),
    ], { store, conv: 'bookA' })
    assert.equal(annotations.length, 4)
    const prompt = withReplyAnnotations('问', annotations, { store })
    const block = prompt.match(/\[带读对应原文\]\n[^\n]*\n([\s\S]*?)\n\[\/带读对应原文\]/)
    assert.ok(block, '应当附上带读对应原文')
    const sources = JSON.parse(block[1])
    assert.deepEqual(sources.map(s => s.originalText).sort(), ['第一段原文。', '第二段原文。'].sort())
    const first = sources.find(s => s.originalText === '第一段原文。')
    assert.equal(first.annotations.length, 2, '同一片区的两处划线合并到一份原文下')
    assert.deepEqual(first.annotations.map(a => a.blockId), ['section-0', 'section-0'])
    const second = sources.find(s => s.originalText === '第二段原文。')
    assert.match(second.coverage, /直接选择/)
    assert.deepEqual(second.annotations, [
      { blockId: 'section-1', text: '讲解二' },
      { blockId: 'source-1', text: '第二段' },
    ])
  } finally { store.close() }
})

test('往后读原文浮层里直接选中的书中原文：核验编号并作为已选片段带入', () => {
  const store = openChatStore(':memory:')
  try {
    const content = '第一句。第二句。'
    const sourceUnits = [
      { id: 1, text: '材料一。', kind: 'covered' },
      { id: 2, text: '材料二。', kind: 'covered' },
      { id: 3, text: '材料三。', kind: 'preview' },
    ]
    const handoff = { version: 1, units: sourceUnits, parts: [
      { start: 0, end: 4, kind: 'covered', sourceIds: [1] },
      { start: 4, end: content.length, kind: 'covered', sourceIds: [2] },
    ] }
    const id = store.insertMessage({ conv: 'bookA', role: 'assistant', content, payload: { guidedReading: {
      scope: 'onward', finished: true, handoff, sourceUnits,
    } } })
    const annotation = { id: 'a', text: '材料', comment: '指什么', source: {
      messageId: id, startOffset: 0, endOffset: 2, text: '材料二。', sourceUnitId: 2, format: 'onward-source-v1',
    } }
    const normalized = normalizeReplyAnnotations([annotation], { store, conv: 'bookA' })
    assert.equal(normalized[0].source.format, 'onward-source-v1')
    assert.equal(normalized[0].source.sourceUnitId, 2)
    const prompt = withReplyAnnotations('问', normalized, { store })
    const block = prompt.match(/\[代读覆盖的书中原文\]\n[^\n]*\n([\s\S]*?)\n\[\/代读覆盖的书中原文\]/)
    assert.ok(block, '应当附上代读覆盖的书中原文')
    const sources = JSON.parse(block[1])
    assert.deepEqual(sources[0].mappings, [{ text: '材料', kind: 'covered', sourceIds: [2], directlySelected: true }])
    assert.equal(sources[0].excerpts.find(e => e.id === 2).directlySelected, true)
    assert.equal(sources[0].excerpts.some(e => e.id === 3), false, '不把后文预览混进来')
    assert.throws(() => normalizeReplyAnnotations([{ ...annotation,
      source: { ...annotation.source, sourceUnitId: 9 } }], { store, conv: 'bookA' }), /不符/)
    assert.throws(() => normalizeReplyAnnotations([{ ...annotation,
      source: { ...annotation.source, text: '别的' } }], { store, conv: 'bookA' }), /位置无效/)
  } finally { store.close() }
})

test('给模型的批注与上下文不携带带读页的 [原文] 定位标记，校验用的原注释不被改写', () => {
  const first = '先说背景。'
  const chosen = '租金涨得很快。[原文]'
  const raw = first + chosen + '人工也贵了。[原文]其余内容'
  const start = first.length, end = start + chosen.length
  const annotation = { id: 'a', text: raw.slice(start, end), comment: '为什么？', source: { messageId: 1, startOffset: start, endOffset: end, text: raw } }
  assert.equal(plainReadingText('句子。[原文]'), '句子。')
  assert.equal(plainReadingText('原文里说到「原文」两个字。'), '原文里说到「原文」两个字。')
  const normalized = normalizeReplyAnnotations([annotation])
  assert.equal(normalized[0].text, chosen, '校验文本保留原偏移')
  const prompt = withReplyAnnotations('问', normalized)
  const block = prompt.match(/\[回复注释\]\n[^\n]*\n([\s\S]*?)\n\[\/回复注释\]/)[1]
  const payload = JSON.parse(block)
  assert.equal(payload[0].text, '租金涨得很快。')
  assert.match(payload[0].around, /先说背景。.*租金涨得很快。.*人工也贵了。其余内容/s)
  assert.doesNotMatch(block, /\[原文\]/)
  assert.equal(annotation.text, chosen, '不改写调用方传入的原始注释')
})
