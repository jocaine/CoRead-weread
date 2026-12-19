import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const sidebar = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const helper = sidebar.slice(sidebar.indexOf('function displayReplyText'), sidebar.indexOf('function mdToHtml', sidebar.indexOf('function displayReplyText')))
assert.match(helper, /function displayReplyText/)
const sandbox = {}
vm.runInNewContext(helper + '; this.render = displayReplyText', sandbox)

test('侧栏显示回复前去掉 [原文]，不改正常文字、中文引号和其他方括号', () => {
  assert.equal(sandbox.render('一个是切到手的那碗饭吃了多少、剩了多少 [原文]'), '一个是切到手的那碗饭吃了多少、剩了多少')
  assert.equal(sandbox.render('第一句。[原文][原文]\n第二句。[原文]'), '第一句。第二句。')
  assert.equal(sandbox.render('作者引用「原文」和[书]两个词。[1]'), '作者引用「原文」和[书]两个词。[1]')
  assert.equal(sandbox.render(null), '')
})

test('回复渲染入口在解析 Markdown 前过滤标记，避免被当普通文字显示', () => {
  const start = sidebar.indexOf('function mdToHtml(src, sources)')
  assert.match(sidebar.slice(start), /const lines = displayReplyText\(src\)/)
})
