import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { onwardHandoffNotes } from '../reader-onward-progress.js'

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const progress = read('reader-onward-progress.js')
const reader = read('reader.js')
const deck = read('reading-deck-host.js')
const css = read('reader.css')
const comments = read('reply-comments.js')

const summary = '前情只有这一句，后面还有第二处。'
const note = (id, text, comment = '') => {
  const startOffset = summary.indexOf(text)
  return { id, text, comment, source: { messageId: 9, startOffset, endOffset: startOffset + text.length, text: summary, format: 'onward-handoff-v1' } }
}

test('交代上的注释角标：只认当前结果、当前全文和选区对得上的，按出现顺序编号', () => {
  const later = note('later', '第二处')
  const earlier = note('earlier', '只有')
  const wrong = [
    { ...note('other-message', '只有'), source: { ...note('x', '只有').source, messageId: 10 } },
    { ...note('other-format', '只有'), source: { ...note('x', '只有').source, format: 'rendered-text-v1' } },
    { ...note('other-summary', '只有'), source: { ...note('x', '只有').source, text: '旧的交代' } },
    { ...note('bad-offset', '只有'), source: { ...note('x', '只有').source, startOffset: -1 } },
    { ...note('wrong-quote', '只有'), source: { ...note('x', '只有').source, startOffset: 0, endOffset: 2 } },
  ]
  assert.deepEqual(onwardHandoffNotes(9, summary, [later, ...wrong, earlier]).map(entry => entry.id), ['earlier', 'later'])
  assert.deepEqual(onwardHandoffNotes(9, summary, [earlier, { ...earlier, comment: '改过' }])[0].comment, '改过', '同一编号只留一份')
  assert.deepEqual(onwardHandoffNotes(9, '换了内容', [earlier]), [])
})

test('PDF 阅读器的交代结果卡只画蓝色编号角标并在注释变化时刷新，定位标记不再叠荧光底色', () => {
  assert.match(progress, /export function onwardHandoffNotes\(/)
  assert.match(progress, /onAddToConversation = null, onLayout = \(\) => \{\}, getActiveRuns, onSelectRun, onStopRun, getAnnotations = null/)
  assert.match(progress, /function paintNoteBadges\(\)/)
  assert.match(progress, /mark\.className = 'rd-onward-note-mark'/)
  assert.match(progress, /badge\.className = 'rd-onward-note-badge'/)
  assert.match(progress, /badge\.textContent = String\(i \+ 1\)/)
  assert.match(progress, /disposeHandoff = renderOnwardHandoff\(chipSummary[^\n]+\n\s+paintNoteBadges\(\)/)
  assert.match(progress, /chipDelete\.hidden = [^\n]+\n\s+positionNoteBadges\(\)/)
  assert.match(progress, /function refreshAnnotations\(\) \{ render\(\) \}/)
  // 点「添加到对话」弹窗期间，发起按钮本身收起；取消后备注按钮还回来。
  // 弹窗定位用隐藏前量好的按钮矩形，不会因按钮收起而跑到屏幕角落。
  assert.match(progress, /const buttonRect = typeof button\.getBoundingClientRect === 'function' \? button\.getBoundingClientRect\(\) : null/)
  assert.match(progress, /const anchor = buttonRect \? \{ getBoundingClientRect: \(\) => buttonRect \} : button/)
  assert.match(progress, /addingSelection = true/)
  assert.match(progress, /hideSelectionAdd\(\)\n\s+if \(chipAdd\) chipAdd\.hidden = true/)
  assert.match(progress, /if \(addingSelection\) \{ hideSelectionAdd\(\); return \}/, '弹窗开着时选区变化不能让按钮重新冒出来')
  assert.match(progress, /chipAdd\.hidden = addingSelection \|\|/)
  assert.match(progress, /if \(succeeded\) hideSelectionAdd\(\)\n\s+else syncSelectionAdd\(\)/)
  assert.match(progress, /event\.target\?\.closest\?\.\('\.rd-onward-selection-add, \.rd-comment-pop'\)\) return/, '点备注弹窗里面不能清掉本次选区')
  // 点角标显示它对应的蓝色范围，再点或点别处熄灭。
  assert.match(progress, /const badge = doc\.createElement\('button'\)/)
  assert.match(progress, /badge\.onclick = \(\) => toggleActiveNote\(note\.id\)/)
  assert.match(progress, /mark\.classList\?\.toggle\('is-note-active'/) 
  assert.match(progress, /if \(event\.target\?\.closest\?\.\('\.rd-onward-note-badge, \.onward-source-preview, \.rd-onward-selection-add, \.rd-comment-pop'\)\) return/, '点角标、原文浮窗、选区浮钮或备注弹窗不能把结果卡收起')
  const collapse = progress.slice(progress.indexOf("if (!expanded || !chip || chip.hidden) return"), progress.indexOf("if (!expanded || !chip || chip.hidden) return") + 500)
  assert.ok(collapse.indexOf('rd-onward-note-badge') < collapse.indexOf('expanded = false'), '必须先放行角标点击，再执行收起')
  const readerView = reader.slice(reader.indexOf('let onwardNoteAnnotations'), reader.indexOf('function updateOnwardRun'))
  assert.match(readerView, /getAnnotations: \(\) => onwardNoteAnnotations/)
  assert.match(readerView, /replyCommentDraftsV1/)
  assert.match(readerView, /key\.startsWith\('readingComment:'\)/)
  assert.match(readerView, /key\.startsWith\('replyCommentSent:'\)/)
  assert.match(readerView, /onwardView\.refreshAnnotations\(\)/)
  assert.match(readerView, /chrome\.storage\.onChanged\?\.addListener/)
})

test('网页/阅读器里的隔离交代卡同样只画角标，并在存储变化后重画', () => {
  assert.match(deck, /mark\.handoff-note-mark\{background:transparent;color:inherit/)
  assert.match(deck, /mark\.handoff-note-mark\.is-note-active\{background:#78baff/)
  assert.match(deck, /badge\.onclick = event => \{/)
  assert.match(deck, /\.handoff-note-badge\{[^}]*background:#0784ff/)
  assert.match(deck, /handoffNotesRefresh = refreshNotes/)
  assert.match(deck, /void refreshNotes\(\)/, '加入对话后立刻按存储重画')
  assert.match(deck, /key\.startsWith\('readingComment:'\) \|\| key\.startsWith\('replyCommentSent:'\)/)
  assert.match(comments, /\['guided-reading-text-v1', 'onward-handoff-v1'\]\.includes\(e\?\.source\?\.format\)/, '发送后的交代注释也存档，角标不消失')
})

test('角标样式与侧栏一致，且不写进摘要文字节点、不再覆盖荧光底色', () => {
  const badge = css.match(/\.rd-onward-note-badge \{([^}]*)\}/)?.[1] || ''
  assert.match(badge, /position: fixed/)
  assert.match(badge, /background: #0784ff/)
  assert.match(badge, /border-radius: 50% 50% 50% 3px/)
  assert.match(css, /\.rd-onward-summary \.rd-onward-note-mark \{[^}]*background: transparent; color: inherit/)
  assert.match(css, /mark\.rd-onward-note-mark\.is-note-active \{[^}]*background: #78baff; color: #111/)
  assert.doesNotMatch(css, /\.rd-onward-summary \.rd-onward-note-mark \{[^}]*rgba\(255, 214, 10/)
  assert.doesNotMatch(progress.match(/function paintNoteBadges\(\)[\s\S]*?\n  \}/)?.[0] || '', /chipSummary\.appendChild/, '角标不能塞进摘要正文')
})
