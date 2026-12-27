import test from 'node:test'
import assert from 'node:assert/strict'
import { sentenceSourceAnchors, sourcePreviewParts } from '../reading-source-preview.js'

test('连续讲解句的荧光范围不混入上句内部标记，同一句多个标记合并', () => {
  const text = '先说背景。租金涨得很快。[原文]人工也贵了。[原文][原文]最后一句。'
  const anchors = sentenceSourceAnchors(text, 3)
  assert.deepEqual(anchors.map(a => ({ text: text.slice(a.start, a.end), hits: a.hits })), [
    { text: '租金涨得很快。', hits: [0] }, { text: '人工也贵了。', hits: [1, 2] },
  ])
})

test('浮窗只带命中处附近原文，远隔摘句分开，高亮不越界', () => {
  const text = '前'.repeat(200) + '命中甲' + '中'.repeat(500) + '命中乙' + '后'.repeat(200)
  const parts = sourcePreviewParts(text, [{ start: 200, end: 203 }, { start: 703, end: 706 }])
  assert.equal(parts.length, 2)
  assert.deepEqual(parts.flatMap(p => p.pieces.filter(s => s.highlighted).map(s => s.text)), ['命中甲', '命中乙'])
  assert.ok(parts.flatMap(p => p.pieces).reduce((n, p) => n + p.text.length, 0) < text.length)
  assert.deepEqual(sourcePreviewParts(text, [{ start: -1, end: 2 }]), [])
})
