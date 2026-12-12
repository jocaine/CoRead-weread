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
