import test from 'node:test'
import assert from 'node:assert/strict'
import { readingInsetBox } from '../reading-inset-position.js'

const pageRect = { left: 0, top: 0, width: 800, height: 1000 }
const line = (left, top, width, height = 20) => ({ left, top, right: left + width, bottom: top + height, width, height })

test('下方放得下：接在段落最后一行下面，两侧各多铺 12px', () => {
  const box = readingInsetBox([line(100, 200, 600), line(100, 230, 400)], pageRect, 120)
  assert.deepEqual(box, { left: 88, top: 258, width: 624 })
})

test('下方放不下：翻到这段上方，不压正在读的段落', () => {
  const box = readingInsetBox([line(100, 800, 600), line(100, 830, 400)], pageRect, 160)
  assert.equal(box.top, 800 - 160 - 8)
  assert.equal(box.left, 88)
})

test('上下都放不下：夹在页内底部，不许出血到页外', () => {
  const box = readingInsetBox([line(100, 100, 600), line(100, 900, 600)], pageRect, 400)
  assert.equal(box.top, 1000 - 400 - 4)
  assert.ok(box.top + 400 <= 1000)
})

test('多栏/零宽矩形不影响左右边界', () => {
  const box = readingInsetBox([line(60, 200, 300), line(420, 200, 300), line(0, 0, 0, 0)], pageRect, 80)
  assert.equal(box.left, 48)
  assert.equal(box.width, 732 - 48)
})

test('贴着页边时不会铺出页外', () => {
  const box = readingInsetBox([line(0, 200, 800)], pageRect, 80)
  assert.equal(box.left, 0)
  assert.equal(box.width, 800)
})

test('自主代读：块落在界线上方，给分隔线与标签留出 40px，不压住该自己读的那段', () => {
  const box = readingInsetBox([line(100, 500, 600), line(100, 530, 500)], pageRect, 120, { above: true })
  assert.equal(box.top, 500 - 120 - 40)
  assert.equal(box.left, 88)
})

test('界线上方放不下时退到下方，仍不出页', () => {
  const box = readingInsetBox([line(100, 60, 600)], pageRect, 120, { above: true })
  assert.equal(box.top, 80 + 8)
})

test('有真实行边界时贴着上一行下沿收，绝不切在字中间', () => {
  // 上一行文字底边在 460；块高 120，应当收在 460-4 的下方
  const box = readingInsetBox([line(100, 500, 600)], pageRect, 120, { above: true, gapTop: 460 })
  assert.equal(box.top, 460 - 4 - 120)
})

test('没有行边界时退回固定 40px', () => {
  const box = readingInsetBox([line(100, 500, 600)], pageRect, 120, { above: true })
  assert.equal(box.top, 500 - 40 - 120)
})

test('没有锚点矩形时不硬摆位置', () => {
  assert.equal(readingInsetBox([], pageRect, 80), null)
  assert.equal(readingInsetBox(null, pageRect, 80), null)
})
