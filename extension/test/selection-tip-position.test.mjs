import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleSelectionBounds, placeSelectionTip } from '../selection-tip-position.js'

const viewport = { width: 800, height: 667 }
const rect = (left, top, right, bottom) => ({ left, top, right, bottom, width: right - left, height: bottom - top })
const size = { width: 220, height: 34 }

test('跨页选区只取当前视口内真正看得见的行，不把屏幕外的底边算进范围', () => {
  const visible = visibleSelectionBounds([
    rect(10, -620, 620, -590),
    rect(94, 80, 640, 104),
    rect(20, 120, 620, 144),
    rect(30, 740, 600, 766),
  ], viewport)
  assert.deepEqual(visible, { left: 20, right: 640, top: 80, bottom: 144, width: 620, height: 64 })
  assert.equal(visibleSelectionBounds([rect(0, -100, 300, -80)], viewport), null, '全部在屏幕外时没有可见锚点')
})

test('动作条贴着可见选区的上方，不再被整块 Range 的屏幕外底边夹到最底下', () => {
  const fullRange = rect(20, -500, 640, 1300)
  const rows = [rect(94, 80, 640, 104), rect(20, 120, 620, 144)]
  const anchor = visibleSelectionBounds(rows, viewport)
  const pos = placeSelectionTip({ anchor, size, viewport })
  assert.deepEqual(pos, { left: 220, top: 38 })
  assert.ok(pos.top < fullRange.bottom, '不会被整块选区巨大的底边带到底部')
})

test('上方放不下放在可见选区下方，上下都放不下贴顶边，不夹到屏幕最底下', () => {
  const topAnchor = visibleSelectionBounds([rect(30, 0, 500, 180)], viewport)
  assert.equal(placeSelectionTip({ anchor: topAnchor, size, viewport }).top, 188)
  const fillsViewport = visibleSelectionBounds([rect(30, 0, 500, 667)], viewport)
  const pos = placeSelectionTip({ anchor: fillsViewport, size, viewport })
  assert.equal(pos.top, 8, '整个视口都是选区时停在上沿，不跑到最底下')
  assert.notEqual(pos.top, viewport.height - size.height - 8)
})

test('左右仍居中并夹在视口内', () => {
  const center = visibleSelectionBounds([rect(300, 100, 500, 130)], viewport)
  assert.equal(placeSelectionTip({ anchor: center, size, viewport }).left, 290)
  const right = visibleSelectionBounds([rect(760, 100, 790, 130)], viewport)
  assert.equal(placeSelectionTip({ anchor: right, size, viewport }).left, 572)
  const left = visibleSelectionBounds([rect(2, 100, 40, 130)], viewport)
  assert.equal(placeSelectionTip({ anchor: left, size, viewport }).left, 8)
})
