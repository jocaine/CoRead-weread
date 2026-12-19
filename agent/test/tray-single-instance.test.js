#!/usr/bin/env node
/**
 * 托盘单实例互斥体（installer/launcher/tray.ps1 顶部那段）—— 回归测试（2026-12）
 *
 * 背景（用户报的 bug）：点「退出 CoRead」后托盘还在等 agent 保存记忆（最长约 90 秒）。
 * 这时双击 Start-CoRead.vbs，会起第二个 PowerShell 跑 tray.ps1；它拿不到互斥体，就弹
 * 「CoRead 已经在运行了」的 MessageBox 停在那里。可是 `new Mutex(false, name, ref createdNew)`
 * 在 createdNew=false 时**仍然拿到一张指向已有互斥体的句柄** —— 只要这个弹窗进程活着，
 * 原托盘退出后内核也不会销毁这块互斥体，于是后面每次启动都被判成「仍在运行」。
 *
 * 现在的行为（这条测试盯着三件事）：
 *   1. 已有一份在正常运行时，新启动**不发弹窗**：Set 一下气泡事件就立刻退出；
 *      正在运行的那份托盘在 100ms 定时器里收到事件、弹托盘气泡。
 *   2. 旧托盘正在退出时（Local\CoReadTrayExiting 存在），新启动**安静地等**，
 *      旧托盘一退出它就接管启动 —— 不会弹出一句几秒后就不成立的「已经在运行」。
 *   3. 原托盘结束后，下一次启动能正常成为持有者（句柄没有被前一个失败者续命）。
 *
 * 做法：把 tray.ps1 里**真正的**那段代码原样抠出来（局部把互斥体名字换成每个测试独有的，
 * 免得撞上本机真在跑的 CoRead），套一层只写日志/等释放文件的壳，起真的 powershell 子进程跑。
 *
 * 跑法：node --test agent/test/tray-single-instance.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const TRAY_PS1 = process.env.COREAD_TRAY_PS1 || path.join(ROOT, 'installer', 'launcher', 'tray.ps1')

/** 从 tray.ps1 里原样抠出「单实例保护」这一段（守卫必须盯着真代码，不能抄一份进来） */
function extractSingleInstance() {
  const src = fs.readFileSync(TRAY_PS1, 'utf8')
  const from = src.indexOf('function Test-TrayExiting {')
  const to = src.indexOf('# ── 拉起一个子进程')
  assert.ok(from > 0 && to > from,
    `在 ${TRAY_PS1} 里找不到单实例保护段（Test-TrayExiting … 拉起一个子进程），测试要跟着改`)
  return src.slice(from, to)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred, ms, what) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (pred()) return
    await sleep(100)
  }
  assert.fail(`等待超时（${ms} ms）：${what}`)
}

function waitExit(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) { resolve(true); return }
    const timer = setTimeout(() => { child.removeListener('exit', onExit); resolve(false) }, ms)
    function onExit() { clearTimeout(timer); resolve(true) }
    child.once('exit', onExit)
  })
}

const readLog = (file) => {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch { return '' }
}
const linesWith = (log, needle) => log.split(/\r?\n/).filter((l) => l.includes(needle))

/** 造这个测试专用的「托盘替身」脚本：真代码 + 只会写日志/等释放文件的壳 */
function makeHarness(tmp, tag) {
  // 局部改名：所有 Local\CoReadTray* 都变成 Local\CoReadTray_<tag>*，不碰本机真实托盘
  const block = extractSingleInstance().replaceAll('Local\\CoReadTray', `Local\\CoReadTray_${tag}`)
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    "function Write-Log($name, $msg) { Add-Content -LiteralPath $env:TEST_LOG -Value ('LOG ' + $msg) -Encoding UTF8 }",
    block,
    "Add-Content -LiteralPath $env:TEST_LOG -Value ('PRIMARY pid=' + $PID) -Encoding UTF8",
    '$release = $env:TEST_RELEASE',
    '$stopAt = (Get-Date).AddSeconds(90)',
    'while (-not (Test-Path -LiteralPath $release) -and (Get-Date) -lt $stopAt) {',
    '  if ($script:notifyEvent) {',
    "    try { if ($script:notifyEvent.WaitOne(0)) { Add-Content -LiteralPath $env:TEST_LOG -Value ('BALLOON pid=' + $PID) -Encoding UTF8 } } catch {}",
    '  }',
    '  Start-Sleep -Milliseconds 100',
    '}',
  ].join('\r\n')
  const file = path.join(tmp, `harness-${tag}.ps1`)
  // ⚠️ 必须带 UTF-8 BOM：抠出来的代码里有中文，PowerShell 5.1 把无 BOM 的 UTF-8 当 GBK
  fs.writeFileSync(file, '\uFEFF' + ps, 'utf8')
  return file
}

function spawnPs(script, env) {
  return spawn('powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { stdio: 'ignore', env: { ...process.env, ...env } })
}

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-tray-single-'))
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const log = path.join(tmp, 'test.log')
  const release = path.join(tmp, 'release')
  const harness = makeHarness(tmp, tag)
  const procs = []
  t.after(() => {
    for (const p of procs) { try { p.kill() } catch {} }
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })
  return { tmp, tag, log, release, harness, procs, env: { TEST_LOG: log, TEST_RELEASE: release } }
}

test('已在运行：新启动只发气泡信号就退出，不留在弹窗上；原托盘结束后能正常再启动', async (t) => {
  const { log, harness, procs, env } = setup(t)

  const a = spawnPs(harness, env); procs.push(a)
  await waitFor(() => /PRIMARY pid=/.test(readLog(log)), 30000, '第一份托盘要成为持有者')
  const aPid = Number(/PRIMARY pid=(\d+)/.exec(readLog(log))[1])
  assert.equal(aPid, a.pid)

  // 第二份：真有一份在运行 → 必须很快退出（发气泡信号），不能停在 MessageBox 上
  const b = spawnPs(harness, env); procs.push(b)
  const bExited = await waitExit(b, 20000)
  assert.ok(bExited, '第二份启动应在发完气泡信号后立刻退出 —— 不能停在「已经在运行」的弹窗上')
  assert.equal(linesWith(readLog(log), 'PRIMARY').length, 1, '第二份不能又成为持有者')
  await waitFor(() => /BALLOON pid=/.test(readLog(log)), 10000, '正在运行的那份托盘应收到气泡信号')
  assert.equal(Number(/BALLOON pid=(\d+)/.exec(readLog(log))[1]), aPid, '气泡应由正在运行的那一份托盘来弹')

  // 原托盘退出后，下一次启动必须能拿到互斥体（句柄没有被前一个失败者续命）
  a.kill()
  await waitExit(a, 10000)
  const c = spawnPs(harness, env); procs.push(c)
  await waitFor(() => linesWith(readLog(log), 'PRIMARY').length === 2, 30000, '原托盘结束后，新启动应能拿到互斥体并启动')
  const second = linesWith(readLog(log), 'PRIMARY')[1]
  assert.equal(Number(/pid=(\d+)/.exec(second)[1]), c.pid)
})

test('正在退出：新的启动安静地等旧托盘退完再接管，不弹「已经在运行」', async (t) => {
  const { tmp, tag, log, harness, procs, env } = setup(t)

  const a = spawnPs(harness, env); procs.push(a)
  await waitFor(() => /PRIMARY pid=/.test(readLog(log)), 30000, '第一份托盘要成为持有者')

  // 模拟旧托盘点了「退出 CoRead」：它创建并持有 Local\CoReadTrayExiting 标记
  const holderScript = path.join(tmp, 'holder.ps1')
  fs.writeFileSync(holderScript, '\uFEFF' + [
    'param([string]$Name, [string]$Ready)',
    '$m = [System.Threading.Mutex]::new($false, $Name)',
    "[IO.File]::WriteAllText($Ready, '1')",
    'Start-Sleep -Seconds 120',
  ].join('\r\n'), 'utf8')
  const ready = path.join(tmp, 'ready')
  const holder = spawn('powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', holderScript,
     '-Name', `Local\\CoReadTray_${tag}Exiting`, '-Ready', ready],
    { stdio: 'ignore' })
  procs.push(holder)
  await waitFor(() => fs.existsSync(ready), 15000, '退出中标记要挂上')

  // 这时新启动：应安静等待，不能自己成为持有者，也不能退出/弹窗
  const b = spawnPs(harness, env); procs.push(b)
  await sleep(2000)
  assert.equal(b.exitCode, null, '旧托盘还在退出时，新启动应处于等待状态（而不是弹窗或退出）')
  assert.equal(linesWith(readLog(log), 'PRIMARY').length, 1, '旧托盘还没退完，新进程不能抢着成为持有者')

  // 旧托盘退干净（先释放主互斥体，再撤掉退出中标记）→ 等着的 b 应自动接管
  a.kill()
  await waitExit(a, 10000)
  holder.kill()
  await waitExit(holder, 10000)
  await waitFor(() => linesWith(readLog(log), 'PRIMARY').length === 2, 30000, '旧托盘退出后，等待中的新启动应自动接管')
  const second = linesWith(readLog(log), 'PRIMARY')[1]
  assert.equal(Number(/pid=(\d+)/.exec(second)[1]), b.pid, '接管者应是刚才安静等待的那个进程')
})
