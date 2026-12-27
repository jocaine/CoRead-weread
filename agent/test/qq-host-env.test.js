import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildQqHostEnv, qqHostProfileDir } from '../../receiver/qq-host-env.js'

test('QQ 代管环境：运行环境目录指向 qq-profile，不再读共享的 Public 登录配置', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-host-env-'))
  try {
    const runtimeDir = path.join(dir, 'runtime')
    const napcatDir = path.join(dir, 'napcat')
    const baseEnv = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' }
    const env = buildQqHostEnv({ runtimeDir, napcatDir, baseEnv })
    const profile = qqHostProfileDir(runtimeDir)
    assert.equal(profile, path.join(runtimeDir, 'qq-profile'))
    assert.equal(env.USERPROFILE, profile)
    assert.equal(env.HOME, profile)
    assert.equal(env.PUBLIC, path.join(profile, 'Public'))
    assert.equal(env.APPDATA, path.join(profile, 'AppData', 'Roaming'))
    assert.equal(env.LOCALAPPDATA, path.join(profile, 'AppData', 'Local'))
    assert.equal(env.TEMP, path.join(profile, 'Temp'))
    assert.equal(env.TMP, env.TEMP)
    for (const key of ['USERPROFILE', 'PUBLIC', 'APPDATA', 'LOCALAPPDATA', 'TEMP']) {
      assert.ok(fs.existsSync(env[key]), key + ' 目录应提前建好：' + env[key])
      assert.ok(env[key] === profile || env[key].startsWith(profile + path.sep), key + ' 必须落在 qq-profile 内')
    }
    // 隔离后的 PUBLIC 下没有共享的 UserDataInfo.ini，QQNT 才会退回自己的 profile 找 Documents。
    assert.equal(fs.existsSync(path.join(env.PUBLIC, 'Documents', 'Tencent', 'QQ', 'UserDataInfo.ini')), false)
    assert.equal(env.SystemRoot, baseEnv.SystemRoot, '其余系统环境变量原样继承')
    assert.equal(env.PATH, baseEnv.PATH)
    assert.equal(baseEnv.USERPROFILE, undefined, '不修改调用方传入的环境对象')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('QQ 代管环境：NapCat 的注入与入口环境变量仍指向组件目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-host-napcat-'))
  try {
    const napcatDir = path.join(dir, 'napcat')
    const env = buildQqHostEnv({ runtimeDir: path.join(dir, 'runtime'), napcatDir, baseEnv: {} })
    assert.equal(env.NAPCAT_PATCH_PACKAGE, path.join(napcatDir, 'qqnt.json'))
    assert.equal(env.NAPCAT_LOAD_PATH, path.join(napcatDir, 'loadNapCat.js'))
    assert.equal(env.NAPCAT_INJECT_PATH, path.join(napcatDir, 'NapCatWinBootHook.dll'))
    assert.equal(env.NAPCAT_LAUNCHER_PATH, path.join(napcatDir, 'NapCatWinBootMain.exe'))
    assert.equal(env.NAPCAT_MAIN_PATH, path.join(napcatDir, 'napcat.mjs'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
