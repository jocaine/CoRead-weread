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
import path from 'node:path'
import { createHash, createPrivateKey, createPublicKey, sign as signWithKey } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { portablePackageName } from '../../extension/desktop-update.js'
import { RELEASE_PUBLIC_KEY_SPKI_B64 } from '../../extension/release-public-key.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const outDir = path.join(repoRoot, 'installer', 'build', 'out')
const prefix = 'releases/'
const dryRun = process.argv.includes('--dry-run')
const versionPattern = /^\d+\.\d+\.\d+$/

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

async function buildManifest() {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'receiver', 'package.json'), 'utf8'))
  const version = String(pkg.version || '')
  if (!versionPattern.test(version)) fail('receiver/package.json 里的版本号不是 x.y.z：' + version)
  const extensionManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'extension', 'manifest.json'), 'utf8'))
  const extensionVersion = String(extensionManifest.version || '')
  if (!versionPattern.test(extensionVersion)) fail('extension/manifest.json 里的版本号不是 x.y.z：' + extensionVersion)
  const fileName = portablePackageName(version)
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

async function main() {
  const { zipPath, extensionVersion, manifest } = await buildManifest()
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  const extensionRelease = buildExtensionRelease(extensionVersion, manifest)
  const extensionText = JSON.stringify(extensionRelease, null, 2) + '\n'
  const packageObject = packageManifestObjectName(manifest.version)
  const extensionObject = extensionReleaseObjectName(extensionVersion)
  const manifestObject = prefix + 'latest.json'
  console.log('准备发布 ' + manifest.file + '（' + (manifest.size / 1e6).toFixed(1) + ' MB）；扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version)
  console.log('sha256 ' + manifest.sha256)
  if (dryRun) {
    console.log('（dry-run：不签名、不上传；下面每份 JSON 都各配一个同名 .sig）')
    console.log('安装包清单 ' + packageObject + '：')
    console.log(manifestText.trimEnd())
    console.log('配套清单 ' + extensionObject + '：')
    console.log(extensionText.trimEnd())
    console.log('latest.json：')
    console.log(manifestText.trimEnd())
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
  await putSignature(packageObject, manifestText)
  await putManifest(packageObject, manifestText)

  console.log('上传配套清单与签名 ' + extensionObject + '（扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version + '）…')
  await putSignature(extensionObject, extensionText)
  await putManifest(extensionObject, extensionText)

  console.log('上传 ' + manifestObject + ' 与签名 …')
  await putSignature(manifestObject, manifestText)
  await putManifest(manifestObject, manifestText)

  console.log('发布完成：')
  for (const object of [zipObject, packageObject, extensionObject, manifestObject]) {
    console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + object)
  }
}
if (import.meta.main) {
  main().catch(error => {
    console.error('发布失败：' + ((error && error.message) || error))
    process.exitCode = 1
  })
}
