import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { saveZlibAuth, loadZlibAuth, clearZlibAuth } from '../lib/zlib-auth.js'
import { getZlibAuthCookies, clearZlibAuthCookies } from '../lib/zlib.js'

test('Z-Library 登录态落盘后可读回；只收账号相关 Cookie', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-zlib-auth-'))
  const file = path.join(dir, 'zlib-auth.json')
  try {
    clearZlibAuthCookies()
    const saved = saveZlibAuth({ remix_userid: 'u1', remix_userkey: 'k1', evil: 'x' }, { file })
    assert.equal(saved.ok, true)
    assert.deepEqual(saved.names.sort(), ['remix_userid', 'remix_userkey'])
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cookies, { remix_userid: 'u1', remix_userkey: 'k1' })
    clearZlibAuthCookies()
    const loaded = loadZlibAuth({ file })
    assert.equal(loaded.ok, true)
    assert.deepEqual(getZlibAuthCookies(), { remix_userid: 'u1', remix_userkey: 'k1' })
    // 空/无账号 Cookie 不覆盖已保存的登录态
    assert.equal(saveZlibAuth({ foo: 'bar' }, { file }).ok, false)
    assert.deepEqual(getZlibAuthCookies(), { remix_userid: 'u1', remix_userkey: 'k1' })
    clearZlibAuth({ file })
    assert.equal(fs.existsSync(file), false)
    assert.deepEqual(getZlibAuthCookies(), {})
  } finally {
    clearZlibAuthCookies()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
