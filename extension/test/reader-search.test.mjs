import test from 'node:test'
import assert from 'node:assert/strict'
import { findUniqueText } from '../reader-search.js'

const book = texts => ({ numPages: texts.length, getPage: async n => ({
  getTextContent: async () => ({ items: [{ str: texts[n - 1] }] }),
}) })

test('旧引用可跨过未渲染的前一百页，空白不改变原始偏移', async () => {
  const texts = Array(126).fill('其他内容')
  texts[125] = '前言 所以不管 有没有政府扶持，要害都不是重复建设。'
  const r = await findUniqueText(book(texts), '所以不管有没有政府扶持，要害都不是重复建设。')
  assert.equal(r.found, true)
  assert.equal(r.anchor.page, 126)
  assert.equal(texts[125].slice(r.anchor.start, r.anchor.end), '所以不管 有没有政府扶持，要害都不是重复建设。')
})
test('同页或跨页出现完整同文时，不猜位置', async () => {
  for (const texts of [['重复的原文重复的原文'], ['重复的原文', '重复的原文']]) {
    assert.equal((await findUniqueText(book(texts), '重复的原文')).reason, 'ambiguous')
  }
})
test('完整匹配而非仅比较前40个字', async () => {
  const prefix = '同'.repeat(40)
  const r = await findUniqueText(book([prefix + '错误', prefix + '正确']), prefix + '正确')
  assert.equal(r.anchor.page, 2)
})
test('换书期间取消查找，不返回旧书位置', async () => {
  let current = true
  const doc = book(['目标原文'])
  const getPage = doc.getPage
  doc.getPage = async n => { current = false; return getPage(n) }
  assert.equal((await findUniqueText(doc, '目标原文', () => current)).reason, 'cancelled')
})
test('跨三页的长引用按全书匹配，落在起始页且偏移不越页', async () => {
  const texts = ['页首 这是引用的开始', '引用在第二页继续', '最后到第三页结束']
  const r = await findUniqueText(book(texts),
    '这是引用的开始 引用在第二页继续 最后到第三页结束')
  assert.equal(r.found, true)
  assert.deepEqual(r.anchor, { page: 1, start: 3, end: '页首 这是引用的开始'.length })
  assert.equal(r.anchors.length, 3)
  assert.equal(r.anchors.map(a => texts[a.page - 1].slice(a.start, a.end)).join(''),
    '这是引用的开始引用在第二页继续最后到第三页结束')
})
test('跨页同文也计入重复，不能只检查各页内部', async () => {
  const r = await findUniqueText(book(['引用的', '完整原文', '引用的完整原文']), '引用的完整原文')
  assert.equal(r.reason, 'ambiguous')
})
test('跨页范围跳过空页，末页只画到引用结束处', async () => {
  const r = await findUniqueText(book(['前言引用开始', '', '引用结束后记']), '引用开始引用结束')
  assert.deepEqual(r.anchors, [{ page: 1, start: 2, end: 6 }, { page: 3, start: 0, end: 4 }])
})
