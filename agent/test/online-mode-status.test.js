import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseOnlineModeEnabled, readOnlineModeStatus } from '../../receiver/online-mode-status.js'

test('在线模式偏好解析：只认 on / 1 / true，缺少或其它值按关闭', () => {
  for (const raw of ['on', 'ON', '1', 'true', ' True ']) assert.equal(parseOnlineModeEnabled(raw), true, raw)
  for (const raw of ['off', '0', 'false', '', null, undefined, 'yes']) assert.equal(parseOnlineModeEnabled(raw), false, String(raw))
})

test('在线模式状态：文件缺失/坏 JSON 不报错，正常读取 enabled 与 lidKeep', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-online-status-'))
  try {
    const pref = path.join(dir, 'online-mode.txt')
    const lid = path.join(dir, 'online-mode-lid.json')
    assert.deepEqual(readOnlineModeStatus(pref, lid), { enabled: false, lidKeep: false })
    fs.writeFileSync(pref, 'on', 'utf8')
    fs.writeFileSync(lid, '{broken', 'utf8')
    assert.deepEqual(readOnlineModeStatus(pref, lid), { enabled: true, lidKeep: false })
    fs.writeFileSync(lid, JSON.stringify({ keep: true, originalAc: 1, changedByUs: true }), 'utf8')
    assert.deepEqual(readOnlineModeStatus(pref, lid), { enabled: true, lidKeep: true })
    fs.writeFileSync(pref, 'off', 'utf8')
    assert.deepEqual(readOnlineModeStatus(pref, lid), { enabled: false, lidKeep: true })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
