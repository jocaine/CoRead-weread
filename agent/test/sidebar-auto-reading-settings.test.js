#!/usr/bin/env node
/**
 * 自动代读设置：三个平台来回切，界面不许忽长忽短（2026-12 用户报）
 *
 * 用户原话："把小红书 B 站 抖音换成 tab 了……点到抖音的时候，整个下面界面的长度会变长
 * 一点点，这就很差了。另外运行说明这块摆放的也很有问题。"
 *
 * 根因（2026-12 实测，430px 宽下）：
 *   · B 站 / 小红书 / 抖音 的说明文字分别占 1 / 3 / 2 行，原先把 textContent 换成当前平台那条，
 *     工具箱高度跟着内容走（573 → 621 → 597）。
 *   · 运行说明是底部一个 <details>，在主按钮下面，展开还会把面板撑高。
 *
 * 现在：
 *   · 三个平台的说明/运行说明都渲染出来、叠在同一格（CSS grid + visibility），
 *     只显示当前平台那条 —— 占位高度恒等于最长那条，切换平台时工具箱不动。
 *   · 运行说明改成「代读平台」标题右侧的浮层（popover）：打开不占版面、不把表单往下挤，
 *     浮层落在平台切换条下方，平台条一直看得见、点得着。
 *
 * 为什么读源码：和 sidebar 其余测试一样，这份仓库没有给侧栏配 DOM 替身。
 * 真正验高度的是扩展页面本身（用无头 Chromium 量过：三平台均为 564px）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const html = fs.readFileSync(path.join(ROOT, 'extension', 'sidebar.html'), 'utf8')
const js = fs.readFileSync(path.join(ROOT, 'extension', 'favorite-settings.js'), 'utf8')

test('平台说明：三份都渲染、叠在同一格，只显示当前平台那条', () => {
  assert.match(js, /for \(const box of \[description, helpCopy\]\)/, '说明要一次性渲染三条、叠起来')
  assert.doesNotMatch(js, /el\('description'\)\.textContent =/, '不许再直接改 textContent（高度会跟着行数变）')
  assert.match(html, /\.nb-favorite-description \{ display: grid;[\s\S]*?visibility: hidden;[\s\S]*?p\[data-active="true"\] \{ visibility: visible; \}/,
    'CSS 要叠在同一格并只显示当前那条')
})

test('运行说明是浮层：打开不改变工具箱高度，也不把表单往下挤', () => {
  assert.match(html, /popovertarget="nb-favorite-help-panel"/, '入口按钮要指向浮层')
  assert.match(html, /<div id="nb-favorite-help-panel"[^>]*\bpopover\b/, '运行说明本体是 popover')
  assert.doesNotMatch(html, /<details class="nb-favorite-help"/, '底部那截可展开的运行说明已下线')
  assert.match(js, /const top = Math\.round\(site\.getBoundingClientRect\(\)\.bottom \+ 8\)/,
    '浮层落在平台切换条下方：平台条一直看得见、点得着')
})
