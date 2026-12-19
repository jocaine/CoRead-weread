/**
 * installer/publish/index.mjs 的单测：只测纯函数，不上传 OSS。
 * 运行：node --test extension/test/publish-release-map.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto'

import { buildExtensionRelease, extensionReleaseObjectName, packageManifestObjectName, signReleaseText } from '../../installer/publish/index.mjs'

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

test('安装包清单对象名按 Windows 程序版本区分（update.ps1 取 packages/<版本>.json 与其 .sig）', () => {
  assert.equal(packageManifestObjectName('2.0.4'), 'releases/packages/2.0.4.json')
  assert.throws(() => packageManifestObjectName('../latest'), /版本号/)
})

test('signReleaseText 对清单原始 UTF-8 文本做 RSA-SHA256 签名：私钥签、公钥验，改一个字节就不通过', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const text = JSON.stringify({ version: '2.0.4', sha256: 'a'.repeat(64) }, null, 2) + '\n'
  const signature = signReleaseText(text, privateKey)
  const ok = verify('sha256', Buffer.from(text, 'utf8'), publicKey, Buffer.from(signature, 'base64'))
  assert.equal(ok, true)
  const altered = text.replace('2.0.4', '2.0.5')
  assert.equal(verify('sha256', Buffer.from(altered, 'utf8'), publicKey, Buffer.from(signature, 'base64')), false)
  // 公钥不能当私钥用：拿公钥签出来的东西不是官方签名
  assert.throws(() => signReleaseText(text, publicKey))
})

test('发版工作流：一次发版打两个包（便携包 + 商店扩展包），两个 zip 各自成为 Actions 产物，GitHub Release 只挂便携包', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(wf, /node installer\/pack-store-extension\.cjs/, '工作流要在便携包之后打商店扩展包')
  assert.match(wf, /name: browser-store-extension/, '商店扩展包要有自己的 Actions 产物名')
  assert.match(wf, /installer\/build\/out\/\*-browser-store\.zip/)
  assert.match(wf, /installer\/build\/out\/\*-portable\.zip/)
  assert.doesNotMatch(wf, /files: installer\/build\/out\/\*\.zip/, 'GitHub Release 不能把商店包也挂给普通用户')
  // 商店扩展包脚本不再限定"末位奇数"：扩展版本按正常规则进位（可能是偶数，比如现在的 2.0.2）
  const store = fs.readFileSync(path.join(root, 'installer', 'pack-store-extension.cjs'), 'utf8')
  assert.doesNotMatch(store, /13579/, '不能再限定扩展版本末位为奇数')
  assert.match(store, /扩展版本必须是三段数字/)
  const local = path.join(root, 'installer', 'Build-Release.cmd')
  assert.equal(fs.existsSync(local), true, '本地一次打两个包的入口要在')
  assert.equal(fs.readFileSync(local).some(b => b > 0x7f), false, 'Build-Release.cmd 必须纯 ASCII')
})
