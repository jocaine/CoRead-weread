#!/usr/bin/env node
/**
 * 「39 章」不是这本书的事实（2026-12 用户报）
 *
 * 用户原话："目录它会显示……39 章。但是对于一些书来说，一些是前言，一些是后面的话，
 * 它可能……会有些误导。所以说我们这里不要写章。都写 39。数字就行了。"
 *
 * 电子书的 numPages 是书里的**分段数**（spine 项）：前言、后记、附录各算一个。
 * 把它们报成"39 章"等于替这本书断言它有 39 章 —— 对很多书是错的。
 * 所以凡是显示这个数的地方都不写「章」：
 *   · 目录位置、状态栏：只报数字（PDF 的「页」是真的页，保留）；
 *   · 书库卡片：电子书干脆不报这个数（它既不是页也不是章，文件大小已经说明体量）。
 *
 * 为什么读源码断言而不是跑 DOM：和 reader-toolbar-states.test.js 同一个原因 ——
 * 阅读器页面依赖 pdf.js 与 chrome.* 太多，这个仓库没给它配 DOM 替身。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const src = fs.readFileSync(path.join(ROOT, 'extension', 'reader.js'), 'utf8')

/** 取函数体，并去掉注释 —— 注释里讲这件事不算违规，代码里写才算。 */
function bodyOf(name) {
  const m = new RegExp(`function ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}`).exec(src)
  assert.ok(m, `reader.js 里要有 ${name}()`)
  return m[1].replace(/^\s*\/\/.*$/gm, '')
}

test('目录位置：电子书只报数字，PDF 才写「页」', () => {
  const body = bodyOf('syncTocPosition')
  assert.ok(!/章/.test(body), '目录位置那一行不许再出现「章」')
  assert.match(body, /`\$\{cur\} \/ \$\{total\}`/, '电子书那条路要给裸数字')
  assert.match(body, /`\$\{cur\} \/ \$\{total\} 页`/, 'PDF 仍然是页')
})

test('状态栏：电子书只报数字', () => {
  const body = bodyOf('updatePageInfo')
  assert.ok(!/章/.test(body), '状态栏不许再写「第 X / Y 章」')
  assert.match(body, /currentPage\(\) \+ ' \/ ' \+ bookTotal\(\)/, '电子书/教程书那条路是裸数字')
  assert.match(body, /' 页'/, 'PDF 那条路保留「页」')
})

test('书库卡片：电子书不把分段数写成「章」', () => {
  const body = bodyOf('renderLibrary')
  assert.ok(!/章/.test(body), '书库卡片那一行不许再出现「章」')
  assert.match(body, /b\.format === 'pdf'/, '只有 PDF 才报「N 页」')
})

test('目录面板的标题也不把电子书目录叫「章节目录」', () => {
  // 面板里列的就是这本书自己的目录条目（这本测试书里第一条是「前言」）：
  // 叫「章节目录」等于替它把前言/后记都算成章，和数字那处是同一个毛病。
  const body = bodyOf('openToc')
  assert.ok(!/章/.test(body), '目录面板的标题/空状态里不许再写「章」')
  assert.match(body, /'电子书目录'/, '电子书那一侧改叫「电子书目录」')
  assert.match(body, /'PDF 书签 \+ 页码'/, 'PDF 那一侧照旧（书签 + 页码）')
})

test('没有目录的电子书不替书编「第 N 章」', () => {
  // 分段可能是封面/前言/后记：按序号造章标题就是在猜章节（和 PDF 那条路同一条规矩）。
  const ebook = fs.readFileSync(path.join(ROOT, 'extension', 'reader-ebook.js'), 'utf8')
  assert.ok(!/第 \$\{index \+ 1\} 章/.test(ebook), '不许再按分段编号造章标题')
  assert.match(ebook, /if \(!book\.toc\?\.length\) return \[\]/, '没有目录就返回空，交给滑杆')
})
