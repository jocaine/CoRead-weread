#!/usr/bin/env node
/**
 * QQ 专用自由对话的删除保护（2026-12-20 用户定调）。
 * 运行：node --test agent/test/qq-conversation-guard.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readQqConversationKey, isQqConversation } from '../../receiver/qq-conversation-guard.js'

const QQ_KEY = '__coread_free_aaaaaaaa__'

function tmpConfig(obj) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-guard-'))
  const file = path.join(d, 'qq.json')
  if (obj !== undefined) fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj))
  return { d, file }
}

test('readQqConversationKey：读 qq.json 的 conversationKey；缺文件/坏 JSON/非自由 key 都当没有', () => {
  const a = tmpConfig({ enabled: false, conversationKey: QQ_KEY })
  assert.equal(readQqConversationKey(a.file), QQ_KEY, '开关没开也认这场是 QQ 专用对话')
  const b = tmpConfig({ conversationKey: 'not-a-free-key' })
  assert.equal(readQqConversationKey(b.file), '', '非法 key 不认')
  const c = tmpConfig({ conversationKey: '__coread_free_mode__' })
  assert.equal(readQqConversationKey(c.file), '', '旧版默认自由对话 key 不认')
  const d = tmpConfig('{broken')
  assert.equal(readQqConversationKey(d.file), '', '坏 JSON 不抛错，当没有')
  const e = tmpConfig()
  assert.equal(readQqConversationKey(e.file), '', '配置文件不存在当没有')
  const f = tmpConfig({ conversationKey: QQ_KEY })
  assert.equal(isQqConversation(f.file, QQ_KEY), true, 'QQ 专用那场命中')
  assert.equal(isQqConversation(f.file, '__coread_free_bbbbbbbb__'), false, '别的自由对话不命中')
  assert.equal(isQqConversation(f.file, ''), false, '空 key 不命中')
  for (const x of [a, b, c, d, e, f]) { try { fs.rmSync(x.d, { recursive: true, force: true }) } catch {} }
})

test('receiver 接线：列表标记、删除闸、闲置列表、自动整理闸都在', () => {
  const src = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
  assert.match(src, /deletable: !isQqConversation\(QQ_CONFIG_FILE, c\.key\)/, '列表条目带 deletable:false')
  const delAt = src.indexOf("if (action === 'delete')")
  assert.ok(delAt > 0)
  const delBlock = src.slice(delAt, delAt + 700)
  assert.match(delBlock, /isQqConversation\(QQ_CONFIG_FILE, key\)/, 'delete 分支先过 QQ 闸')
  assert.match(delBlock, /QQ 专用对话不能删除/)
  const idleAt = src.indexOf("'/idle-conversations'")
  const idleBlock = src.slice(idleAt, src.indexOf("'/free-conversations'", idleAt))
  assert.match(idleBlock, /isQqConversation\(QQ_CONFIG_FILE, c\.key\)\) continue/, '闲置列表跳过 QQ 专用对话')
  const conAt = src.indexOf("url === '/free-consolidate'")
  const conBlock = src.slice(conAt, conAt + 1500)
  assert.match(conBlock, /isQqConversation\(QQ_CONFIG_FILE, key\)/, '自动整理入口先过 QQ 闸')
  assert.match(conBlock, /不参与自动整理/)
  assert.match(idleBlock, /title: idleBookTitle\(key\)/, '读书讨论带书名，弹窗才指名得到会话')
  assert.match(idleBlock, /isVideoConversationKey\(key\)/, '视频对话有自己的删除/收口路径，不进闲置清单')
  assert.match(idleBlock, /key === '_common' \|\| key === '_meta'/, '公共栈不是一场对话')
  assert.match(conBlock, /data\.manual === true/, '手动整理可从清单明确发起')
  assert.match(conBlock, /\(!manual && Date\.now\(\) - lastAt < 14 \* 86_400_000\)/, '自动整理仍受 14 天门槛约束')
})
