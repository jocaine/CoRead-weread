import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChatStore } from '../lib/chat-store.js'
import { getReadingDocument, changeReadingNote, listReadingSummaries, manageReading, readingConversationAnnotation } from '../lib/guided-reading-document.js'
import { normalizeReadingAnchors } from '../../extension/guided-reading-model.js'
import { readingBlocks, emphasisText } from '../lib/guided-reading-blocks.js'
import { noteSegments, emphasisHtml, tocEntries } from '../../extension/guided-reading-model.js'
import { readingUnits, renderReadingResult } from '../lib/guided-reading.js'

const text = '  重复的原文。\n\n中间的一段。\n重复的原文。  '
const reading = { version: 1, title: '一本书', scope: '选中范围', sourceText: text, chars: text.length, introduction: '这是**完整**的引入。',
  sections: [{ kind: 'pass', from: 1, to: 1, title: '第一处', reason: '已有铺垫', body: '第一处完整讲解。' }, { kind: 'read', from: 2, to: 3, title: '后面的转折', reason: '这里有新推理', body: '第二处完整讲解。' }] }
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-reading-document-'))
  const store = openChatStore(path.join(dir, 'chat.db'))
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const insert = (r = reading, conv = 'book1234567890') => store.insertMessage({ conv, role: 'assistant', content: '完整讲解', ts: Date.now(), status: 'ok', payload: { guidedReading: r } })
  return { store, insert }
}

test('完整讲解和指定原文边界均保留，重复句不会定位到前面同一句', () => {
  const blocks = readingBlocks(reading)
  assert.equal(blocks[0].text, '这是完整的引入。')
  assert.equal(blocks[0].markdown, '这是**完整**的引入。', '新版讲解带 markdown 原文，交给页面渲染强调')
  const source = blocks.find(b => b.id === 'source-1')
  assert.equal(source.text, '中间的一段。\n重复的原文。')
  assert.equal(text.slice(source.start, source.end), source.text)
  assert.ok(blocks.find(b => b.id === 'section-1').text.includes('第二处完整讲解'))
})

test('Markdown 渲染与纯文本偏移是同一套规则：页面标签里的文字 = emphasisText 结果', () => {
  const samples = ['**关键**判断，*补充*一句。', '普通一句。', '价格**从 3.2 万**降到 2 万。']
  for (const body of samples) {
    const html = emphasisHtml(body)
    assert.equal(html.replace(/<[^>]+>/g, ''), emphasisText(body), `标签拼回的纯文本必须等于 emphasisText：${body}`)
  }
  assert.equal(emphasisHtml('**关键**'), '<strong>关键</strong>')
  assert.equal(emphasisHtml('*补充*'), '<em>补充</em>')
  assert.equal(emphasisHtml('<b>不是标签</b>'), '&lt;b&gt;不是标签&lt;/b&gt;', '正文先转义，标签只可能由渲染器生成')
})

test('正文强调：页面按 Markdown 渲染，定位/注释按去掉标记后的纯文本', () => {
  const r = { ...reading, sections: [{ kind: 'pass', from: 1, to: 1, title: '第一处', reason: '已有铺垫', body: '**关键**判断，*补充*一句。' }] }
  const blocks = readingBlocks(r)
  const section = blocks.find(b => b.id === 'section-0')
  assert.equal(section.markdown, '**关键**判断，*补充*一句。')
  assert.equal(section.text, '关键判断，补充一句。', 'page 的渲染文字必须与它逐字一致，注释偏移才对得上')
  assert.equal(section.text.slice(0, 2), '关键')
  // 注释存的是纯文本里的偏移；页面选中"关键"时按 text 算 0..2
  const annotation = readingConversationAnnotation({ id: 1, conversation: 'book1234567890', reading: r, blocks },
    { block: 'section-0', start: 0, end: 2, quote: '关键' }).annotation
  assert.equal(annotation.source.startOffset, 0)
  assert.equal(annotation.source.blockId, 'section-0')
  // 旧版结果没有 markdown 字段，页面按纯文本渲染
  const old = { ...reading }
  delete old.introduction
  const legacy = readingBlocks(old, renderReadingResult({ introduction: reading.introduction, sections: reading.sections }, { text, title: '书', scope: '选中范围', units: readingUnits(text) }))
  assert.equal(legacy[0].markdown, undefined)
})

test('结果页目录：导语、逐段、核查资料按页内顺序，原文附件不进目录', () => {
  const blocks = readingBlocks(reading)
  const entries = tocEntries(blocks, 3)
  assert.deepEqual(entries.map(entry => entry.title), ['导语', '第一处', '后面的转折', '核查资料'])
  assert.deepEqual(entries.map(entry => entry.targetId), ['intro', 'section-0', 'section-1', 'sources'])
  assert.deepEqual(entries.map(entry => entry.mode), ['intro', 'pass', 'read', 'sources'])
  // targetId 必须就是页面元素的 id：页面的 render() 用 block.id / 'intro' / 'sources' 挂 id
  assert.equal(entries[1].targetId, blocks.find(block => block.id === 'section-0').id)
  assert.equal(entries[3].targetId, 'sources')
})

test('结果页目录：没有导语、没有资料时不硬凑条目；标题缺失时兜底', () => {
  const blocks = readingBlocks({ ...reading, introduction: '   ' })
  assert.deepEqual(tocEntries(blocks, 0), [
    { targetId: 'section-0', title: '第一处', mode: 'pass' },
    { targetId: 'section-1', title: '后面的转折', mode: 'read' },
  ])
  const untitled = [{ id: 'section-0', kind: 'explanation', title: '', text: '正文', mode: 'pass' }]
  assert.equal(tocEntries(untitled)[0].title, '这一段')
  assert.deepEqual(tocEntries([{ id: 'source-0', kind: 'source', text: '原文' }], 0), [], '原文块只是附件，不单独跳')
  assert.deepEqual(tocEntries(null, 1), [{ targetId: 'sources', title: '核查资料', mode: 'sources' }])
})

test('结果页目录一条都不够时页面不显示入口（由调用方判断长度）', () => {
  const blocks = readingBlocks({ ...reading, sections: [] })
  assert.equal(tocEntries(blocks, 0).length, 1, '只剩导语：数据层照常给出，入口是否显示由页面按 >= 2 决定')
})

test('结果页目录接线：条目的 targetId 就是 render() 挂上的元素 id，入口与面板同在一份 HTML', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const page = fs.readFileSync(path.join(root, 'extension', 'guided-reading-page.js'), 'utf8')
  const html = fs.readFileSync(path.join(root, 'extension', 'guided-reading.html'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'extension', 'guided-reading.css'), 'utf8')
  assert.match(page, /tocEntries/, '目录条目只能来自共用的 tocEntries（两边的 id 规则才不会各写一套）')
  assert.match(page, /buildToc\(tocEntries\(result\.blocks, result\.sources\.length\)\)/)
  assert.match(page, /intro\.id = 'intro'/)
  assert.match(page, /section\.id = explanation\.id/)
  assert.match(page, /details\.id = 'sources'/)
  assert.match(page, /buildToc\(\[\]\)/, '删掉结果后目录入口要一起撤')
  assert.match(page, /aria-current', 'location'/, '打开时要标出当前读到的段')
  for (const id of ['toc-btn', 'toc-fab', 'toc-panel', 'toc-list']) assert.ok(html.includes(`id="${id}"`), `HTML 里要有 #${id}`)
  assert.match(html, /aria-controls="toc-panel"/)
  // 入口不常驻：只有点开才出现；面板沿用「⋯」菜单同一档弹层（阴影/圆角/淡入）
  assert.match(css, /\.toc-panel \{[\s\S]*?border-radius: 12px;[\s\S]*?0 6px 24px rgba\(0, 0, 0, \.16\)/)
  assert.match(css, /\.doc-menu, \.toc-panel \{ animation: none; \}/, '减少动态效果时面板不做淡入')
})

test('结果页外观：入口就在页面上，改的是和阅读器同一个偏好（不是自己存一份）', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const page = fs.readFileSync(path.join(root, 'extension', 'guided-reading-page.js'), 'utf8')
  const html = fs.readFileSync(path.join(root, 'extension', 'guided-reading.html'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'extension', 'guided-reading.css'), 'utf8')
  // 两个入口（独立页顶栏 / 嵌入页浮钮）共用一份面板；弹层由 popovertarget 打开。
  for (const id of ['appearance-btn', 'appearance-fab', 'appearance-panel', 'appearance-options']) {
    assert.ok(html.includes(`id="${id}"`), `HTML 里要有 #${id}`)
  }
  assert.equal((html.match(/popovertarget="appearance-panel"/g) || []).length, 2, '两个入口都要指向同一份面板')
  assert.match(html, /<div id="result-fabs"[\s\S]*?id="appearance-fab"[\s\S]*?id="toc-fab"/,
    '嵌入页的两颗浮钮在同一个容器里（目录保留在最右，面板对齐的是它）')
  // 纸面选项只能来自 reader-appearance.js（否则颜色角色会各写一份）。
  assert.match(page, /window\.CoReadReaderAppearance/)
  assert.match(page, /appearance\.set\(input\.value, true\)/, '要带 save：写的是全局偏好，PDF 书页才会跟着换')
  assert.match(page, /appearance\.presets/)
  // 面板是 popover，位置不靠 JS：独立页落在顶栏下、嵌入页落在浮钮下。
  assert.match(css, /#appearance-panel \{[\s\S]*?position: fixed;[\s\S]*?border-radius: 12px;/)
  assert.match(css, /\.in-place-result #appearance-panel \{ top: 44px; right: 10px; \}/)
  assert.match(css, /\.result-fabs \{ display: none; \}/, '独立页不该出现浮钮')
})

test('旧讨论里的用户原话随结果进到页面块里；空值/非字符串被过滤', () => {
  const withQuotes = { ...reading, sections: reading.sections.map((section, i) => i === 0
    ? { ...section, userQuotes: ['我的真实疑问', '   ', 42] } : section) }
  const block = readingBlocks(withQuotes).find(b => b.id === 'section-0')
  assert.deepEqual(block.userQuotes, ['我的真实疑问'], '页面按这段原文给“…”加斜体')
  const without = readingBlocks(reading).find(b => b.id === 'section-0')
  assert.equal(without.userQuotes, undefined, '旧结果没有这个字段时照旧按普通引号显示')
})

test('引述标注落在原文块里：换算相对偏移、越界/坏值过滤，和高亮重叠也保留', () => {
  const cite = (over = {}) => ({ quote: '重复的原文。', speaker: '教员', stance: '支持', start: 2, end: 8, ...over })
  const withCitations = { ...reading, sections: reading.sections.map((section, i) => i === 0
    ? { ...section, citations: [
      { ...cite(), check: { status: '疑似断章取义', finding: '原文被截掉后半句。' } },
      cite({ quote: '中间的一段。', speaker: '某人', stance: '批驳', start: 11, end: 17 }),
      cite({ speaker: '   ' }),
      cite({ stance: '胡说' }),
      cite({ start: 0, end: 5 }),
    ] } : section) }
  const source = readingBlocks(withCitations).find(b => b.id === 'source-0')
  assert.deepEqual(source.citations, [{ start: 0, end: 6, speaker: '教员', stance: '支持', quote: '重复的原文。',
    check: { status: '疑似断章取义', finding: '原文被截掉后半句。' } }],
    '只留落在本段原文里的：换成原文块相对偏移，核查结论一起带过来')
  assert.equal(readingBlocks(reading).find(b => b.id === 'source-0').citations, undefined, '旧结果没有这个字段')
  // 和悬停才亮的硬事实高亮重叠时也保留：页面把两种标注切段同时画，不能整条丢掉
  const overlapping = { ...reading, sections: [
    { ...reading.sections[0], highlights: ['重复的原文。'], citations: [cite()] },
    reading.sections[1],
  ] }
  const overlapBlock = readingBlocks(overlapping).find(b => b.id === 'source-0')
  assert.equal(overlapBlock.citations?.length, 1, '重叠的引述仍然要带到页面')
  assert.equal(overlapBlock.highlights?.length, 1, '高亮也仍然在')
  // 页面与样式接线：展开原文时给引述句加浅底，悬停/聚焦出小浮层；正文里不再平铺一行清单
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const page = fs.readFileSync(path.join(root, 'extension', 'guided-reading-page.js'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'extension', 'guided-reading.css'), 'utf8')
  assert.match(page, /decorateSourceAnnotations\(copy, block\)/)
  assert.match(page, /dataset\.cite =/)
  assert.match(page, /dataset\.check/)
  assert.match(page, /dataset\.finding/)
  assert.match(page, /cite-finding/)
  assert.match(page, /source-hit source-cite|'source-hit'.*'source-cite'/, '同一段文字可以同时带高亮和引述两种标注')
  assert.match(css, /\.source-cite \{/)
  assert.doesNotMatch((css.match(/\.source-cite \{([^}]*)\}/) || [])[1] || '', /border-radius/,
    '同一条引述会被高亮边界切成几段，圆角会在每段之间留下接缝（看着像被分成好几段）')
  // 2026-12-10 用户实报"原文高亮和引述高亮冲突"：同一句上两者都有时不能都用底色，
  // 否则谁赢都会盖掉另一条——底色归引述，高亮改画下划线，引述的带子才不会断。
  assert.match(css, /--cite-band:/, '引述底色存成变量，悬停加深和"还原底色"都读同一个值')
  assert.match(css, /\.source-cite\.source-hit\.is-active\s*\{[^}]*text-decoration:\s*underline/, '重叠时高亮用下划线')
  assert.match(css, /\.source-cite\.source-hit\.is-active\s*\{[^}]*background:\s*var\(--cite-band\)/, '重叠时底色还给引述')
  assert.match(css, /\.cite-tip \{/)
  assert.match(css, /\.cite-finding \{/, '核查结论那一行走小一号灰字')
  assert.doesNotMatch(page, /section-citations|处引述/, '不再有"本段引述"那行清单，也不在正文/摘要里报数')
  assert.doesNotMatch(css, /\.section-citations \{/)
})

test('结果页把旧讨论原话与核查角标做出来：原话斜体、角标可跳、跳走还能回来', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const page = fs.readFileSync(path.join(root, 'extension', 'guided-reading-page.js'), 'utf8')
  const html = fs.readFileSync(path.join(root, 'extension', 'guided-reading.html'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'extension', 'guided-reading.css'), 'utf8')
  assert.match(page, /decorateUserQuotes\(copy, block\)/)
  assert.match(page, /decorateCitations\(copy\)/)
  assert.match(page, /sourceByN = new Map\(\(result\.sources \|\| \[\]\)/, '角标只认这份结果里真有的资料编号')
  assert.match(page, /item\.dataset\.n = String\(source\.n\)/, '核查资料条目要能被角标定位')
  assert.match(page, /button\.cite/, '角标渲染成可点的按钮')
  assert.match(page, /jumpToSource\(Number\(cite\.dataset\.n\), cite\)/)
  assert.match(page, /details\.open = true/, '跳过去时展开核查资料')
  assert.match(page, /cite-bracket/, '方括号保留在文字里（备注偏移靠它），只是视觉藏起来')
  assert.match(css, /\.reading-copy \.user-quote \{ font-style: italic;/)
  assert.match(css, /\.reading-copy \.cite-bracket \{ font-size: 0; \}/)
  assert.match(css, /\.sources li\.is-flash/, '跳到的资料条要闪一下')
  // 跳走以后要回得来：记下跳走时的滚动位置，左下角出现「回到刚才的位置」，点击就回去
  assert.ok(html.includes('id="jump-back"'), '结果页要有回头路的按钮')
  assert.match(page, /showJumpBack\(marker \|\| null\)/, '跳之前记下位置')
  assert.match(page, /function jumpTocTo[\s\S]*?showJumpBack\(null\)/, '目录跳段也留回头路')
  assert.match(page, /scroll\.scrollTop = Math\.max\(0, target\.scrollTop\)/, '点返回要回到刚才那一行')
  assert.match(page, /hideJumpBack\(\)/, '手动滚回原处、换视图、删结果时收起')
  assert.match(css, /\.jump-back \{/, '回头按钮的样式')
})

test('第一版已保存结果可在专页展开，无需重新生成或丢掉讲解', () => {
  const source = { text, title: '书', scope: '选中范围', units: readingUnits(text) }
  const content = renderReadingResult({ introduction: reading.introduction, sections: reading.sections }, source)
  const old = { ...reading }; delete old.introduction
  old.sections = old.sections.map(({ kind, from, to, reason }) => ({ kind, from, to, reason }))
  const blocks = readingBlocks(old, content)
  assert.equal(blocks[0].text, '这是完整的引入。')
  assert.equal(blocks[0].markdown, undefined, '旧版结果没有正文字段，只能按纯文本展示')
  assert.equal(blocks.find(b => b.id === 'section-1').text, '第二处完整讲解。')
  assert.equal(blocks.find(b => b.id === 'section-1').title, '后面的转折')
})

test('原文备注跨重新生成保留；讲解备注只属于旧版本，不向新版本挪动', t => {
  const { store, insert } = fixture(t)
  const first = getReadingDocument(store, insert())
  const block = first.blocks.find(b => b.id === 'source-1')
  const raw = changeReadingNote(store, first, { action: 'save', kind: 'source', block: block.id, start: block.start, end: block.start + 3, quote: block.text.slice(0, 3), comment: '我的想法' }).note
  changeReadingNote(store, first, { action: 'save', kind: 'explanation', block: 'intro', start: 0, end: 2, quote: '这是', comment: '讲解这里还不清楚' })
  const secondId = insert({ ...reading, sections: [{ kind: 'read', from: 1, to: 3, title: '改为一个片区', reason: '一起读', body: '新版本讲解' }] })
  let second = getReadingDocument(store, secondId)
  assert.equal(second.notes.length, 1)
  assert.equal(second.notes[0].id, raw.id)
  changeReadingNote(store, second, { ...raw, block: 'source-0', action: 'save', comment: '修改原文备注' })
  assert.equal(getReadingDocument(store, first.id).notes.find(n => n.id === raw.id).comment, '修改原文备注')
  assert.equal(getReadingDocument(store, insert(reading, 'other-book12345')).notes.length, 0)
  changeReadingNote(store, second, { action: 'delete', kind: 'source', id: raw.id })
  second = getReadingDocument(store, secondId)
  assert.equal(second.notes.length, 0)
  assert.equal(getReadingDocument(store, first.id).notes.length, 1)
})

test('备注持久保存，写备注不会插入提问或触发模型；伪造选中文字、越界、空备注均拒绝', t => {
  const { store, insert } = fixture(t)
  const document = getReadingDocument(store, insert())
  const body = { action: 'save', kind: 'explanation', block: 'intro', start: 0, end: 2, quote: '这是', comment: '备注' }
  const count = store.listMessages().length
  for (const extra of [{ quote: '假造' }, { start: -1 }, { end: 99999 }, { comment: '' }, { kind: 'unknown' }, { block: 'missing' }]) assert.throws(() => changeReadingNote(store, document, { ...body, ...extra }))
  changeReadingNote(store, document, body)
  assert.equal(getReadingDocument(store, document.id).notes[0].comment, '备注')
  assert.equal(store.listMessages().length, count)
  assert.equal(store.listMessages().filter(m => m.status === 'pending').length, 0)
  const other = openChatStore(store.file)
  try { assert.equal(getReadingDocument(other, document.id).notes[0].comment, '备注') } finally { other.close() }
  assert.throws(() => getReadingDocument(store, 999999), /未找到/)
})

test('重叠备注和跨新片区的原文备注仍完整显示文字，不重复或删字', () => {
  const block = { kind: 'source', id: 'source-0', start: 10, end: 16, text: '原文一二三四' }
  const notes = [{ id: 'a', kind: 'source', start: 8, end: 13 }, { id: 'b', kind: 'source', start: 12, end: 15 }]
  const segments = noteSegments(block, notes)
  assert.equal(segments.map(s => s.text).join(''), block.text)
  assert.ok(segments.some(s => s.notes.length === 2))
})

// ── 阅读器：这本书有哪些代读、覆盖在原文哪一段 ─────────────────────────────
const anchored = { ...reading, anchors: [{ page: 3, start: 10, end: 40 }, { page: 4, start: 0, end: 12 }] }

test('阅读器拿到这本书的代读摘要：有锚点的给出覆盖段，没有锚点的也保留入口、不夹带正文', t => {
  const { store, insert } = fixture(t)
  const plainId = insert(reading)       // 本次改动前生成的老结果：没有锚点
  const anchoredId = insert(anchored)
  const badId = insert({ ...anchored, anchors: [{ page: 0, start: -1, end: 2 }] })   // 坏锚点 = 画不出范围
  insert(anchored, 'other-book12345')   // 别的书
  const list = listReadingSummaries(store, 'book1234567890')
  assert.deepEqual(list.map(r => r.id), [plainId, anchoredId, badId])
  const found = list.find(r => r.id === anchoredId)
  assert.deepEqual(found.anchors, anchored.anchors)
  assert.equal(found.chars, text.length)
  assert.deepEqual(found.sections.map(s => s.kind), ['pass', 'read'])
  assert.deepEqual(list.find(r => r.id === plainId).anchors, [], '没有锚点就如实给空，不猜位置')
  assert.equal(list.find(r => r.id === plainId).sourceText, text, '老结果要带回原文，阅读器才能在已渲染书页里找回范围')
  assert.deepEqual(list.find(r => r.id === badId).anchors, [], '坏锚点丢弃')
  assert.equal(found.sourceText, undefined, '有锚点的摘要不重复送整篇原文')
  assert.throws(() => listReadingSummaries(store, 'bad'), /编号/)
})

test('覆盖锚点只接受能落在页内的整数；越界、倒序、超长段一律丢弃', () => {
  assert.deepEqual(normalizeReadingAnchors([{ page: 2, start: 4, end: 9 }]), [{ page: 2, start: 4, end: 9 }])
  assert.deepEqual(normalizeReadingAnchors('nope'), [])
  assert.deepEqual(normalizeReadingAnchors([
    { page: 0, start: 0, end: 1 }, { page: 1, start: -1, end: 2 }, { page: 1, start: 5, end: 5 },
    { page: 1, start: 9, end: 3 }, { page: 1.5, start: 0, end: 2 }, { page: 100001, start: 0, end: 2 },
    { page: 1, start: 0, end: 200001 }, { page: 1, start: '0', end: '2' },
  ]), [])
})

test('自主代读交还保存在书籍结果列表，重新打开可恢复简短前情与接读位置', t => {
  const { store } = fixture(t)
  const bookId = 'rd_' + 'a'.repeat(64)
  const resume = { bookId, selectedText: '作者开始讲结果。', anchors: [{ page: 5, start: 12, end: 24 }] }
  const id = store.insertMessage({ conv: bookId, role: 'assistant', content: '调查只覆盖在职者。',
    ts: Date.now(), status: 'ok', payload: { guidedReading: { scope: 'onward', finished: true, runId: 'test-run',
      resume, anchors: [{ page: 4, start: 20, end: 100 }] } } })
  const result = listReadingSummaries(store, bookId).find(r => r.id === id)
  assert.equal(result.content, '调查只覆盖在职者。')
  assert.equal(result.runId, 'test-run')
  assert.deepEqual(result.resume, resume)
  assert.deepEqual(result.anchors, [{ page: 4, start: 20, end: 100 }])
})

test('删除固定代读与自主代读后，列表和直接打开均不可恢复', t => {
  const { store, insert } = fixture(t)
  const bookId = 'book1234567890'
  const fixed = insert()
  const onward = store.insertMessage({ conv: bookId, role: 'assistant', content: '前情。',
    ts: Date.now(), status: 'ok', payload: { guidedReading: { scope: 'onward', finished: true, runId: 'delete-test' } } })
  assert.equal(listReadingSummaries(store, bookId).length, 2)
  for (const id of [fixed, onward]) {
    assert.equal(manageReading(store, id, 'delete-result').ok, true)
    assert.throws(() => getReadingDocument(store, id), /未找到/)
    assert.throws(() => manageReading(store, id, 'regenerate'), /无法恢复/)
  }
  assert.equal(listReadingSummaries(store, bookId).length, 0)
})

test('自主代读原文映射随历史列表恢复，未被摘要丢弃', t => {
  const { store } = fixture(t)
  const bookId = 'rd_' + 'b'.repeat(64)
  const handoff = { version: 1, parts: [{ start: 0, end: 3, kind: 'covered', sourceIds: [1] }], units: [{ id: 1, text: '原句。', kind: 'covered' }] }
  const id = store.insertMessage({ conv: bookId, role: 'assistant', content: '交代。', status: 'ok',
    payload: { guidedReading: { scope: 'onward', finished: true, handoff, anchors: [{ page: 1, start: 0, end: 3 }] } } })
  assert.deepEqual(listReadingSummaries(store, bookId).find(r => r.id === id).handoff, handoff)
})
