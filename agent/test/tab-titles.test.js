#!/usr/bin/env node
/**
 * 浏览器标签页标题（2026-12）
 *
 * 用户实报：打开 PDF 阅读器后，浏览器标签上只有「CoRead 阅读器」，
 * 开着多本书时分不清哪个标签是哪一本；视频代读的独立结果页也应直接显示是哪支视频。
 *
 * 这个文件盯住：
 *   ① PDF 阅读器打开一本书后，标签标题是「书名 · CoRead 阅读器」（PDF 元数据标题优先，回落文件名）；
 *   ② 回书库 / 打开失败恢复默认标题，不残留上一本；
 *   ③ 视频代读的独立标签页打开瞬间就带上视频标题，结果取回后用 result.title 校准；
 *   ④ 标题从侧栏列表 → 后台 → 结果页一路传下去，编码正确。
 *
 * 跑法：node agent/test/tab-titles.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const read = (name) => fs.readFileSync(path.join(ROOT, 'extension', name), 'utf8')
const reader = read('reader.js')
const guided = read('guided-reading-page.js')
const worker = read('service_worker.js')
const sidebar = read('sidebar.js')

/** 取一个顶层函数的源码（函数体内部的右括号都带缩进，顶格的 } 才是函数结束） */
function fnSource(src, name) {
  const m = new RegExp('(?:async )?function ' + name + '\\([\\s\\S]*?\\n\\}').exec(src)
  assert.ok(m, name + ' 应该存在')
  return m[0]
}

/** 把纯函数放进独立的 document 替身里跑，验证真实输出而不只是源码字样 */
function bindTitleWriter(src, name, constants) {
  const document = { title: '' }
  const make = new Function('document', constants + '\n' + fnSource(src, name) + '; return ' + name)
  const fn = make(document)
  return { document, write: (arg) => { fn(arg); return document.title } }
}

test('reader.html 的默认标题与 JS 里的默认常量一致', () => {
  const htmlTitle = /<title>([^<]+)<\/title>/.exec(read('reader.html'))
  assert.ok(htmlTitle, 'reader.html 要有 <title>')
  const constant = /const READER_TAB_TITLE = '([^']+)'/.exec(reader)
  assert.ok(constant, 'reader.js 要定义默认标签标题')
  assert.equal(constant[1], htmlTitle[1])
})

test('PDF 标签标题：优先完整书名，空值回落默认，不把换行带进标签', () => {
  const title = /const READER_TAB_TITLE = '([^']+)'/.exec(reader)[1]
  const { write } = bindTitleWriter(reader, 'setReaderTabTitle', 'const READER_TAB_TITLE = ' + JSON.stringify(title))
  assert.equal(write('置身事内 中国政府与经济发展'), '置身事内 中国政府与经济发展 · ' + title)
  assert.equal(write('  置身事内.pdf  '), '置身事内.pdf · ' + title)
  assert.equal(write('第一行\n第二行'), '第一行 第二行 · ' + title)
  assert.equal(write(''), title)
  assert.equal(write(null), title)
})

test('打开 PDF：文件名一拿到就写标签，读到元数据后再换成完整书名', () => {
  const openBytes = fnSource(reader, 'openBytes')
  const nameAt = openBytes.indexOf("state.name = name || '未命名.pdf'")
  const firstWrite = openBytes.indexOf('setReaderTabTitle(state.name)')
  assert.ok(nameAt >= 0, 'openBytes 要先记下文件名')
  assert.ok(firstWrite > nameAt, '标签标题要在 state.name 赋值之后立刻写入')
  assert.ok(firstWrite < openBytes.indexOf("els.status.textContent = '正在打开…'"), '不能等 PDF 解析完才写标签')

  const loadDocument = fnSource(reader, 'loadDocument')
  const fallbackAt = loadDocument.indexOf('if (!state.bookTitle) state.bookTitle = state.name')
  const finalWrite = loadDocument.indexOf('setReaderTabTitle(state.bookTitle)')
  assert.ok(fallbackAt >= 0, '没有元数据标题时要回落到文件名')
  assert.ok(finalWrite > fallbackAt, '元数据读完后要用 state.bookTitle 校准标签')

  const openFile = fnSource(reader, 'openFile')
  assert.ok(openFile.indexOf('setReaderTabTitle(file.name)') >= 0, '选完文件、读字节之前就应显示文件名')
  assert.ok(openFile.indexOf('setReaderTabTitle(file.name)') < openFile.indexOf('await file.arrayBuffer()'))
})

test('从书库 / 深链打开时，取书之前先把书名写上标签', () => {
  const openFromLibrary = fnSource(reader, 'openFromLibrary')
  const writeAt = openFromLibrary.indexOf('setReaderTabTitle(book.name)')
  assert.ok(writeAt >= 0, '从书库打开要先显示书名')
  assert.ok(writeAt < openFromLibrary.indexOf("fetch(RECEIVER_URL + '/reader-book-file"), '标题写入要早于取文件')

  const openParam = fnSource(reader, 'handleOpenParam')
  assert.ok(openParam.indexOf("u.searchParams.get('name')") >= 0)
  assert.ok(openParam.indexOf('setReaderTabTitle(pendingName)') >= 0)
  assert.ok(openParam.indexOf('setReaderTabTitle(pendingName)') < openParam.indexOf('await loadLibrary()'), '深链带书名时不用等书库接口')
})

test('回书库 / 换书 / 打开失败时恢复默认标题，不残留上一本', () => {
  const closeDoc = fnSource(reader, 'closeDoc')
  assert.ok(closeDoc.indexOf("setReaderTabTitle('')") >= 0, 'closeDoc 必须恢复默认标签标题')
  const showLibrary = fnSource(reader, 'showLibrary')
  assert.ok(showLibrary.indexOf('closeDoc()') >= 0, '回到书库会走 closeDoc')
  const failOpen = fnSource(reader, 'failOpen')
  assert.ok(failOpen.indexOf('closeDoc()') >= 0, '打开失败会走 closeDoc')
})

test('代读结果页：书名 / 视频标题 · 代读 · CoRead，空值回落默认', () => {
  const { write } = bindTitleWriter(guided, 'setReadingTabTitle', '')
  assert.equal(write('这本书为什么值得读'), '这本书为什么值得读 · 代读 · CoRead')
  assert.equal(write(' 一支带读视频  '), '一支带读视频 · 代读 · CoRead')
  assert.equal(write(''), '代读 · CoRead')
  assert.equal(write(null), '代读 · CoRead')
  const render = fnSource(guided, 'render')
  assert.ok(render.indexOf('setReadingTabTitle(result.title)') >= 0, '结果取回后要按 result.title 校准')
  assert.ok(!/document\.title\s*=/.test(render), '标题只走一个函数，别在 render 里另写一份')
})

test('代读独立标签：打开瞬间先用列表页带来的标题，嵌入 iframe 不抢外层标签', () => {
  const early = /if \(!embedded\) \{\s*const initialTitle = pageParams\.get\('title'\) \|\| ''\s*if \(initialTitle\.trim\(\)\) setReadingTabTitle\(initialTitle\)\s*\}/.exec(guided)
  assert.ok(early, '非嵌入页打开时要立刻用 URL 的 title 写标签')
  assert.ok(guided.indexOf(early[0]) < guided.indexOf('result = await request()'), '提前写标题要早于接口返回')
})

test('视频标题从侧栏列表一路传到结果页，并做 URL 编码', () => {
  assert.ok(/row\.dataset\.title = String\(v\.title \|\| ''\)/.test(sidebar), '视频列表行要带上标题')
  assert.ok(/openVideoReadingResult\(id, row\?\.dataset\?\.title \|\| ''\)/.test(sidebar), '点击行时把标题传给打开函数')
  assert.ok(/async function openVideoReadingResult\(id, title = ''\)/.test(sidebar))
  assert.ok(/action: 'openReadingResultPage', messageId: id, title/.test(sidebar), '后台消息要带 title')
  assert.ok(/typeof msg\.title === 'string'/.test(worker), '后台要校验 title 类型')
  assert.ok(/url \+= '&title=' \+ encodeURIComponent\(title\)/.test(worker), '标题进 URL 前必须编码')
  assert.ok(/chrome\.runtime\.getURL\('guided-reading\.html'\) \+ '\?id=' \+ id/.test(worker))
})
