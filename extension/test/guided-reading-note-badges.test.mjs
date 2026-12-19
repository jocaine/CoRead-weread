import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { notesInReadingOrder } from '../guided-reading-model.js'

const page = fs.readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')
const css = fs.readFileSync(new URL('../guided-reading.css', import.meta.url), 'utf8')
const sidebarComments = fs.readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')

test('代读注释角标按结果页出现顺序编号：先块顺序，再块内位置', () => {
  const blocks = [{ id: 'intro', kind: 'explanation' }, { id: 'section-0', kind: 'explanation' }, { id: 'source-0', kind: 'source' }, { id: 'section-1', kind: 'explanation' }]
  const notes = [
    { id: 'c', block: 'section-1', kind: 'explanation', start: 20, end: 30 },
    { id: 'b', block: 'section-0', kind: 'explanation', start: 50, end: 60 },
    { id: 'a', block: 'section-0', kind: 'explanation', start: 5, end: 9 },
    { id: 'src', block: 'source-0', kind: 'source', start: 100, end: 140 },
    { id: 'stale', block: 'section-0', kind: 'source', start: 0, end: 3 },
    { id: 'gone', block: 'source-full', kind: 'source', start: 0, end: 3 },
  ]
  assert.deepEqual(notesInReadingOrder(notes, blocks).map(n => n.id), ['a', 'b', 'src', 'c'])
  assert.deepEqual(notes.map(n => n.id), ['c', 'b', 'a', 'src', 'stale', 'gone'], '不改入参数组顺序')
})

test('角标贴在选区最后一个字的右上方；最后一个字离开可读区域时只隐藏角标', () => {
  const start = page.indexOf('function placeNoteBadge(')
  const end = page.indexOf('/** 同一条注释可能跨多个文字节点', start)
  assert.ok(start > 0 && end > start)
  const place = vm.runInNewContext(page.slice(start, end) + '; placeNoteBadge')
  const bounds = { left: 0, top: 40, right: 320, bottom: 500 }
  const anchor = { left: 120, top: 100, right: 134, bottom: 118 }
  assert.deepEqual({ ...place({ anchor, height: 26, bounds }) }, { left: 136, top: 82 })
  assert.equal(place({ anchor: { ...anchor, top: 30, bottom: 48 }, height: 26, bounds }), null)
  assert.equal(place({ anchor: null, height: 26, bounds }), null)
})

test('代读结果页真实画出蓝色编号角标，并随滚动/布局刷新和注释更新', () => {
  assert.match(page, /notesInReadingOrder, emphasisHtml/, '编号顺序用共用规则')
  assert.match(page, /function paintNoteBadges\(\)/)
  assert.match(page, /const badge = make\('button', 'note-badge', String\(i \+ 1\)\)/)
  assert.match(page, /noteBadgeLayer\.appendChild\(badge\)/)
  assert.match(page, /for \(const block of result\.blocks\) paintNotes\(block\)\n\s+paintNoteBadges\(\)/, '每次刷新注释后重建角标')
  assert.match(page, /function positionNoteBadges\(\)/)
  assert.match(page, /function queueNoteBadges\(\)/)
  assert.match(page, /reading-scroll'\).addEventListener\('scroll', \(\) => \{\n\s+paintProgress\(\)\n\s+syncTopbar\(\)\n\s+queueNoteBadges\(\)/)
  assert.match(page, /window\.addEventListener\('resize', \(\) => \{[^\n]*queueNoteBadges\(\) \}\)/)
  assert.match(page, /new ResizeObserver\(queueNoteBadges\)\.observe\(\$\('reading-document'\)\)/)
  const cssBadge = css.match(/\.note-badge \{([^}]*)\}/)?.[1] || ''
  assert.match(cssBadge, /position: fixed/)
  assert.match(cssBadge, /background: #0784ff/)
  assert.match(cssBadge, /border-radius: 50% 50% 50% 3px/)
  assert.match(page, /const placed = anchor && placeNoteBadge\(\{ anchor, height: badge\.offsetHeight \|\| 26, bounds \}\)/)
  assert.match(page, /for \(const mark of document\.querySelectorAll\('\.reading-copy mark\[data-note\]'\)\) mark\.classList\.toggle\('is-note-active'/, '点角标打开注释时对应原文范围亮蓝')
  assert.match(css, /\.reading-copy mark\[data-note\]\.is-note-active \{[^}]*background: #78baff; color: #111/)
})

test('发送后角标不消失：侧栏存档已发送的代读注释，结果页合并草稿、待接手与已发送三路', () => {
  assert.match(sidebarComments, /const sentReadingPrefix = 'replyCommentSent:'/)
  assert.match(sidebarComments, /function rememberSentReading\(entries\)/)
  const importBlock = sidebarComments.slice(sidebarComments.indexOf('importHistory(items) {'), sidebarComments.indexOf('snapshot() {', sidebarComments.indexOf('importHistory(items) {')))
  assert.match(importBlock, /entries\.forEach\(entry => sent\.set\(entry\.id, entry\)\)\n\s+rememberSentReading\(entries\)/)
  const commitBlock = sidebarComments.slice(sidebarComments.indexOf('commit(snapshot) {'), sidebarComments.indexOf('sourceIds()', sidebarComments.indexOf('commit(snapshot) {')))
  assert.match(commitBlock, /rememberSentReading\(snapshot\.entries\)/)
  const refresh = page.slice(page.indexOf('async function refreshConversationNotes()'), page.indexOf("chrome.storage.onChanged?.addListener", page.indexOf('async function refreshConversationNotes()')))
  assert.match(refresh, /key\.startsWith\('replyCommentSent:'\)/)
  assert.match(refresh, /entries\.set\(value\.id, value\)/)
  assert.match(refresh, /sent: !!a\.sent/)
  assert.match(page, /\$\('note-comment'\)\.readOnly = sent/)
  assert.match(page, /\$\('note-save'\)\.hidden = sent/)
  assert.match(page, /if \(saving \|\| !pendingNote \|\| pendingNote\.sent\) return/)
})

test('角标不写进正文文字节点：只包文字，不改变备注与选区之间的字符偏移', () => {
  const paint = page.slice(page.indexOf('function paintNoteBadges()'), page.indexOf('/**\n * 原文块的两种标注', page.indexOf('function paintNoteBadges()')))
  assert.doesNotMatch(paint, /reading-copy.*append|appendChild\(.*copy|textContent\s*=/, '角标不能塞进正文节点')
  assert.match(paint, /noteBadgeLayer\.appendChild\(badge\)/)
})
