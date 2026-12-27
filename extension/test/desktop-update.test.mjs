/**
 * desktop-update.js 的单测：覆盖纯函数；fetch 用替身拦截，不访问真实的 OSS 和 chrome.*。
 * 运行：node --test extension/test/desktop-update.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  compareVersions, extensionReleaseUrl, fetchDesktopRelease, packageManifestUrl, parseDesktopRelease,
  parseExtensionRelease, portablePackageName, prepareDesktopDownload, selectDesktopUpdate,
} from '../desktop-update.js'

const sha256 = 'a'.repeat(64)

// 用当前发布私钥签出的固定测试夹具（私钥不入库，签名只用于单测验签路径）。
const SIGNED_RELEASE_TEXT = "{\n  \"extensionVersion\": \"2.0.2\",\n  \"desktop\": {\n    \"version\": \"2.0.4\",\n    \"file\": \"CoRead-2.0.4-portable.zip\",\n    \"size\": 348010607,\n    \"sha256\": \"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\"\n  }\n}\n"
const SIGNED_RELEASE_SIG = "OnsQi+rzZNsgpd35cu1pIqNbGcXFCGXy8X4N1CLEHUJrJUtc+N64s8FG0I2ipRk4OLlm34BEHbyzyPFu5Xxu2hSY/4k4+w6K5uTH6HKALUNds1HuU+n8A2YgmgWaQiu2la5sxvD2JXVS6WqcixMHpECzrlghAkdhzG+FVkQSyhdZ8Qmjr/s/zDEvWXwD1lDVfKmgthXhunnraYr0/2WREb34jqyIH7zcS17A5yMaOPxjh43WthKBO5MPKD8cFHW3Jnzo0JHhibGgh1IYOosKVF1oKi/c1C93oOOieW+x3wwQhEqqDgGrU6eFLS0AkKHVd8+ehcReYFMUpnU5qzq1lO89jUTOjOLyah8D8+1U+MlIwF7272U2AlCvIpy/8Am+G9J66x9qd8TydbXayAWCNStlxyA/uWuk5uHkUkEertW7naLrYsbFmwXqBvPRUSjzg3KOrUt3PVZ8haDx9Snl6ZscZUJxSTovst45LW9WVID5iqTqbcFbSaSsrgLL7aBpalkNYmHoUfKKpWMqNMAdE8wHrOvJPb47ZW3hqVD3TKoDyvoLGb8eQryjSwVYSqP4TNwiZtdQtmLaNcJJZ582NqsStmknqGr+JSGp82/0becr7KBr9bA4YbzirXRkYtUJ6uL0G5PAMqIGcPiF2EEggBDqJlGAM+6Ob4hssCFZGYo="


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
  assert.equal(extensionReleaseUrl('2.0.2'), 'https://coread-real.oss-cn-beijing.aliyuncs.com/releases/extensions/2.0.2.json')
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

test('fetchDesktopRelease 用扩展自己的版本号请求配套清单，并先验证 .sig 签名', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    const u = String(url)
    calls.push({ url: u, options })
    if (u.endsWith('.sig')) return { ok: true, text: async () => SIGNED_RELEASE_SIG + '\n' }
    return { ok: true, text: async () => SIGNED_RELEASE_TEXT }
  }
  try {
    const release = await fetchDesktopRelease('2.0.2')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].url, extensionReleaseUrl('2.0.2'))
    assert.equal(calls[1].url, extensionReleaseUrl('2.0.2') + '.sig')
    assert.ok(!calls[0].url.endsWith('/latest.json'))
    assert.equal(calls[0].options.cache, 'no-store')
    assert.equal(calls[1].options.cache, 'no-store')
    assert.equal(release.version, '2.0.4')
    assert.equal(release.file, 'CoRead-2.0.4-portable.zip')
    assert.ok(release.url.endsWith('/releases/CoRead-2.0.4-portable.zip'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchDesktopRelease 遇到缺签名、坏签名、被改过的清单都拒绝，不拿 latest.json 顶替', async () => {
  const originalFetch = globalThis.fetch
  const serve = (manifestResponse, sigResponse) => {
    globalThis.fetch = async (url) => String(url).endsWith('.sig') ? sigResponse() : manifestResponse()
  }
  try {
    serve(() => ({ ok: false, status: 404 }), () => ({ ok: true, text: async () => SIGNED_RELEASE_SIG }))
    await assert.rejects(() => fetchDesktopRelease('2.0.2'), /配套清单/)
    serve(() => ({ ok: true, text: async () => SIGNED_RELEASE_TEXT }), () => ({ ok: false, status: 404 }))
    await assert.rejects(() => fetchDesktopRelease('2.0.2'), /签名/)
    // 清单被改了一个字符：签名对不上，必须在解析前拒绝
    serve(() => ({ ok: true, text: async () => SIGNED_RELEASE_TEXT.replace('2.0.4', '9.9.9') }), () => ({ ok: true, text: async () => SIGNED_RELEASE_SIG }))
    await assert.rejects(() => fetchDesktopRelease('2.0.2'), /签名校验失败/)
    // 签名有效但内容对应的不是当前扩展版本：验签通过后仍由 parseExtensionRelease 拒绝
    serve(() => ({ ok: true, text: async () => SIGNED_RELEASE_TEXT }), () => ({ ok: true, text: async () => SIGNED_RELEASE_SIG }))
    await assert.rejects(() => fetchDesktopRelease('2.0.3'), /不是当前扩展版本/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('packageManifestUrl 按版本给出 update.ps1 要验签的安装包清单地址', () => {
  assert.equal(packageManifestUrl('2.0.4'), 'https://coread-real.oss-cn-beijing.aliyuncs.com/releases/packages/2.0.4.json')
  assert.throws(() => packageManifestUrl('../latest'), /版本号/)
})

test('设置页用扩展自己的版本号去查配套清单', () => {
  const setup = fs.readFileSync(new URL('../setup.js', import.meta.url), 'utf8')
  assert.match(setup, /const extensionVersion = chrome\.runtime\.getManifest\(\)\.version/)
  assert.equal((setup.match(/fetchDesktopRelease\(extensionVersion\)/g) || []).length, 2)
  assert.doesNotMatch(setup, /fetchDesktopRelease\(\s*\)/)
})

test('prepareDesktopDownload 只给本扩展发往发布源的请求设置可识别的 User-Agent', async () => {
  const previous = globalThis.chrome
  let request = null
  globalThis.chrome = {
    runtime: { id: 'test-extension-id', getManifest: () => ({ version: '2.0.8' }) },
    declarativeNetRequest: { updateSessionRules: async value => { request = value } },
  }
  try {
    await prepareDesktopDownload()
    assert.deepEqual(request.removeRuleIds, [1724010])
    const rule = request.addRules[0]
    assert.equal(rule.id, 1724010)
    assert.deepEqual(rule.action, {
      type: 'modifyHeaders',
      requestHeaders: [{ header: 'User-Agent', operation: 'set', value: 'CoRead-Client/2.0.8' }],
    })
    assert.deepEqual(rule.condition.initiatorDomains, ['test-extension-id'])
    assert.deepEqual(rule.condition.requestDomains, ['coread-real.oss-cn-beijing.aliyuncs.com'])
    assert.ok(rule.condition.resourceTypes.includes('xmlhttprequest'))
    assert.ok(rule.condition.resourceTypes.includes('other'), 'chrome.downloads.download 的请求类型是 other')
  } finally {
    globalThis.chrome = previous
  }
})

test('设置页下载整包前先装好请求标识规则', () => {
  const setup = fs.readFileSync(new URL('../setup.js', import.meta.url), 'utf8')
  const prepare = setup.indexOf('await prepareDesktopDownload()')
  const download = setup.indexOf('chrome.downloads.download(')
  assert.ok(prepare >= 0, 'setup.js 没有调用 prepareDesktopDownload')
  assert.ok(download >= 0 && prepare < download, 'prepareDesktopDownload 必须在 chrome.downloads.download 之前调用')
})
