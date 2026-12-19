#!/usr/bin/env node
/**
 * 相处规则面板（2026-12）：入口从斜杠菜单提到「⋯」菜单，规则变成全局设置。
 * 2026-12-18 重做交互后锁住：
 *   ① 面板入口在，斜杠菜单里的 /相处 项已移除；
 *   ② 面板直接读写本机全局规则，不依赖当前书或对话；
 *   ③ 接收端有 /agreement* 接口且只认扩展页；
 *   ④ 界面克制：一张自适应面板、短文案，不把成本/缓存说明堆在顶部。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const html = fs.readFileSync(path.join(ROOT, 'extension', 'sidebar.html'), 'utf8')
const sidebar = fs.readFileSync(path.join(ROOT, 'extension', 'sidebar.js'), 'utf8')
const receiver = fs.readFileSync(path.join(ROOT, 'receiver', 'index.js'), 'utf8')

test('「⋯ → 相处规则」面板存在，斜杠菜单里的 /相处 项已移除', () => {
  assert.ok(html.includes('id="mm-agreement"'), '设置菜单里要有相处规则入口')
  assert.ok(html.includes('id="agreement-overlay"'), '要有相处规则弹窗')
  assert.ok(html.includes('id="ag-submit-btn"'), '面板要有添加按钮')
  assert.ok(!html.includes('id="ag-direct-btn"'), '不提供绕过 AI 的直接添加入口')
  assert.ok(html.includes('class="ag-sheet"'), '规则与预览是同一张自适应面板')
  assert.ok(html.includes('id="ag-preview"'), '面板里有实时预览')
  assert.ok(html.includes('id="ag-exit-remind"'), '退出时有按需提醒')
  assert.ok(html.includes('AI 会帮你合并重复、指出矛盾'), '用一句短提示说明 AI 会做什么')
  assert.ok(!html.includes('data-cmd="/相处"'), '斜杠命令菜单里不应再有 /相处 项')
})

test('文案克制：解释放在输入框下，不把成本/缓存说明堆在顶部', () => {
  assert.ok(html.includes('AI 会帮你合并重复、指出矛盾；一次可以写多条。'), '输入提示只留一句，告诉用户能做什么')
  assert.ok(!html.includes('缓存失效'), '不再把缓存/token 等实现细节塞进主界面')
  assert.ok(!html.includes('建议一次把要改的规则写完'), '一次性提醒交给退出时按需出现')
  assert.ok(!html.includes('避免重复、矛盾或说不清'), '顶部不再放长段说明')
  assert.ok(html.includes('你希望 AI 怎样和你相处。'), '标题下只用一句 subtitle 说清这是什么')
})

test('面板不依赖当前对话，直接读写全局规则；允许编辑已有条目', () => {
  assert.match(sidebar, /getElementById\('mm-agreement'\)\?\.addEventListener\('click', openAgreementPanel\)/)
  assert.match(sidebar, /fetch\(`\$\{RECEIVER\}\/agreement`/)
  assert.match(sidebar, /\/agreement\/organize/)
  assert.match(sidebar, /\/agreement\/update/)
  assert.match(sidebar, /\/agreement\/delete/)
  assert.match(sidebar, /startAgreementEdit/, '规则条目要能进入编辑态')
  assert.ok(!sidebar.includes("'/agreement/add'"), '不再有直接添加的接口调用')
})

test('接收端提供全局相处规则接口，且只认扩展页', () => {
  const at = receiver.indexOf("=== '/agreement'")
  assert.ok(at > -1, '接收端要有 GET /agreement')
  assert.match(receiver.slice(at, at + 360), /isExtensionOnly\(origin, req\)/, '规则清单只给扩展页')
  for (const route of ['/agreement/organize', '/agreement/update', '/agreement/delete']) {
    const i = receiver.indexOf(`url === '${route}'`)
    assert.ok(i > -1, `接收端要有 ${route}`)
    assert.match(receiver.slice(i, i + 420), /isExtensionOnly\(origin, req\)/, `${route} 只认扩展页`)
  }
})
