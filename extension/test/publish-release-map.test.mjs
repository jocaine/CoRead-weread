/**
 * installer/publish/index.mjs 的单测：只测纯函数，不上传 OSS。
 * 运行：node --test extension/test/publish-release-map.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { buildExtensionRelease, extensionReleaseObjectName } from '../../installer/publish/index.mjs'

test('配套清单对象名按扩展版本区分，不会覆盖别的扩展版本', () => {
  assert.equal(extensionReleaseObjectName('2.0.2'), 'releases/extensions/2.0.2.json')
  assert.notEqual(extensionReleaseObjectName('2.0.2'), extensionReleaseObjectName('2.0.1'))
  assert.throws(() => extensionReleaseObjectName('../latest'), /扩展版本号/)
  assert.throws(() => extensionReleaseObjectName(''), /扩展版本号/)
})

test('配套清单把扩展版本和本次 Windows 程序发布信息绑在一起', () => {
  const desktop = { version: '2.0.4', file: 'CoRead-2.0.4-portable.zip', size: 348010607, sha256: 'a'.repeat(64) }
  assert.deepEqual(buildExtensionRelease('2.0.2', desktop), { extensionVersion: '2.0.2', desktop })
  assert.throws(() => buildExtensionRelease('v2.0.2', desktop), /扩展版本号/)
})
