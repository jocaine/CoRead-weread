/**
 * 判断 CoRead 自己拉起的 NapCat 代管进程是否还活着，以及电脑上是否另有普通 QQ。
 *
 * 2026-12-26：电脑睡眠唤醒后，旧代管进程其实还在，只是心跳文件的时间戳停留在睡前。
 * 巡检若只看“心跳是否在 8 秒内”，会把旧进程误判为死掉，再拉起第二个代管/QQ：
 * 新 QQ 抢登录把旧号顶成离线，随后普通 QQ 检测又把新 QQ 当成“用户另开的 QQ”，
 * 于是页面莫名提示电脑上还开着另一个 QQ，点「重新检查」重启一次又能恢复。
 * 心跳过期时用 hostPid 再确认进程是否仍在，旧进程活着就不再重复启动。
 */
import fs from 'node:fs'
import path from 'node:path'

export function isPidRunning(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (e) {
    // Windows 上对同用户进程一般能查到；EPERM 表示进程存在但当前身份无权发信号。
    return !!(e && e.code === 'EPERM')
  }
}

export function hostStateAlive(stateFile, { now = Date.now(), freshMs = 8000, pidRunning = isPidRunning } = {}) {
  let st
  try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { return false }
  if (!st || !['starting', 'running'].includes(st.phase)) return false
  const age = now - Number(st.updatedAt || 0)
  if (age >= 0 && age < freshMs) return true
  // 心跳过期（最常见的是系统睡眠）不等于进程退出：进程还在就等它恢复心跳。
  return pidRunning(Number(st.hostPid))
}

/**
 * PowerShell 只读查询：统计不是 CoRead 自带 NapCat 引导器拉起的 QQ 主进程数。
 * 排除判断改为看所有从本项目 NapCatWinBootMain.exe 启动的 QQ，而不只认状态文件里
 * 最新一个 bootPid；这样即使出现重复/残留的自有实例，也不会被误报成“用户的普通 QQ”。
 */
export function buildOtherQqCheckScript(napcatDir, bootPid = 0) {
  const bootExe = path.join(napcatDir, 'NapCatWinBootMain.exe').replace(/'/g, "''")
  const stateBoot = Number.isInteger(Number(bootPid)) && Number(bootPid) > 0 ? Number(bootPid) : 0
  return [
    "$bootExe = '" + bootExe + "'",
    "$boots = @(Get-CimInstance Win32_Process -Filter \"Name='NapCatWinBootMain.exe'\" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $bootExe } | ForEach-Object { [int]$_.ProcessId })",
    "if (" + stateBoot + " -gt 0 -and ($boots -notcontains " + stateBoot + ")) { $boots += " + stateBoot + " }",
    "$n = @(Get-CimInstance Win32_Process -Filter \"Name='QQ.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' -and ($boots -notcontains [int]$_.ParentProcessId) }).Count",
    "[Console]::Out.Write([string]$n)",
  ].join('; ')
}
