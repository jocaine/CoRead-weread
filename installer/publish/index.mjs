#!/usr/bin/env node
// 把本次发版的便携包和最新版本清单上传到阿里云 OSS。
//
// 运行环境：GitHub Actions（.github/workflows/release.yml）。凭据只从环境变量读，
// 不写进仓库、不打印出来：
//   OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET / OSS_BUCKET / OSS_REGION
//
// 上传顺序不能反：先把 ZIP 放好，最后才覆盖 latest.json。清单是客户端判断“有新版本”
// 的唯一信号，它一旦指向新版本，对应文件必须已经能下载。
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

function fail(message) { throw new Error(message) }

async function buildManifest() {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'receiver', 'package.json'), 'utf8'))
  const version = String(pkg.version || '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail('receiver/package.json 里的版本号不是 x.y.z：' + version)
  const fileName = portablePackageName(version)
  const zipPath = path.join(outDir, fileName)
  if (!fs.existsSync(zipPath)) fail('找不到 ' + zipPath + '，请先打包便携包')
  const stat = fs.statSync(zipPath)
  if (!stat.isFile() || stat.size <= 0) fail('便携包是空的或不是文件：' + zipPath)
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(zipPath)) hash.update(chunk)
  return {
    zipPath,
    manifest: { version, file: fileName, size: stat.size, sha256: hash.digest('hex') },
  }
}

async function main() {
  const { zipPath, manifest } = await buildManifest()
  console.log('准备发布 ' + manifest.file + '（' + (manifest.size / 1e6).toFixed(1) + ' MB）')
  console.log('sha256 ' + manifest.sha256)
  if (dryRun) {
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

  const manifestObject = prefix + 'latest.json'
  console.log('上传 ' + manifestObject + ' …')
  await client.put(manifestObject, Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'), {
    mime: 'application/json',
    // 清单要立刻生效：不能长缓存，否则刚发版用户还读到旧版本。
    headers: { 'Cache-Control': 'no-store' },
  })
  console.log('发布完成：')
  console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + zipObject)
  console.log('  https://' + bucket + '.' + region + '.aliyuncs.com/' + manifestObject)
}

main().catch(error => {
  console.error('发布失败：' + ((error && error.message) || error))
  process.exitCode = 1
})
