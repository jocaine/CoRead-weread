#!/usr/bin/env node
/**
 * 托盘「检查更新」（installer/launcher/self-update.ps1）与 coread:// 协议交付的回归测试 —— 2026-12
 *
 * 要盯住的事：
 *   · 验签不过（清单被改过）→ 拒绝，不下载、不叫更新器；
 *   · 已经是最新版本 → 直接说已是最新；-CheckOnly 只打印版本结论；
 *   · 下载下来的 zip 大小或 SHA-256 跟清单对不上 → 拒绝、删掉、不叫更新器；
 *   · 正常路径 → 下载到指定目录、核对通过后把 zip 路径交给包根的 Update-CoRead.cmd；
 *   · coread:// 的处理脚本纯 ASCII，cscript 能编译（未知命令就安静退出，不启动任何东西）；
 *   · 打包白名单里有这两份新脚本，连接页的入口与 setup.css 的样式也在。
 *
 * 跑法：node --test agent/test/self-update-script.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const SELF_UPDATE_PS1 = path.join(ROOT, 'installer', 'launcher', 'self-update.ps1')
const PROTOCOL_VBS = path.join(ROOT, 'installer', 'launcher', 'coread-protocol.vbs')

const w = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
// 从 PowerShell 7 运行测试时别把它的模块目录传给 Windows PowerShell 5.1，否则找不到 Get-FileHash。
const psEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
const psSync = (args) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { encoding: 'utf8', timeout: 60000, env: psEnv })

// ── 测试用发布钥匙：只在临时目录里生成，和正式的发布钥匙无关 ─────────────────
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-self-update-keys-'))
const keyPriv = path.join(keyDir, 'test-key.xml')
const keyPub = path.join(keyDir, 'test-key.pub.xml')
const makeSig = path.join(keyDir, 'make-sig.ps1')
w(makeSig, [
  'param([string]$ManifestPath, [string]$SigPath, [string]$KeyPath, [string]$PubPath)',
  '$rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider(2048)',
  'if (Test-Path -LiteralPath $KeyPath) {',
  '  $rsa.FromXmlString([IO.File]::ReadAllText($KeyPath))',
  '} else {',
  '  [IO.File]::WriteAllText($KeyPath, $rsa.ToXmlString($true))',
  '  [IO.File]::WriteAllText($PubPath, $rsa.ToXmlString($false))',
  '}',
  '$bytes = [IO.File]::ReadAllBytes($ManifestPath)',
  '$halg = [System.Security.Cryptography.CryptoConfig]::MapNameToOID("SHA256")',
  '$sig = $rsa.SignData($bytes, $halg)',
  '[IO.File]::WriteAllBytes($SigPath, [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($sig)))',
  '$rsa.Dispose()',
].join('\r\n') + '\r\n')
// 先生成一把钥匙（拿一段假清单触发 keygen 分支）
w(path.join(keyDir, 'dummy.json'), '{}')
{
  const r = psSync(['-File', makeSig, '-ManifestPath', path.join(keyDir, 'dummy.json'), '-SigPath', path.join(keyDir, 'dummy.sig'), '-KeyPath', keyPriv, '-PubPath', keyPub])
  assert.equal(r.status, 0, '生成测试用 RSA 钥匙失败：' + (r.stderr || r.stdout))
}
process.on('exit', () => { try { fs.rmSync(keyDir, { recursive: true, force: true }) } catch {} })
const PUB_XML = fs.readFileSync(keyPub, 'utf8')

function signManifest(workDir, text) {
  const manifestPath = path.join(workDir, 'latest.json')
  const sigPath = path.join(workDir, 'latest.json.sig')
  fs.writeFileSync(manifestPath, text)
  const r = psSync(['-File', makeSig, '-ManifestPath', manifestPath, '-SigPath', sigPath, '-KeyPath', keyPriv, '-PubPath', keyPub])
  assert.equal(r.status, 0, '签名失败：' + (r.stderr || r.stdout))
  return { manifest: fs.readFileSync(manifestPath), sig: fs.readFileSync(sigPath, 'utf8') }
}

function runPs(args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { timeout: timeoutMs, env: psEnv })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('close', (code) => resolve({ status: code, stdout, stderr }))
  })
}

async function withServer(routes, fn) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const body = routes[pathname]
    if (body === undefined) { res.writeHead(404); res.end('not found'); return }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' })
    res.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + '/releases/'
  try { return await fn(base) } finally { await new Promise(resolve => server.close(resolve)) }
}

function makeInstall(dir, version) {
  w(path.join(dir, 'internal', 'tray.ps1'), '# fake tray')
  w(path.join(dir, 'internal', 'release-public-key.xml'), PUB_XML)
  w(path.join(dir, 'internal', 'receiver', 'package.json'), JSON.stringify({ version }))
  // 托盘按「本包扩展版本」取配套清单（extensions/<版本>.json），与扩展同一份规则
  w(path.join(dir, 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '2.0.4' }))
  // 更新器替身：只把收到的 zip 路径记下来，不真的替换文件（那只在 update-script.test.js 里测）
  w(path.join(dir, 'Update-CoRead.cmd'), '@echo off\r\nrem stub updater\r\necho %~1>"%~dp0updater-args.txt"\r\n')
  w(path.join(dir, 'data', 'sessions', 'chat.db'), 'USER-CHAT-DB-BYTES')
  return dir
}

// 配套清单的形状与 installer/publish/index.mjs 的 buildExtensionRelease 一致：
//   { extensionVersion, desktop: { version, file, size, sha256 } }
function makeManifest(version, zipBytes, overrides = {}, extensionVersion = '2.0.4') {
  return JSON.stringify({
    extensionVersion,
    desktop: {
      version,
      file: 'CoRead-' + version + '-portable.zip',
      size: zipBytes.length,
      sha256: createHash('sha256').update(zipBytes).digest('hex'),
      ...overrides,
    },
  }, null, 2) + '\n'
}

test('自更新：验签通过 → 下载 → 大小与 SHA-256 核对 → 把 zip 交给包根的 Update-CoRead.cmd', async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'test', 'scratch', 'self-update-ok-'))
  const install = makeInstall(path.join(work, 'CoRead'), '2.0.3')
  const dl = path.join(work, 'downloads')
  const zipBytes = Buffer.from('FAKE-PORTABLE-ZIP-FOR-SELF-UPDATE-TEST\n')
  const signed = signManifest(work, makeManifest('2.0.4', zipBytes, { file: 'CoRead-2.0.4-portable.zip' }))
  try {
    await withServer({
      '/releases/extensions/2.0.4.json': signed.manifest,
      '/releases/extensions/2.0.4.json.sig': signed.sig,
      '/releases/CoRead-2.0.4-portable.zip': zipBytes,
    }, async (base) => {
      const r = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-Silent', '-DownloadDir', dl])
      assert.equal(r.status, 0, '自更新脚本应成功退出：\n' + r.stdout + '\n' + r.stderr)
    })
    // 更新器替身可能稍后才落盘；轮询最多 10 秒
    const argsFile = path.join(install, 'updater-args.txt')
    for (let i = 0; i < 100 && !fs.existsSync(argsFile); i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(fs.existsSync(argsFile), 'Update-CoRead.cmd 应被调用并收到 zip 路径')
    const got = fs.readFileSync(argsFile, 'utf8').trim()
    const expectedZip = path.join(dl, 'CoRead-2.0.4-portable.zip')
    assert.equal(got.toLowerCase(), expectedZip.toLowerCase(), '交给更新器的应是下载到指定目录的那个 zip')
    assert.deepEqual(fs.readFileSync(expectedZip), zipBytes, '下载的 zip 内容应与发布的一致')
    assert.equal(fs.readFileSync(path.join(install, 'data', 'sessions', 'chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES', '数据不能被碰')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('自更新：清单被改过一个字符 → 拒绝，不下载、不调用更新器', async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'test', 'scratch', 'self-update-tamper-'))
  const install = makeInstall(path.join(work, 'CoRead'), '2.0.3')
  const dl = path.join(work, 'downloads')
  const zipBytes = Buffer.from('zip-bytes')
  const signed = signManifest(work, makeManifest('2.0.4', zipBytes, { file: 'CoRead-2.0.4-portable.zip' }))
  const tampered = Buffer.from(signed.manifest.toString('utf8').replace('2.0.4', '9.9.9'))
  try {
    await withServer({
      '/releases/extensions/2.0.4.json': tampered,
      '/releases/extensions/2.0.4.json.sig': signed.sig,
      '/releases/CoRead-9.9.9-portable.zip': zipBytes,
      '/releases/CoRead-2.0.4-portable.zip': zipBytes,
    }, async (base) => {
      const r = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-Silent', '-DownloadDir', dl])
      assert.notEqual(r.status, 0, '签名不对必须失败退出')
      assert.match(r.stderr, /签名/, '应说清是签名不对')
    })
    assert.equal(fs.existsSync(path.join(install, 'updater-args.txt')), false, '不能调用更新器')
    assert.equal(fs.existsSync(dl) ? fs.readdirSync(dl).length : 0, 0, '不能下载任何东西')

    // 签名有效、但清单对应的不是本包扩展版本（2.0.4）→ 也要拒绝
    const wrongVersion = signManifest(work, makeManifest('2.0.4', zipBytes, { file: 'CoRead-2.0.4-portable.zip' }, '2.0.3'))
    await withServer({
      '/releases/extensions/2.0.4.json': wrongVersion.manifest,
      '/releases/extensions/2.0.4.json.sig': wrongVersion.sig,
    }, async (base) => {
      const r = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-Silent', '-DownloadDir', dl])
      assert.notEqual(r.status, 0, '配套清单不是当前扩展版本时必须失败退出')
      assert.match(r.stderr, /扩展版本/, '应说清配套清单的扩展版本对不上')
    })
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('自更新：-CheckOnly 只报告版本结论（有新版本 / 已是最新），不下载、不确认', async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'test', 'scratch', 'self-update-check-'))
  const install = makeInstall(path.join(work, 'CoRead'), '2.0.3')
  const zipBytes = Buffer.from('zip-bytes')
  const signed = signManifest(work, makeManifest('2.0.4', zipBytes, { file: 'CoRead-2.0.4-portable.zip' }))
  try {
    await withServer({
      '/releases/extensions/2.0.4.json': signed.manifest,
      '/releases/extensions/2.0.4.json.sig': signed.sig,
    }, async (base) => {
      const r1 = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-CheckOnly'])
      assert.equal(r1.status, 0, r1.stdout + r1.stderr)
      assert.match(r1.stdout, /发现新版本：2\.0\.4（当前 2\.0\.3）/)
      w(path.join(install, 'internal', 'receiver', 'package.json'), JSON.stringify({ version: '2.0.4' }))
      const r2 = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-CheckOnly'])
      assert.equal(r2.status, 0, r2.stdout + r2.stderr)
      assert.match(r2.stdout, /已是最新版本：当前 2\.0\.4/)
    })
    assert.equal(fs.existsSync(path.join(install, 'updater-args.txt')), false, 'CheckOnly 不能调用更新器')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('自更新：zip 大小相同但内容被换掉 → SHA-256 对不上，删掉下载文件，不调用更新器', async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'test', 'scratch', 'self-update-hash-'))
  const install = makeInstall(path.join(work, 'CoRead'), '2.0.3')
  const dl = path.join(work, 'downloads')
  const zipBytes = Buffer.from('GOOD-ZIP-CONTENT-0123456789')
  const evilZip = Buffer.from('EVIL-ZIP-CONTENT-0123456789')
  assert.equal(zipBytes.length, evilZip.length)
  const signed = signManifest(work, makeManifest('2.0.4', zipBytes, { file: 'CoRead-2.0.4-portable.zip' }))
  try {
    await withServer({
      '/releases/extensions/2.0.4.json': signed.manifest,
      '/releases/extensions/2.0.4.json.sig': signed.sig,
      '/releases/CoRead-2.0.4-portable.zip': evilZip,
    }, async (base) => {
      const r = await runPs(['-File', SELF_UPDATE_PS1, '-Root', install, '-ReleaseBase', base, '-Silent', '-DownloadDir', dl])
      assert.notEqual(r.status, 0, '哈希不一致必须失败退出')
      assert.match(r.stderr, /SHA-256/, '应说清是 SHA-256 不一致')
    })
    assert.equal(fs.existsSync(path.join(dl, 'CoRead-2.0.4-portable.zip')), false, '被换掉的下载文件必须删掉')
    assert.equal(fs.existsSync(path.join(install, 'updater-args.txt')), false, '不能调用更新器')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('coread:// 协议交付：处理脚本纯 ASCII 且能被 cscript 编译；打包白名单与连接页入口都在', () => {
  const vbs = fs.readFileSync(PROTOCOL_VBS)
  assert.equal(vbs.some(b => b > 0x7f), false, '.vbs 必须纯 ASCII（打包闸门会拦非 ASCII）')
  assert.equal(vbs[0] === 0xef, false, '.vbs 不能带 UTF-8 BOM')
  const text = vbs.toString('ascii')
  assert.match(text, /coread:\/\/start/i)
  assert.match(text, /Case "start"/)
  assert.match(text, /Case "open"/)
  assert.match(text, /Start-CoRead\.vbs/)
  // 用 cscript 编译一遍：未知命令必须安静退出 0，且不启动任何程序
  const r = spawnSync('cscript', ['//nologo', PROTOCOL_VBS, 'coread://unknown-command'], { encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 0, 'cscript 应能编译并安静退出：' + (r.stderr || r.stdout))

  const pack = fs.readFileSync(path.join(ROOT, 'installer', 'pack-portable-zip.ps1'), 'utf8')
  assert.match(pack, /'self-update\.ps1'/, '打包复制清单里要有 self-update.ps1')
  assert.match(pack, /'coread-protocol\.vbs'/, '打包复制清单里要有 coread-protocol.vbs')
  assert.match(pack, /'internal\\self-update\.ps1'/, 'zip 校验清单里要有 self-update.ps1')
  assert.match(pack, /'internal\\coread-protocol\.vbs'/, 'zip 校验清单里要有 coread-protocol.vbs')

  const html = fs.readFileSync(path.join(ROOT, 'extension', 'setup.html'), 'utf8')
  assert.match(html, /href="coread:\/\/start"/, '连接页要有 coread://start 入口')
  assert.match(html, /href="coread:\/\/open"/, '连接页要有 coread://open 入口')
  // 带中文的 .ps1 必须带 UTF-8 BOM，否则 PowerShell 5.1 会当 GBK 读、语法直接崩（编辑器的保存常把 BOM 吞掉）
  for (const rel of ['installer/launcher/tray.ps1', 'installer/launcher/self-update.ps1']) {
    const bytes = fs.readFileSync(path.join(ROOT, rel))
    assert.ok(bytes.length > 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, rel + ' 缺少 UTF-8 BOM')
  }
  const tray = fs.readFileSync(path.join(ROOT, 'installer', 'launcher', 'tray.ps1'), 'utf8')
  assert.match(tray, /Register-CoreadProtocol/, '托盘要登记 coread:// 协议')
  assert.match(tray, /\$handler = Join-Path \$PSScriptRoot 'coread-protocol\.vbs'/, '开发布局也要在 launcher 同目录登记协议')
  assert.ok(tray.lastIndexOf('Register-CoreadProtocol') > tray.indexOf('if ($alreadyRunning) {'), '单实例检查通过后才登记 coread://，退出的副本不能抢走链接')
  assert.doesNotMatch(tray, /if \(-not \$IsPortable\) \{ return \}/, '开发布局不能跳过 coread:// 协议登记')
  assert.match(text, /installer\\launcher/, '协议脚本要写明开发布局位置')
  assert.match(text, /If fso\.FileExists\(fso\.BuildPath\(parent, "Start-CoRead\.vbs"\)\) Then root = parent/, '协议脚本要从 installer\\launcher 往上找到仓库根')
  assert.match(tray, /打开程序文件夹/, '托盘要有「打开程序文件夹」')
  assert.match(html, /id="check-update"[^>]*>检查 Windows 更新</, '检查更新入口已移到扩展的连接页')
  assert.match(html, /href="https:\/\/aipitabox\.site\/coread\/help\/"[^>]*>使用帮助/, '连接页要有使用帮助入口')
})
