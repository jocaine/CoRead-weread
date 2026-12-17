/**
 * desktop-update.js 的单测：覆盖纯函数；fetch 用替身拦截，不访问真实的 OSS 和 chrome.*。
 * 运行：node --test extension/test/desktop-update.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  compareVersions, extensionReleaseUrl, fetchDesktopRelease, parseDesktopRelease,
  parseExtensionRelease, portablePackageName, selectDesktopUpdate,
} from '../desktop-update.js'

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

test('extensionReleaseUrl 按扩展版本取配套清单，版本号不合法直接拒绝', () => {
  assert.equal(extensionReleaseUrl('2.0.2'), 'https://coread.oss-cn-beijing.aliyuncs.com/releases/extensions/2.0.2.json')
  assert.throws(() => extensionReleaseUrl('../latest'), /扩展版本号/)
  assert.throws(() => extensionReleaseUrl(''), /扩展版本号/)
})

test('parseExtensionRelease 只接受与当前扩展版本一致、且字段齐全的配套清单', () => {
  const desktop = manifest({ version: '2.0.4', file: 'CoRead-2.0.4-portable.zip' })
  const parsed = parseExtensionRelease({ extensionVersion: '2.0.2', desktop }, '2.0.2')
  assert.equal(parsed.extensionVersion, '2.0.2')
  assert.equal(parsed.desktop.version, '2.0.4')
  assert.ok(parsed.desktop.url.endsWith('/releases/CoRead-2.0.4-portable.zip'))
  assert.throws(() => parseExtensionRelease({ extensionVersion: '2.0.3', desktop }, '2.0.2'), /不是当前扩展版本/)
  assert.throws(() => parseExtensionRelease({ desktop }, '2.0.2'), /前端版本号/)
  assert.throws(() => parseExtensionRelease({ extensionVersion: '2.0.2', desktop: { ...desktop, sha256: 'abc' } }, '2.0.2'), /指纹/)
  assert.throws(() => parseExtensionRelease(null, '2.0.2'), /前端版本号/)
})

test('fetchDesktopRelease 用扩展自己的版本号请求配套清单，而不是 latest.json', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options })
    return {
      ok: true,
      json: async () => ({ extensionVersion: '2.0.2', desktop: manifest({ version: '2.0.4', file: 'CoRead-2.0.4-portable.zip' }) }),
    }
  }
  try {
    const release = await fetchDesktopRelease('2.0.2')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, extensionReleaseUrl('2.0.2'))
    assert.ok(!calls[0].url.endsWith('/latest.json'))
    assert.equal(calls[0].options.cache, 'no-store')
    assert.equal(release.version, '2.0.4')
    assert.equal(release.file, 'CoRead-2.0.4-portable.zip')
    assert.ok(release.url.endsWith('/releases/CoRead-2.0.4-portable.zip'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchDesktopRelease 拿不到配套清单或版本对不上时报错，不拿 latest.json 顶替', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({ ok: false, status: 404 })
    await assert.rejects(() => fetchDesktopRelease('2.0.2'), /配套清单/)
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ extensionVersion: '2.0.1', desktop: manifest() }) })
    await assert.rejects(() => fetchDesktopRelease('2.0.2'), /不是当前扩展版本/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('设置页用扩展自己的版本号去查配套清单', () => {
  const setup = fs.readFileSync(new URL('../setup.js', import.meta.url), 'utf8')
  assert.match(setup, /const extensionVersion = chrome\.runtime\.getManifest\(\)\.version/)
  assert.equal((setup.match(/fetchDesktopRelease\(extensionVersion\)/g) || []).length, 2)
  assert.doesNotMatch(setup, /fetchDesktopRelease\(\s*\)/)
})
