import test from 'node:test'
import assert from 'node:assert/strict'
import { sourcePopoverBox } from '../source-popover-position.js'

const viewport = { width: 390, height: 440 }
const size = { width: 366, height: 360 }
const line = (left, top, right, bottom) => ({ left, top, right, bottom })
function assertClear(box, rects, view = viewport) {
  assert.ok(box)
  assert.ok(box.left >= 12 && box.top >= 12)
  assert.ok(box.left + box.width <= view.width - 12)
  assert.ok(box.top + box.height <= view.height - 12)
  for (const r of rects) assert.ok(box.left >= r.right || box.left + box.width <= r.left
    || box.top >= r.bottom || box.top + box.height <= r.top, '浮窗不能与任一讲解行重叠')
}

test('窄窗上下均放不下完整原文时，缩短浮窗，不硬挤回讲解上', () => {
  const rects = [line(20, 220, 320, 242), line(20, 250, 320, 272), line(20, 280, 210, 302)]
  const box = sourcePopoverBox(rects, size, viewport)
  assertClear(box, rects)
  assert.equal(box.side, 'above')
  assert.ok(box.maxHeight < size.height)
})

test('加粗将一句拆成多个元素时，避让整句全部行，不只避让悬停的两个字', () => {
  const rects = [line(20, 180, 50, 204), line(50, 180, 320, 204), line(20, 210, 320, 234), line(20, 240, 280, 264)]
  const box = sourcePopoverBox(rects, size, viewport)
  assertClear(box, rects)
})

test('有侧边空间就放在整句旁边；上方足够时翻到上方', () => {
  const rects = [line(20, 290, 320, 430)]
  const wide = { width: 1000, height: 600 }
  const side = sourcePopoverBox(rects, { width: 420, height: 360 }, wide)
  assert.equal(side.side, 'right'); assertClear(side, rects, wide)
  const above = sourcePopoverBox([line(20, 380, 320, 410)], { width: 366, height: 120 }, viewport)
  assert.equal(above.side, 'above'); assertClear(above, [line(20, 380, 320, 410)])
})

test('已滚出屏幕的行不占空间；完全没有安全区域时不制造遮挡浮窗', () => {
  const rects = [line(20, -60, 320, -30), line(20, 20, 320, 50)]
  const box = sourcePopoverBox(rects, { width: 366, height: 120 }, viewport)
  assert.equal(box.side, 'below'); assertClear(box, rects)
  assert.equal(sourcePopoverBox([line(0, 0, 390, 440)], size, viewport), null)
  assert.equal(sourcePopoverBox([], size, viewport), null)
})

test('有动作按钮时浮窗选位要让开按钮；实在让不开才退回首选位置', () => {
  const wide = { width: 900, height: 700 }
  const anchor = line(100, 160, 460, 215)
  const button = line(100, 275, 200, 310)
  const box = sourcePopoverBox([anchor], { width: 420, height: 150 }, wide, { avoid: [button] })
  assert.ok(box)
  assertClear(box, [anchor], wide)
  assert.ok(box.left >= button.right || box.left + box.width <= button.left
    || box.top >= button.bottom || box.top + box.height <= button.top, '浮窗不能盖住「添加到对话」按钮')
  assert.equal(box.side, 'right', '下方会压按钮时改放整句右边')
  // 窄窗里四个方向都腾不出不压按钮的位置：退回原来的选位，浮窗不能因此消失。
  const cramped = [line(20, 220, 320, 242), line(20, 250, 320, 272), line(20, 280, 210, 302)]
  const without = sourcePopoverBox(cramped, size, viewport)
  const withAvoid = sourcePopoverBox(cramped, size, viewport, { avoid: [line(0, 0, 390, 440)] })
  assert.deepEqual(withAvoid, without)
})

test('结果卡优先把原文浮窗放左边：左边够就收窄放左侧，上下再空也不主动翻面', () => {
  const rect = line(600, 300, 900, 330)
  const wide = { width: 1200, height: 800 }
  const box = sourcePopoverBox([rect], { width: 420, height: 200 }, wide, { placement: 'left' })
  assert.equal(box.side, 'left', '即使下方和上方都有足够空间，也不能放到上下')
  assert.equal(box.left + box.width, rect.left - 12, '浮窗右边贴着整句左边，留 12px 间隙')
  assert.equal(box.width, 420)
  assert.ok(box.top >= 12 && box.top + box.height <= wide.height - 12)

  const cramped = sourcePopoverBox([line(260, 300, 900, 330)], { width: 420, height: 200 }, wide, { placement: 'left' })
  assert.equal(cramped.side, 'left')
  assert.equal(cramped.left, 12, '左边空间不够时收窄，不把右边推到屏幕外')
  assert.equal(cramped.width, 260 - 12 - 12)
  assert.equal(cramped.maxHeight, 360, '收窄后文字可能换更多行，允许在窗口内滚动')
})

test('左边放不下可读宽度时仍要弹出：回落到上下等不压整句的位置，不再静默消失', () => {
  const rect = line(20, 300, 900, 330)
  const wide = { width: 1200, height: 800 }
  const box = sourcePopoverBox([rect], { width: 420, height: 200 }, wide, { placement: 'left' })
  assert.ok(box, '左边不够宽不能直接返回 null——窄窗/嵌页里的黄线句子会因此点不开')
  assert.notEqual(box.side, 'left')
  assertClear(box, [rect], wide)
})

test('回归：1024 宽的结果页（默认字号）仍能弹出原文浮窗', () => {
  const view = { width: 1024, height: 800 }
  const padding = Math.max(24, Math.min(64, 0.06 * view.width))
  const contentWidth = Math.min(view.width, 17 * 39 + 2 * padding)
  const contentLeft = (view.width - contentWidth) / 2 + padding
  const sentence = [line(contentLeft, 300, view.width - padding, 330)]
  const box = sourcePopoverBox(sentence, { width: Math.min(420, view.width - 24), height: 300 }, view, { placement: 'left' })
  assert.ok(box, '默认 1024 宽窗口里左侧只剩 156.5px，必须回落到其它候选位置')
  assertClear(box, sentence, view)
})

test('代读结果页与交代卡片的原文浮窗都传左置要求', async () => {
  const fs = await import('node:fs')
  const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')
  assert.match(read('guided-reading-page.js'), /placeSourcePopover\(sourceTip, activeSourceMarks, \{ avoid, placement: 'left' \}\)/)
  assert.match(read('onward-handoff-view.js'), /placeSourcePopover\(tip, \[anchor\], \{ avoid, placement: 'left' \}\)/)
})
