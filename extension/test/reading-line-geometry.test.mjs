import test from 'node:test'
import assert from 'node:assert/strict'
import {
  readingLineRects, readingParagraphRects,
  pagePercent, pagePercentOffset, pagePercentClamp, setFlagTop, setFlagLeft, placeAiFlag,
} from '../reading-line-geometry.js'

test('同一行的碎文字合并，换行、段间空隙、双栏保持分开', () => {
  const rect = (left, top, width, height = 16) => ({ left, top, width, height })
  const lines = readingLineRects({ getClientRects: () => [
    rect(30, 20, 60), rect(90, 20, 40),
    rect(30, 44, 100),
    rect(30, 86, 100), rect(240, 86, 100),
    rect(30, 110, 0),
  ] }, { left: 10, top: 10 })
  assert.deepEqual(lines, [
    { left: 20, top: 10, width: 100, height: 16 },
    { left: 20, top: 34, width: 100, height: 16 },
    { left: 20, top: 76, width: 100, height: 16 },
    { left: 230, top: 76, width: 100, height: 16 },
  ])
})
test('重叠的文字矩形不会重复画，空范围不产生标记', () => {
  assert.deepEqual(readingLineRects({ getClientRects: () => [] }, { top: 0, left: 0 }), [])
  const lines = readingLineRects({ getClientRects: () => [
    { left: 0, top: 0, width: 100, height: 16 },
    { left: 0, top: 0, width: 100, height: 16 },
  ] }, { top: 0, left: 0 })
  assert.equal(lines.length, 1)
})

test('段内相邻行并成一块，段间空隙和双栏不并', () => {
  const lines = [
    { left: 20, top: 10, width: 100, height: 16 },
    { left: 20, top: 34, width: 100, height: 16 },
    { left: 20, top: 76, width: 100, height: 16 },
    { left: 230, top: 76, width: 100, height: 16 },
  ]
  assert.deepEqual(readingParagraphRects(lines), [
    { left: 20, top: 10, width: 100, height: 40 },
    { left: 20, top: 76, width: 100, height: 16 },
    { left: 230, top: 76, width: 100, height: 16 },
  ])
})

test('没有行就没有段', () => {
  assert.deepEqual(readingParagraphRects([]), [])
})

// ── 页内坐标 → 百分比（缩放时标记跟着页面走，2026-12-10 修"缩放后标记漂移"）──────
test('页面尺寸已知时，纵向位置写成百分比而不是像素快照', () => {
  const page = { width: 1000, height: 2000 }
  assert.equal(pagePercent(100, page), '5.000%')
  assert.equal(pagePercent(0, page), '0.000%')
  // 横向要保留"离正文左边固定 20px"这类边距
  assert.equal(pagePercentOffset(300, page, -20, 'width'), 'calc(30.000% - 20px)')
  assert.equal(pagePercentOffset(300, page, 0, 'width'), '30.000%')
  // 页面变窄时不能跑出页外
  assert.equal(pagePercentClamp(50, page, -120, 2, 'width'), 'max(2px, calc(5.000% - 120px))')
})

test('页面尺寸量不到时退回像素（单测/首帧没有布局也能工作）', () => {
  assert.equal(pagePercent(100, { width: 0, height: 0 }), null)
  assert.equal(pagePercentOffset(100, null, -4), null)
  assert.equal(pagePercentClamp(100, { height: 0 }, -20, 4, 'width'), null)
})

test('小旗同时记像素基线与百分比，互斥避让才既有像素偏移又能跟随缩放', () => {
  const flag = { style: {}, dataset: {} }
  setFlagTop(flag, 200, { height: 2000 })
  assert.equal(flag.style.top, '10.000%')
  assert.equal(flag.dataset.topPx, '200')
  assert.equal(flag.dataset.topPct, '10.00000')
  setFlagLeft(flag, 300, { width: 1000 }, -120)
  assert.equal(flag.style.left, 'max(2px, calc(30.000% - 120px))')
  // 没有布局时退回旧行为，保证单测与首帧不炸
  const noLayout = { style: {}, dataset: {} }
  setFlagTop(noLayout, 200, { top: 0, left: 0 })
  assert.equal(noLayout.style.top, '200px')
  assert.equal(noLayout.dataset.topPx, '200')
  assert.equal(noLayout.dataset.topPct, undefined)
  setFlagLeft(noLayout, 300, { top: 0, left: 0 }, -120)
  assert.equal(noLayout.style.left, '180px')
})

// ── 页边小旗的响应式摆法（2026-12-10：窄页边时不能横穿竖线）──────────────
function fakeFlag() {
  const classes = new Set()
  return {
    style: {}, dataset: {}, innerHTML: '',
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name) },
    },
  }
}

test('页边够宽：小旗保持完整两行、右端离竖线 14px', () => {
  const wrap = fakeFlag()
  const flag = fakeFlag()
  placeAiFlag(wrap, flag, {
    pageRect: { width: 1000, height: 2000 }, textLeft: 200, top: 100,
    sideOffset: -132, railOffset: -32, narrowText: '查看结果',
  })
  assert.equal(wrap.style.width, '86px')
  assert.equal(wrap.style.left, '6.800%', '左端 = 正文左边 200 - 132 = 68px')
  assert.equal(wrap.classList.contains('is-narrow'), false)
  assert.equal(wrap.classList.contains('is-above'), false)
})

test('页边中等窄：小旗改一行短标签，右端仍不越过竖线', () => {
  const wrap = fakeFlag()
  const flag = fakeFlag()
  placeAiFlag(wrap, flag, {
    pageRect: { width: 1000, height: 2000 }, textLeft: 110, top: 100,
    sideOffset: -132, railOffset: -32, narrowText: '查看结果',
  })
  const width = parseInt(wrap.style.width, 10)
  const left = 2  // 页边不够时贴页面左边
  const railLeft = 110 - 32
  assert.ok(width <= railLeft - left - 8, '旗子右端要停在竖线左侧')
  assert.equal(wrap.classList.contains('is-narrow'), true)
  assert.match(flag.innerHTML, /查看/)
})

test('页边很窄：小旗挪到起点上方并去掉横线', () => {
  const wrap = fakeFlag()
  const flag = fakeFlag()
  placeAiFlag(wrap, flag, {
    pageRect: { width: 1000, height: 2000 }, textLeft: 70, top: 400,
    sideOffset: -132, railOffset: -32, narrowText: '从这里读',
  })
  assert.equal(wrap.classList.contains('is-above'), true, '放不下时挪到行上方')
  assert.equal(wrap.classList.contains('is-narrow'), true)
  assert.equal(wrap.style.top, '18.300%', '400 - 34 = 366px')
  assert.ok(parseInt(wrap.style.width, 10) <= 70 - 32 - 4)
})
