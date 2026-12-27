/**
 * 读托盘的“在线模式”偏好，供 QQ 登录页在登录后提醒用户是否已开启。
 * 只读 data\config 下的两个文件；不触发任何系统设置改动。
 */
import fs from 'node:fs'

export function parseOnlineModeEnabled(raw) {
  const text = String(raw == null ? '' : raw).trim().toLowerCase()
  return text === 'on' || text === '1' || text === 'true'
}

export function readOnlineModeStatus(prefFile, lidFile) {
  let enabled = false
  let lidKeep = false
  try { enabled = parseOnlineModeEnabled(fs.readFileSync(prefFile, 'utf8')) } catch {}
  try {
    const parsed = JSON.parse(fs.readFileSync(lidFile, 'utf8'))
    lidKeep = !!(parsed && parsed.keep)
  } catch {}
  return { enabled, lidKeep }
}
