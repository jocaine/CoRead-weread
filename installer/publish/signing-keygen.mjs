#!/usr/bin/env node
// 生成「后台安装包发布清单」的签名钥匙（RSA-4096 / RSASSA-PKCS1-v1_5 + SHA-256）。
//
// 为什么要它：扩展内置公钥，发版脚本用私钥给清单签名；用户更新时扩展/更新脚本验签，
// 确认版本号与 SHA-256 来自官方发布，而不是被人换过的服务器文件。
//
// 用法：
//   node installer/publish/signing-keygen.mjs --private-key <仓库外的私钥路径> [--force]
// 默认把公钥写到：
//   extension/release-public-key.js            （扩展验签用：SPKI base64）
//   installer/launcher/release-public-key.xml  （update.ps1 验签用：RSA XML）
//
// 私钥拒绝写进仓库目录；只打印公钥指纹，不打印私钥内容。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
function fail(message) { console.error('钥匙生成失败：' + message); process.exit(1) }
function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : ''
}
const privateKeyPathRaw = argValue('--private-key')
if (!privateKeyPathRaw) fail('缺少 --private-key <仓库外的私钥保存路径>')
const privateKeyPath = path.resolve(privateKeyPathRaw)
const rel = path.relative(repoRoot, privateKeyPath)
if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) fail('私钥不能放在仓库目录里（会被提交/打包）：' + privateKeyPath)
if (fs.existsSync(privateKeyPath) && !process.argv.includes('--force')) fail('私钥文件已存在：' + privateKeyPath + '。要轮换钥匙请先备份旧钥匙并显式加 --force')

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 4096, publicExponent: 0x10001 })
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
const jwk = publicKey.export({ format: 'jwk' })
const modulusB64 = Buffer.from(jwk.n, 'base64url').toString('base64')
const exponentB64 = Buffer.from(jwk.e, 'base64url').toString('base64')
const xml = '<RSAKeyValue><Modulus>' + modulusB64 + '</Modulus><Exponent>' + exponentB64 + '</Exponent></RSAKeyValue>'
const fingerprint = crypto.createHash('sha256').update(spkiDer).digest('hex').match(/.{2}/g).join(':')

fs.mkdirSync(path.dirname(privateKeyPath), { recursive: true, mode: 0o700 })
fs.writeFileSync(privateKeyPath, privatePem, { mode: 0o600, flag: process.argv.includes('--force') ? 'w' : 'wx' })

const jsPath = path.join(repoRoot, 'extension', 'release-public-key.js')
const js = [
  '/**',
  ' * 发布签名公钥（自动生成，勿手改）。由 installer/publish/signing-keygen.mjs 写出。',
  ' * 扩展只拿它「验签」，不能用来签名；私钥永远不进仓库、不进安装包。',
  ' */',
  "export const RELEASE_PUBLIC_KEY_SPKI_B64 = '" + spkiDer.toString('base64') + "'",
  ''
].join('\n')
fs.writeFileSync(jsPath, js, 'utf8')
const xmlPath = path.join(repoRoot, 'installer', 'launcher', 'release-public-key.xml')
fs.writeFileSync(xmlPath, xml + '\n', 'utf8')
console.log('私钥：' + privateKeyPath + '（请离线备份，不要上传、不要放进仓库）')
console.log('公钥已写入：' + jsPath)
console.log('公钥已写入：' + xmlPath)
console.log('公钥指纹（SHA-256）：' + fingerprint)
