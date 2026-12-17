import test from 'node:test'
import assert from 'node:assert/strict'
import { voiceQuoteVariants, matchBookPassages, normalizeForQuote, expandRangeToSentence } from '../voice-quote-match.js'
import { collectSearchBook, findApproximateText } from '../reader-search.js'

const book = texts => ({
  numPages: texts.length,
  getPage: async n => ({
    getTextContent: async () => ({ items: [{ str: texts[n - 1] }] }),
  }),
})

test('候选句：整句保留，同时剥掉口头语和问句尾巴', () => {
  const vars = voiceQuoteVariants('书上说人天生是政治的动物这句话怎么理解')
  assert.ok(vars.includes('人天生是政治的动物'))
  assert.ok(vars.includes(normalizeForQuote('书上说人天生是政治的动物这句话怎么理解')))
})

test('候选句：按标点拆成多个候选，太短的句子丢掉', () => {
  const vars = voiceQuoteVariants('那个未经省察的人生不值得过，哈？')
  assert.ok(vars.includes('未经省察的人生不值得过'))
  assert.ok(vars.includes('那个未经省察的人生不值得过'))
  assert.ok(!vars.includes('哈'))
  assert.deepEqual(voiceQuoteVariants('嗯'), [])
})

test('近似匹配：同音错字、漏字和多出来的问句也能找到原文', async () => {
  const texts = ['人天生是政治的动物，因为人具有语言能力。', '苏格拉底说，未经省察的人生不值得过。']
  const search = await collectSearchBook(book(texts))
  assert.equal(search.cancelled, false)

  for (const speech of [
    '人天生就是政治动物',
    '苏格拉底说未经审查的人生是不值得过的',
    '书上说未经省察的人生不值得过这句话怎么理解',
  ]) {
    const r = findApproximateText(search, speech, { preferPages: [1] })
    assert.equal(r.found, true, speech + ' → ' + r.reason)
    assert.ok(r.anchors.length > 0)
    const found = texts[r.anchors[0].page - 1].slice(r.anchors[0].start, r.anchors[0].end)
    assert.ok(found.length >= 4)
  }
})

test('近似匹配：锚点落在原文字符偏移上（跳过空格标点后能换回原文）', async () => {
  const texts = ['前言  苏格拉底说，未经省察的人生不值得过。']
  const search = await collectSearchBook(book(texts))
  const r = findApproximateText(search, '未经省察的人生不值得过')
  assert.equal(r.found, true)
  assert.equal(texts[0].slice(r.anchor.start, r.anchor.end), '未经省察的人生不值得过')
})

test('近似匹配：跨页原文按页拆成多条锚点', async () => {
  const texts = ['这是引用的开始', '继续到结束']
  const search = await collectSearchBook(book(texts))
  const r = findApproximateText(search, '这是引用的开始继续到结束')
  assert.equal(r.found, true)
  assert.deepEqual(r.anchors, [
    { page: 1, start: 0, end: texts[0].length },
    { page: 2, start: 0, end: texts[1].length },
  ])
})

test('近似匹配：同一句话出现两处时不猜；当前页有其中一处时选当前页', async () => {
  const texts = ['其他地方：全国预算收入占GDP的比重逐步上升。', '书上：全国预算收入占GDP的比重逐步上升。']
  const search = await collectSearchBook(book(texts))
  const speech = '全国预算收入占GDP的比重逐步上升'
  const noPrefer = findApproximateText(search, speech)
  assert.equal(noPrefer.found, false)
  assert.equal(noPrefer.reason, 'ambiguous')

  const pref = findApproximateText(search, speech, { preferPages: [2] })
  assert.equal(pref.found, true)
  assert.equal(pref.anchors[0].page, 2)
})

test('collectSearchBook 只取指定页范围，位置仍按真实页码记', async () => {
  const texts = ['第一页文字内容', '第二页文字内容', '第三页文字内容']
  const search = await collectSearchBook(book(texts), () => true, { from: 2, to: 3 })
  assert.deepEqual(search.pages.map(p => p.page), [2, 3])
  assert.equal(search.text, '第二页文字内容第三页文字内容')
  const r = findApproximateText(search, '第二页文字内容')
  assert.equal(r.found, true)
  assert.deepEqual(r.anchors, [{ page: 2, start: 0, end: texts[1].length }])
})

test('近似匹配：同一页出现两处仍算歧义，不硬选', async () => {
  const texts = ['全国预算收入占GDP的比重逐步上升，又说全国预算收入占GDP的比重逐步上升。']
  const search = await collectSearchBook(book(texts))
  const r = findApproximateText(search, '全国预算收入占GDP的比重逐步上升', { preferPages: [1] })
  assert.equal(r.found, false)
  assert.equal(r.reason, 'ambiguous')
})

test('近似匹配：无关的话和没有文字层的扫描页都不划线', async () => {
  const search = await collectSearchBook(book(['人天生是政治的动物。']))
  assert.equal(findApproximateText(search, '今天天气真不错').reason, 'missing')

  const scanned = await collectSearchBook({ numPages: 2, getPage: async () => ({ getTextContent: async () => ({ items: [] }) }) })
  assert.equal(findApproximateText(scanned, '人天生是政治的动物').reason, 'no-text')
})

test('近似匹配：普通问句不靠常见词撞上无关原文', async () => {
  const search = await collectSearchBook(book(['什么要做这个东西。']))
  // 共享"这个/东西/什么"等常见词，但只覆盖了问句的一小部分，必须不认
  const r = findApproximateText(search, '这个东西到底是什么意思')
  assert.equal(r.found, false)
  assert.equal(r.reason, 'missing')
})

test('近似匹配：夹着评论的转述也能定位到原文，而不是整句硬套', async () => {
  const texts = ['苏格拉底说，未经省察的人生不值得过。']
  const search = await collectSearchBook(book(texts))
  const r = findApproximateText(search, '我觉得作者说的那个未经省察的人生不值得过这句话真的很有道理')
  assert.equal(r.found, true)
  const quote = texts[0].slice(r.anchor.start, r.anchor.end)
  assert.ok(quote.includes('未经省察的人生不值得过'))
})

test('matchBookPassages：分数、重叠与合并行为可预测', () => {
  const text = normalizeForQuote('甲乙丙丁戊己庚辛壬癸')
  const hits = matchBookPassages(text, ['甲乙丙丁戊己庚辛'], { minScore: 0.9, minOverlap: 4 })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].score, 1)
  assert.equal(hits[0].start, 0)
  assert.equal(hits[0].end, 8)

  const weak = matchBookPassages(text, ['完全没有关系的一串字'], { minScore: 0.3, minOverlap: 4 })
  assert.deepEqual(weak, [])
})

test('短命中扩到整句：前一句不吞，后一句不越，右引号带上', () => {
  const raw = '第六章 债务与风险有一对年轻情侣，都在上海的金融行业工作，收入不错。天有不测风云。'
  const start = raw.indexOf('有一对年轻情侣')
  const end = start + '有一对年轻情侣，'.length
  const r = expandRangeToSentence(raw, start, end)
  assert.equal(raw.slice(r.start, r.end), '有一对年轻情侣，都在上海的金融行业工作，收入不错。')

  const q = '他说：“这句话要完整。”下一句。'
  const s = q.indexOf('这句话')
  const e = s + '这句话'.length
  const r2 = expandRangeToSentence(q, s, e)
  assert.equal(q.slice(r2.start, r2.end), '这句话要完整。”')

  // 已经命中到句号时，不能一路扩到下一句
  const done = expandRangeToSentence(raw, start, raw.indexOf('。') + 1)
  assert.equal(raw.slice(done.start, done.end), '有一对年轻情侣，都在上海的金融行业工作，收入不错。')
})

test('短命中扩到整句：跨页时首段只向前扩、末段只向后扩', () => {
  const page1 = '前页讲完了。这是引用的开始'
  const r1 = expandRangeToSentence(page1, page1.indexOf('这是'), page1.length, { forward: false })
  assert.equal(page1.slice(r1.start, r1.end), '这是引用的开始')
  const page2 = '继续到结束。后面还有别的'
  const r2 = expandRangeToSentence(page2, 0, '继续到结束'.length, { backward: false })
  assert.equal(page2.slice(r2.start, r2.end), '继续到结束。')
})
