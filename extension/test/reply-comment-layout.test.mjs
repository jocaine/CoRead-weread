import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')
const choose = vm.runInNewContext(source.slice(0, source.indexOf('// 回复选区')) + '\nchooseReplyCommentBadge')
const base = { anchor: { left: 120, top: 100, right: 134, bottom: 118 }, height: 26, bounds: { left: 0, top: 0, right: 320, bottom: 500 } }

test('末尾附近有其他文字或角标也不改放置方向', () => {
  const crowded = { ...base, textRects: [base.anchor], occupied: [base.anchor], railRight: 306 }
  assert.equal(JSON.stringify(choose(base)), JSON.stringify(choose(crowded)))
  assert(choose(base).left > base.anchor.right)
  assert(choose(base).top < base.anchor.top)
})

test('末尾离开可见区：隐藏角标，不钉在滚动区域边缘', () => {
  assert.equal(choose({ ...base, bounds: { ...base.bounds, top: 105 } }), null)
  assert.equal(choose({ ...base, bounds: { ...base.bounds, bottom: 110 } }), null)
})

test('末尾靠近右侧边缘也不退到别处，保留与最后一个字的关系', () => {
  const p = choose({ ...base, anchor: { left: 290, top: 100, right: 306, bottom: 118 } })
  assert(p.left > 306)
})
