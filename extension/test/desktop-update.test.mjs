/**
 * desktop-update.js 的单测：只覆盖纯函数（不碰 fetch / chrome.*）。
 * 运行：node --test extension/test/desktop-update.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { compareVersions, parseDesktopRelease, portablePackageName, selectDesktopUpdate } from '../desktop-update.js'

const sha256 = 'a'.repeat(64)

function manifest(overrides = {}) {
  return {
    version: '2.0.1',
    file: 'CoRead-2.0.1-portable.zip',
    size: 342471992,
    sha256,
    ...overrides,
  }
}

test('compareVersions 按数字逐段比较，不做字符串比较', () => {
  assert.equal(compareVersions('2.0.10', '2.0.9'), 1)
  assert.equal(compareVersions('2.0.1', '2.0.1'), 0)
  assert.equal(compareVersions('1.99.99', '2.0.0'), -1)
})

test('portablePackageName 与发布脚本约定的文件名一致', () => {
  assert.equal(portablePackageName('2.0.1'), 'CoRead-2.0.1-portable.zip')
})

test('parseDesktopRelease 接受合法清单并拼出 OSS 下载地址', () => {
  const release = parseDesktopRelease(manifest())
  assert.equal(release.version, '2.0.1')
  assert.equal(release.file, 'CoRead-2.0.1-portable.zip')
  assert.equal(release.size, 342471992)
  assert.equal(release.sha256, sha256)
  assert.ok(release.url.startsWith('https://'))
  assert.ok(release.url.endsWith('/releases/CoRead-2.0.1-portable.zip'))
})

test('parseDesktopRelease 拒绝版本号、文件名、大小、指纹不合格的清单', () => {
  assert.throws(() => parseDesktopRelease(manifest({ version: 'v2.0.1' })), /版本号/)
  assert.throws(() => parseDesktopRelease(manifest({ file: 'CoRead-2.0.0-portable.zip' })), /对不上/)
  assert.throws(() => parseDesktopRelease(manifest({ file: '../evil.zip' })), /对不上/)
  assert.throws(() => parseDesktopRelease(manifest({ size: 0 })), /大小/)
  assert.throws(() => parseDesktopRelease(manifest({ sha256: 'abc' })), /指纹/)
})

test('selectDesktopUpdate 只在清单版本更新时返回更新', () => {
  assert.equal(selectDesktopUpdate(manifest(), { desktopVersion: '2.0.1' }), null)
  assert.equal(selectDesktopUpdate(manifest(), { desktopVersion: '2.0.2' }), null)
  const update = selectDesktopUpdate(manifest(), { desktopVersion: '2.0.0' })
  assert.equal(update.version, '2.0.1')
  assert.equal(update.installed, true)
  assert.ok(update.url.endsWith('/CoRead-2.0.1-portable.zip'))
  const unknown = selectDesktopUpdate(manifest(), {})
  assert.equal(unknown.installed, false)
})

test('设置页的下载控件和 setup.js 引用的 id 对得上', () => {
  const html = fs.readFileSync(new URL('../setup.html', import.meta.url), 'utf8')
  for (const id of ['install-download', 'install-status', 'install-open', 'update-download', 'update-download-status', 'update-open']) {
    assert.match(html, new RegExp('id="' + id + '"'), 'setup.html 缺少 id=' + id)
  }
})
