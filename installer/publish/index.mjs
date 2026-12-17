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
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { portablePackageName } from '../../extension/desktop-update.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const outDir = path.join(repoRoot, 'installer', 'build', 'out')
const prefix = 'releases/'
const dryRun = process.argv.includes('--dry-run')
const versionPattern = /^\d+\.\d+\.\d+$/

function fail(message) { throw new Error(message) }

// 某个扩展版本对应的配套清单在 OSS 上的对象名。
export function extensionReleaseObjectName(extensionVersion) {
  const version = String(extensionVersion || '')
  if (!versionPattern.test(version)) fail('扩展版本号不是 x.y.z：' + version)
  return prefix + 'extensions/' + version + '.json'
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
  console.log('准备发布 ' + manifest.file + '（' + (manifest.size / 1e6).toFixed(1) + ' MB）；扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version)
  console.log('sha256 ' + manifest.sha256)
  if (dryRun) {
    console.log('配套清单 ' + extensionReleaseObjectName(extensionVersion) + '：')
    console.log(JSON.stringify(buildExtensionRelease(extensionVersion, manifest), null, 2))
    console.log('latest.json：')
    console.log(JSON.stringify(manifest, null, 2))
    return
  }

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

  const extensionRelease = buildExtensionRelease(extensionVersion, manifest)
  const extensionObject = extensionReleaseObjectName(extensionVersion)
  console.log('上传 ' + extensionObject + '（扩展 ' + extensionVersion + ' → Windows 程序 ' + manifest.version + '）…')
  await client.put(extensionObject, Buffer.from(JSON.stringify(extensionRelease, null, 2) + '\n', 'utf8'), {
    mime: 'application/json',
    // 同一个扩展版本以后再配更新的 Windows 程序时这份清单会被覆盖，不能长缓存。
    headers: { 'Cache-Control': 'no-store' },
  })

  const manifestObject = prefix + 'latest.json'
  console.log('上传 ' + manifestObject + ' …')
  await client.put(manifestObject, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'), {
    mime: 'application/json',
    // 清单要立刻生效：不能长缓存，否则刚发版用户还读到旧版本。
    headers: { 'Cache-Control': 'no-store' },
  })
  console.log('发布完成：')
  console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + zipObject)
  console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + extensionObject)
  console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + manifestObject)
}

if (import.meta.main) {
  main().catch(error => {
    console.error('发布失败：' + ((error && error.message) || error))
    process.exitCode = 1
  })
}
