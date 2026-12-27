// Z-Library 登录态持久化（data\config\zlib-auth.json，2026-12）
//
// 为什么需要：后端下载默认是「匿名会话」，匿名额度按出口 IP 算（约 5 本/日）；
// 在浏览器里登录 Z-Library 后拿到的账号 Cookie（remix_userid + remix_userkey，
// 少数镜像用 zlibrary_session / remind_me）能让后端按账号额度下载（约 10 本/日）。
// 扩展从已登录的镜像页读出这些 Cookie，随 /book-finder/import 交给后端，这里存下来；
// 之后搜索/下载自动带上。文件里含登录凭证，只留在本机，不打日志、不进聊天内容。

import fs from 'fs'
import path from 'path'
import { CONFIG_DIR } from './paths.js'
import { writeFileAtomic } from './atomic-write.js'
import { setZlibAuthCookies, clearZlibAuthCookies, getZlibAuthCookies } from './zlib.js'

export const ZLIB_AUTH_FILE = path.join(CONFIG_DIR, 'zlib-auth.json')

/** 保存账号 Cookie（对象或 [{name,value}] 数组）。没有可识别的登录 Cookie 时什么都不改。 */
export function saveZlibAuth(input, { file = ZLIB_AUTH_FILE } = {}) {
  const names = setZlibAuthCookies(input)
  if (!names.length) return { ok: false, names: [] }
  const cookies = getZlibAuthCookies()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (!writeFileAtomic(file, JSON.stringify({ cookies }, null, 2) + '\n')) throw Error('写入失败')
  } catch (e) {
    return { ok: false, names, error: String((e && e.message) || e) }
  }
  return { ok: true, names }
}

/** 启动时读回上次记住的登录态；文件不存在/读不了就当没有（不影响匿名下载）。 */
export function loadZlibAuth({ file = ZLIB_AUTH_FILE } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const input = raw && typeof raw === 'object' ? (raw.cookies || raw) : {}
    const names = setZlibAuthCookies(input)
    return { ok: names.length > 0, names }
  } catch {
    return { ok: false, names: [] }
  }
}

export function clearZlibAuth({ file = ZLIB_AUTH_FILE } = {}) {
  clearZlibAuthCookies()
  try { fs.rmSync(file, { force: true }) } catch {}
  return { ok: true }
}
