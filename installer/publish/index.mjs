#!/usr/bin/env node
// 把本次发版的便携包、扩展版本配套清单和最新版本清单上传到阿里云 OSS。
//
// 运行环境：GitHub Actions（.github/workflows/release.yml）。凭据只从环境变量读，
// 不写进仓库、不打印出来：
//   OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET / OSS_BUCKET / OSS_REGION
//
// 上传顺序不能反：ZIP → releases/extensions/<扩展版本>.json → latest.json。
//   · 配套清单：新版扩展按自己的版本号读它，得到配套的 Windows 程序。
//   · latest.json：留给只认这份清单的旧版扩展（2.0.1 及更早）。
// 任何一份清单一旦指向某个版本，对应 ZIP 必须已经上传并核对过大小。
//
// 用法：node installer/publish/index.mjs [--dry-run]
// 发布签名：私钥从 RELEASE_SIGNING_PRIVATE_KEY（GitHub Secret）或 --key <pem 路径> 读，
// 只用于给清单签名，绝不上传、不打印。对应公钥内置在扩展里（extension/release-public-key.js）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, createPrivateKey, createPublicKey, sign as signWithKey } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { RELEASE_PUBLIC_KEY_SPKI_B64 } from '../../extension/release-public-key.js'
import extensionSource from '../extension-source.cjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const outDir = path.join(repoRoot, 'installer', 'build', 'out')
const prefix = 'releases/'
const dryRun = process.argv.includes('--dry-run')
const versionPattern = /^\d+\.\d+\.\d+$/

// 每个扩展只读自己版本的更新清单。随包版单独发送，其余版本与打包检查逐一对应。
const [currentRelease, ...previous] = extensionSource.supportedReleases()
export const LEGACY_COMPATIBLE_EXTENSIONS = previous.map(item => item.version)
export function otherSupportedVersions(extensionVersion) {
  return [currentRelease.version, ...LEGACY_COMPATIBLE_EXTENSIONS].filter(v => v !== extensionVersion)
}

function fail(message) { throw new Error(message) }
function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? String(process.argv[i + 1] || '') : ''
}

// 某个扩展版本对应的配套清单在 OSS 上的对象名。
export function extensionReleaseObjectName(extensionVersion) {
  const version = String(extensionVersion || '')
  if (!versionPattern.test(version)) fail('扩展版本号不是 x.y.z：' + version)
  return prefix + 'extensions/' + version + '.json'
}

// 每个 Windows 安装包各自一份清单：update.ps1 按 zip 文件名里的版本号取它，验签后再核对 zip 哈希。
export function packageManifestObjectName(version) {
  const v = String(version || '')
  if (!versionPattern.test(v)) fail('Windows 程序版本号不是 x.y.z：' + v)
  return prefix + 'packages/' + v + '.json'
}

// 对清单的原始 UTF-8 文本签名，返回 base64。算法：RSASSA-PKCS1-v1_5 + SHA-256。
export function signReleaseText(text, privateKey) {
  return signWithKey('sha256', Buffer.from(String(text), 'utf8'), privateKey).toString('base64')
}

function loadSigningKey() {
  let pem = process.env.RELEASE_SIGNING_PRIVATE_KEY || ''
  if (!pem) {
    const keyPath = argValue('--key') || process.env.COREAD_RELEASE_KEY_PATH || ''
    if (keyPath) pem = fs.readFileSync(keyPath, 'utf8')
  }
  if (!String(pem).trim()) fail('缺少发布签名私钥：请设置 GitHub Secret / 环境变量 RELEASE_SIGNING_PRIVATE_KEY，或传 --key <pem 路径>')
  let key
  try { key = createPrivateKey(pem) } catch { fail('发布签名私钥不是合法的 PEM') }
  if (key.asymmetricKeyType !== 'rsa') fail('发布签名私钥必须是 RSA 钥匙（当前：' + key.asymmetricKeyType + '）')
  // 防止拿错钥匙：私钥推出来的公钥必须与扩展里内置的公钥一致，否则发出去的版本没人验得过。
  const derived = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  if (derived !== RELEASE_PUBLIC_KEY_SPKI_B64) fail('私钥与扩展内置的公钥不匹配：请换用当前发布钥匙，或重新生成钥匙并提交公钥')
  return key
}

// 配套清单的内容：扩展版本 → 它配套的 Windows 程序发布信息（字段与 latest.json 相同）。
export function buildExtensionRelease(extensionVersion, desktopManifest) {
  const version = String(extensionVersion || '')
  if (!versionPattern.test(version)) fail('扩展版本号不是 x.y.z：' + version)
  return { extensionVersion: version, desktop: desktopManifest }
}

// 只给实际打进包里的扩展发布配套清单，避免打包后工作区升版，误把旧包推给新扩展。
export function stagedVersions(stageDir, root = repoRoot) {
  const read = (dir, rel) => {
    const version = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')).version
    if (typeof version !== 'string' || !versionPattern.test(version)) fail(rel + ' 里的版本号不是 x.y.z')
    return version
  }
  const version = read(stageDir, 'internal/receiver/package.json')
  const extensionVersion = read(stageDir, 'extension/manifest.json')
  if (version !== read(root, 'receiver/package.json') || extensionVersion !== read(root, 'extension/manifest.json')) {
    fail('打包后的版本与当前发布版本不一致，请重新打包后再发布。')
  }
  return { version, extensionVersion }
}

async function buildManifest(stageDir) {
  const { version, extensionVersion } = stagedVersions(stageDir)
  // 文件名由桌面打包脚本决定，发布不执行开发目录里可能尚未送审的页面逻辑。
  const fileName = 'CoRead-' + version + '-portable.zip'
  const publicKeySource = dir => fs.readFileSync(path.join(dir, 'extension/release-public-key.js'), 'utf8').replace(/\r\n/g, '\n')
  if (publicKeySource(stageDir) !== publicKeySource(repoRoot)) fail('随包扩展的发布公钥文件与当前版本不一致，请核对扩展版本。')
  const zipPath = path.join(outDir, fileName)
  if (!fs.existsSync(zipPath)) fail('找不到 ' + zipPath + '，请先打包便携包')
  const stat = fs.statSync(zipPath)
  if (!stat.isFile() || stat.size <= 0) fail('便携包是空的或不是文件：' + zipPath)
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(zipPath)) hash.update(chunk)
  return {
    zipPath,
    extensionVersion,
    manifest: { version, file: fileName, size: stat.size, sha256: hash.digest('hex') },
  }
}

// ── 增量更新（2026-12）────────────────────────────────────────────────
// 每次发版都把「目标程序文件清单」放进 packages/<版本>.json（files：相对路径 → {size, sha256}，与清单同一把签名）。
// 同时和上一个已发布版本做差：只把新增/变化的文件打成一个小的 delta zip（保留相对路径），
// 把 { from: 旧版本, file, size, sha256 } 写进发布清单的 delta 字段。更新器拿本机版本对 from，对上就下差量包。
const PROG_DIRS = ['internal', 'extension', 'assets', 'builtin']
const PROG_ROOT_FILES = ['Start-CoRead.vbs', 'README-FIRST.txt', 'Update-CoRead.cmd']

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function listProgramFiles(rootDir) {
  const raw = {}
  for (const dir of PROG_DIRS) {
    const full = path.join(rootDir, dir)
    if (!fs.existsSync(full)) continue
    const walk = (current, relBase) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const abs = path.join(current, entry.name)
        const rel = relBase ? relBase + '/' + entry.name : entry.name
        if (entry.isDirectory()) walk(abs, rel)
        else if (entry.isFile()) raw[dir + '/' + rel] = { size: fs.statSync(abs).size, sha256: sha256File(abs) }
      }
    }
    walk(full, '')
  }
  for (const name of PROG_ROOT_FILES) {
    const abs = path.join(rootDir, name)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) raw[name] = { size: fs.statSync(abs).size, sha256: sha256File(abs) }
  }
  const sorted = {}
  for (const key of Object.keys(raw).sort()) sorted[key] = raw[key]
  return sorted
}

function findPackageRoot(dir) {
  if (fs.existsSync(path.join(dir, 'internal', 'tray.ps1'))) return dir
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const sub = path.join(dir, entry.name)
    if (fs.existsSync(path.join(sub, 'internal', 'tray.ps1'))) return sub
  }
  return null
}

// 生成并上传差量包；返回 { from, file, size, sha256 }，没有差异/没有上一个版本时返回 null。
// 出错直接抛，由 main() 捕获后只警告：差量发不出去就退回全量更新，不能挡住发版。
async function buildAndUploadDelta({ client, bucketUrl, manifest, files, stageDir }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-delta-'))
  try {
    const prevLatest = JSON.parse((await client.get(prefix + 'latest.json')).content.toString('utf8'))
    const prevVersion = String(prevLatest.version || '')
    const prevFile = String(prevLatest.file || '')
    if (!versionPattern.test(prevVersion) || prevVersion === manifest.version) { console.log('差量：没有更早的已发布版本，本次不发差量包'); return null }
    console.log('差量：基线 = ' + prevVersion + '（' + prevFile + '）')
    const prevZip = path.join(work, prevFile)
    // 整包在 OSS 侧按 User-Agent 放行（见 bucket-policy.json）；发版脚本自己下载上一版算差量时也要带标识。
    const response = await fetch(bucketUrl + '/' + prefix + prevFile, {
      headers: { 'User-Agent': 'CoRead-Publisher' },
    })
    if (!response.ok) throw new Error('下载上一个版本 zip 失败：HTTP ' + response.status)
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(prevZip))
    const prevExtract = path.join(work, 'prev')
    fs.mkdirSync(prevExtract, { recursive: true })
    execFileSync('tar.exe', ['-xf', prevZip, '-C', prevExtract], { stdio: 'inherit' })
    const prevRoot = findPackageRoot(prevExtract)
    if (!prevRoot) throw new Error('上一个版本 zip 里找不到包根')
    const prevFiles = listProgramFiles(prevRoot)
    const changed = []
    const removed = []
    for (const [rel, info] of Object.entries(files)) {
      const before = prevFiles[rel]
      if (!before || before.sha256 !== info.sha256) changed.push(rel)
    }
    for (const rel of Object.keys(prevFiles)) if (!files[rel]) removed.push(rel)
    console.log('差量：变化/新增 ' + changed.length + ' 个文件，删除 ' + removed.length + ' 个文件')
    if (!changed.length && !removed.length) { console.log('差量：新旧程序文件完全一样，不发差量包'); return null }
    const deltaStage = path.join(work, 'delta')
    fs.mkdirSync(deltaStage, { recursive: true })
    for (const rel of changed) {
      const dst = path.join(deltaStage, ...rel.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(path.join(stageDir, ...rel.split('/')), dst)
    }
    const deltaFile = 'CoRead-' + manifest.version + '-delta.zip'
    const deltaPath = path.join(work, deltaFile)
    const ps = "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:COREAD_DELTA_STAGE, $env:COREAD_DELTA_ZIP)"
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      env: { ...process.env, COREAD_DELTA_STAGE: deltaStage, COREAD_DELTA_ZIP: deltaPath }, stdio: 'inherit',
    })
    const stat = fs.statSync(deltaPath)
    const sha256 = sha256File(deltaPath)
    const objectName = prefix + deltaFile
    console.log('上传差量包 ' + objectName + '（' + (stat.size / 1e6).toFixed(2) + ' MB）…')
    await client.put(objectName, deltaPath, {
      mime: 'application/zip',
      headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
    })
    const dhead = await client.head(objectName)
    const remoteSize = Number(dhead?.res?.headers?.['content-length'])
    if (remoteSize !== stat.size) throw new Error('差量包上传后大小对不上：本地 ' + stat.size + '，OSS ' + remoteSize)
    console.log('差量包已上传并核对通过（from ' + prevVersion + '，变化 ' + changed.length + ' 个文件）')
    return { from: prevVersion, file: deltaFile, size: stat.size, sha256, changed: changed.length, removed: removed.length }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

async function main() {
  const stageDir = process.env.COREAD_STAGE_DIR || path.join(repoRoot, 'installer', 'build', 'portable')
  if (!fs.existsSync(path.join(stageDir, 'internal', 'tray.ps1'))) {
    fail('找不到打包暂存目录（' + stageDir + '，应含 internal\\tray.ps1）。请先跑打包脚本，或设 COREAD_STAGE_DIR。')
  }
  const { zipPath, extensionVersion, manifest } = await buildManifest(stageDir)
  const files = listProgramFiles(stageDir)
  console.log('准备发布 ' + manifest.file + '（' + (manifest.size / 1e6).toFixed(1) + ' MB）；扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version)
  console.log('sha256 ' + manifest.sha256)
  console.log('程序文件清单：' + Object.keys(files).length + ' 个文件（将随 packages 清单一起签名）')
  if (dryRun) {
    console.log('（dry-run：不签名、不上传、不生成差量包）')
    console.log('latest.json / 配套清单的 desktop 字段：')
    console.log(JSON.stringify(manifest, null, 2))
    console.log('安装包清单 ' + packageManifestObjectName(manifest.version) + ' = 上面这份 + files（' + Object.keys(files).length + ' 个文件，略）')
    return
  }

  // 钥匙必须在一切上传之前就位：签不了名就不该开始发版。
  const privateKey = loadSigningKey()

  const accessKeyId = process.env.OSS_ACCESS_KEY_ID
  const accessKeySecret = process.env.OSS_ACCESS_KEY_SECRET
  const bucket = process.env.OSS_BUCKET
  const rawRegion = process.env.OSS_REGION
  for (const [name, value] of Object.entries({ OSS_ACCESS_KEY_ID: accessKeyId, OSS_ACCESS_KEY_SECRET: accessKeySecret, OSS_BUCKET: bucket, OSS_REGION: rawRegion })) {
    if (!value) fail('缺少 GitHub Secret / 环境变量：' + name)
  }
  // 阿里云控制台写的“地域”是 cn-beijing；ali-oss 要的是它的地域节点写法 oss-cn-beijing。两种都收。
  const region = String(rawRegion).startsWith('oss-') ? String(rawRegion) : 'oss-' + rawRegion
  const bucketUrl = 'https://' + bucket + '.' + region + '.aliyuncs.com'
  const { default: OSS } = await import('ali-oss')
  const client = new OSS({ region, accessKeyId, accessKeySecret, bucket, secure: true })

  // 先传 ZIP（分片上传，避免把 340 MB 整个读进内存）
  const zipObject = prefix + manifest.file
  console.log('上传 ' + zipObject + ' …')
  await client.multipartUpload(zipObject, zipPath, {
    partSize: 8 * 1024 * 1024,
    parallel: 3,
    mime: 'application/zip',
    headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
  })
  const head = await client.head(zipObject)
  const remoteSize = Number(head?.res?.headers?.['content-length'])
  if (remoteSize !== manifest.size) {
    fail('上传后核对失败：本地 ' + manifest.size + ' 字节，OSS ' + remoteSize + ' 字节')
  }
  console.log('ZIP 已上传并核对通过')

  // 差量包（可选）：失败了只警告，这次就只发全量。要赶在写清单之前，清单里的 delta 才有值。
  let delta = null
  try {
    delta = await buildAndUploadDelta({ client, bucketUrl, manifest, files, stageDir })
  } catch (error) {
    console.warn('差量包生成/上传失败（本次退回全量更新）：' + ((error && error.message) || error))
  }
  if (delta) manifest.delta = { from: delta.from, file: delta.file, size: delta.size, sha256: delta.sha256 }

  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  const packageText = JSON.stringify({ ...manifest, files }) + '\n'
  const extensionRelease = buildExtensionRelease(extensionVersion, manifest)
  const extensionText = JSON.stringify(extensionRelease, null, 2) + '\n'
  const packageObject = packageManifestObjectName(manifest.version)
  const extensionObject = extensionReleaseObjectName(extensionVersion)
  const manifestObject = prefix + 'latest.json'

  // 签名先于清单上传：客户端任何时刻看到新清单时，对应签名必定已经在。反之（清单先到、签名还是旧版）
  // 只会让新客户端验签失败、安全地拒绝更新，但没必要制造那几秒的失败窗口。
  async function putSignature(objectName, text) {
    const signature = signReleaseText(text, privateKey) + '\n'
    await client.put(objectName + '.sig', Buffer.from(signature, 'utf8'), {
      mime: 'text/plain; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    })
  }
  async function putManifest(objectName, text) {
    await client.put(objectName, Buffer.from(text, 'utf8'), {
      mime: 'application/json',
      // 清单要立刻生效：不能长缓存，否则刚发版用户还读到旧版本。
      headers: { 'Cache-Control': 'no-store' },
    })
  }

  console.log('上传安装包清单与签名 ' + packageObject + ' …')
  await putSignature(packageObject, packageText)
  await putManifest(packageObject, packageText)

  console.log('上传配套清单与签名 ' + extensionObject + '（扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version + '）…')
  await putSignature(extensionObject, extensionText)
  await putManifest(extensionObject, extensionText)

  // 仍兼容的旧扩展版本同样指向本次 desktop：它们各自只读 extensions/<自己的版本>.json，
  // 不补这一份，升级后手里还是旧扩展的用户就查不到新桌面（更新链断在旧版本上）。
  for (const legacyVersion of otherSupportedVersions(extensionVersion)) {
    if (!versionPattern.test(legacyVersion)) fail('旧扩展版本号不是 x.y.z：' + legacyVersion)
    const legacyObject = extensionReleaseObjectName(legacyVersion)
    const legacyText = JSON.stringify(buildExtensionRelease(legacyVersion, manifest), null, 2) + '\n'
    console.log('上传旧扩展版本的配套清单 ' + legacyObject + '（扩展 ' + legacyVersion + ' → Windows 程序 ' + manifest.version + '）…')
    await putSignature(legacyObject, legacyText)
    await putManifest(legacyObject, legacyText)
  }

  console.log('上传 ' + manifestObject + ' 与签名 …')
  await putSignature(manifestObject, manifestText)
  await putManifest(manifestObject, manifestText)

  console.log('发布完成：')
  for (const object of [zipObject, packageObject, extensionObject, manifestObject]) {
    console.log('  ' + bucketUrl + '/' + object)
  }
  if (delta) console.log('  ' + bucketUrl + '/' + prefix + delta.file + '（差量包，from ' + delta.from + '）')
}
if (import.meta.main) {
  main().catch(error => {
    console.error('发布失败：' + ((error && error.message) || error))
    process.exitCode = 1
  })
}
