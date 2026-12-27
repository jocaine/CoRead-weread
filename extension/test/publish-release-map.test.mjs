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

test('发版工作流：一次发版打两个包，两个 zip 直接挂 Release 附件；不再上传会二次套壳的 Actions artifacts', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.match(wf, /node installer\/pack-store-extension\.cjs/, '工作流要在便携包之后打商店扩展包')
  assert.doesNotMatch(wf, /upload-artifact[\s\S]*?path: installer\/build\/out/,
    '正式发布包不能再传成 Actions artifact（下载时会多套一层 zip）')
  assert.match(wf, /actions\/upload-artifact@v4[\s\S]*?path: installer\/build\/test\/CoRead-\*-test-\*\.zip/,
    '只有手动触发的测试包可以传成 Actions artifact')
  // 两个建 Release 的步骤（有版本说明 / 通用说明）都把 build\out 下所有 zip 挂成附件
  const filesLines = wf.match(/^\s*files: installer\/build\/out\/.*$/gm) || []
  assert.equal(filesLines.length, 2, '两个 Release 步骤都要挂附件')
  for (const line of filesLines) assert.match(line, /files: installer\/build\/out\/\*\.zip$/, '应挂上全部 zip（便携包 + 商店包）')
  // 版本单双号：前端扩展末位保持奇数，后台末位保持偶数
  const source = fs.readFileSync(path.join(root, 'installer', 'extension-source.cjs'), 'utf8')
  const store = fs.readFileSync(path.join(root, 'installer', 'pack-store-extension.cjs'), 'utf8')
  assert.match(source, /扩展版本必须是三段数字/)
  assert.match(source, /扩展版本最后一段必须是奇数/, '扩展版本末位必须是奇数')
  assert.match(store, /CreateFromDirectory/, '商店包保持平铺（manifest.json 在 zip 根），商店才认')
  const local = path.join(root, 'installer', 'Build-Release.cmd')
  assert.equal(fs.existsSync(local), true, '本地一次打两个包的入口要在')
  assert.equal(fs.readFileSync(local).some(b => b > 0x7f), false, 'Build-Release.cmd 必须纯 ASCII')
  // 便携包 zip 必须带顶层文件夹 CoRead-<版本>（用户解到 D:\ 得到的是一个文件夹，不是一堆散文件）
  const pack = fs.readFileSync(path.join(root, 'installer', 'pack-portable-zip.ps1'), 'utf8')
  assert.match(pack, /\$zipRoot = "CoRead-\$ver"/, '便携包 zip 要套顶层文件夹 CoRead-<版本>')
  const update = fs.readFileSync(path.join(root, 'installer', 'launcher', 'update.ps1'), 'utf8')
  assert.match(update, /\$pkgRoot = \$tmp/, '更新器要同时认新包（顶层文件夹）与老包（平铺）两种形状')
})

test('前端一键更新：按钮调本机 /desktop/self-update，receiver 只负责拉起 self-update.ps1；老后端仍退回浏览器下载', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const setup = fs.readFileSync(path.join(root, 'extension', 'setup.js'), 'utf8')
  assert.match(setup, /RECEIVER_URL \+ '\/desktop\/self-update'/, 'setup.js 要请求本机的一键更新接口')
  assert.match(setup, /method: 'POST'/)
  assert.match(setup, /await startDesktopSelfUpdate\(\)/, '按钮先尝试让后端自己更新')
  assert.match(setup, /await downloadRelease\(update, updateDownloadStatus, updateOpen\)/, '老后端（没有接口）仍退回下载 zip')
  assert.match(setup, /一键更新（/, '按钮文案要说明是一键更新')
  const html = fs.readFileSync(path.join(root, 'extension', 'setup.html'), 'utf8')
  assert.match(html, /点「一键更新」后/, '更新说明要写清一键更新')
  const receiver = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')
  assert.match(receiver, /req\.url === '\/desktop\/self-update' && req\.method === 'POST'/, 'receiver 要有一键更新接口')
  assert.match(receiver, /self-update\.ps1/, 'receiver 要拉起 self-update.ps1')
  assert.match(receiver, /LAYOUT_KIND !== 'package'/, '开发目录不提供一键更新')
  assert.match(receiver, /isExtensionOnly\(origin, req\)/, '接口只给扩展页调用')
})
