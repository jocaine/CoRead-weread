import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const js = readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')
const { chooseReplyCommentPopover } = vm.runInNewContext(
  js.slice(0, js.indexOf('// 回复选区')) + '\n;({ chooseReplyCommentPopover })',
)
const viewport = { width: 360, height: 640 }
const bounds = { left: 0, top: 80, right: 360, bottom: 600 }
const size = { width: 96, height: 32 }
const at = top => ({ left: 40, top, right: 100, bottom: top + 18, width: 60, height: 18 })
const box = (top, anchor = at(top)) => chooseReplyCommentPopover({ anchor, size, viewport, bounds })
const expectBox = (actual, left, top) => {
  assert.ok(actual, '选区在可见范围内时应给出位置')
  assert.equal(actual.left, left)
  assert.equal(actual.top, top)
}

test('滚轮滚动时「添加到对话」跟着被选文字移动，不再停在旧位置或直接消失', () => {
  expectBox(box(320), 40, 280)
  expectBox(box(280), 40, 240)
  expectBox(box(520), 40, 480)
  // 靠近右边仍在视口内时，和改之前一样向左夹住，不跑出侧栏。
  assert.equal(box(320, { left: 330, top: 320, right: 354, bottom: 338, width: 24, height: 18 }).left, 256)
})

test('选区滚出消息区时只是暂时收起，回到可见范围后仍有位置可重新出现', () => {
  assert.equal(box(40), null, '整行滚到消息区上沿之外')
  assert.equal(box(640), null, '整行滚到消息区下沿之外')
  assert.equal(box(62), null, '选区底部刚好贴着上沿、已不可见')
  expectBox(box(70), 40, 30)
  expectBox(box(280), 40, 240)
  assert.equal(box(320, { left: 0, top: 320, right: 0, bottom: 338, width: 0, height: 18 }), null)
})

test('侧栏消息区滚动时评论编辑框跟着所注释的原文重新落位，不关闭也不丢编辑状态', () => {
  const start = js.indexOf("document.addEventListener('scroll'")
  const end = js.indexOf("window.addEventListener('resize'", start)
  assert.ok(start >= 0 && end > start, '找得到滚动处理')
  const scroll = js.slice(start, end)
  assert.match(scroll, /list\.hidden = true/)
  assert.match(scroll, /if \(selection\) positionSelectionPopover\(\)/)
  assert.match(scroll, /if \(editing\) positionEditor\(\)/, '正在写的评论框也要跟着原文走')
  assert.doesNotMatch(scroll, /closeEditor\(\)/, '滚动不能把正在写的评论框关掉')
  assert.doesNotMatch(scroll, /\bclose\(\)/, '滚动不能取消待添加的选区')
  assert.doesNotMatch(scroll, /selection = null/)
  const position = js.slice(js.indexOf('function positionSelectionPopover()'), js.indexOf('function endRect('))
  assert.match(position, /chooseReplyCommentPopover\(\{/)
  assert.match(position, /anchor: selection\.range\.getBoundingClientRect\(\)/)
  assert.match(position, /bounds: msgs\.getBoundingClientRect\(\)/)
  assert.match(position, /if \(!box\) \{ panel\.hidden = true; return false \}/)
  assert.doesNotMatch(position, /selection = null/, '滚出视野只藏面板，保留选区状态')
  assert.match(js, /pinActions\(bubble\.closest\('\.msg-assistant'\)\)\n\s+positionSelectionPopover\(\)/)
  const editor = js.slice(js.indexOf('function positionEditor()'), js.indexOf('function endRect('))
  assert.match(editor, /const range = editing\.range/, '编辑框锚定它正在编辑的那条注释的原文选区')
  assert.match(editor, /anchor: range\.getBoundingClientRect\(\)/)
  assert.match(editor, /chooseReplyCommentPopover\(\{/, '和选区浮层共用不翻面、可见才显示的同向定位规则')
  assert.match(editor, /if \(!box\) \{ editorPanel\.hidden = true; return false \}/)
  assert.doesNotMatch(editor, /editing = null|closeEditor\(\)/, '原文暂时滚出视野不能丢掉编辑状态')
  assert.match(js, /if \(!positionEditor\(\)\) place\(editorPanel, rect\)/, '找不到原文时才退回按按钮定位')
  assert.doesNotMatch(js, /editorGraceUntil/, '不再需要靠宽限期躲开滚动关闭')
})
