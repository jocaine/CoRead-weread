import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const sidebarHtml = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const readingHtml = fs.readFileSync(new URL('../guided-reading.html', import.meta.url), 'utf8')
const readingSource = fs.readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')

test('随身共读有 PDF / 网页 HTML 的发送格式选项，默认选中 PDF，切换走配置接口并写清生效时机', () => {
  assert.match(sidebarHtml, /data-qq-format="pdf"[^>]*aria-pressed="true"[^>]*>PDF</)
  assert.match(sidebarHtml, /data-qq-format="html"[^>]*aria-pressed="false"[^>]*>网页 HTML</)
  assert.ok(sidebarHtml.includes('id="qq-format-note"'))
  assert.ok(sidebarSource.includes('async function setQqAutoShareFormat(format)'))
  assert.ok(sidebarSource.includes('postQqConfig({ autoShareFormat: format })'))
  assert.ok(sidebarSource.includes("document.querySelectorAll('[data-qq-format]')"))
  assert.match(sidebarSource, /从下一份新完成的代读开始/)
  assert.match(sidebarSource, /网页版可看原文、换外观，离线也能用/) 
})

test('登录后页面说明已记住账号、下次自动尝试登录，凭据失效仍会回到扫码', () => {
  assert.ok(sidebarSource.includes('下次打开会自动尝试登录，凭据失效时再扫码'))
  assert.ok(sidebarSource.includes('s.autoLoginSaved'))
})

test('代读结果菜单保留 PDF，新增手动发送 HTML 到 QQ；请求带格式而非按 PDF 处理', () => {
  assert.match(readingHtml, /data-action="export-pdf">导出 PDF</)
  assert.match(readingHtml, /data-action="send-pdf" hidden>发送 PDF 到 QQ…</)
  assert.match(readingHtml, /data-action="send-html" hidden>发送 HTML 到 QQ…</)
  assert.match(readingSource, /item\.hidden = !isVideo/)
  assert.ok(readingSource.includes("action === 'send-html'"))
  assert.ok(readingSource.includes("const format = action === 'send-html' ? 'html' : 'pdf'"))
  assert.ok(readingSource.includes("/guided-reading/export-reading"))
  assert.ok(readingSource.includes('{ id: result.id, targetQq, format }'))
})
