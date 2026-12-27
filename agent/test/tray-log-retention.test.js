// 子进程日志保留（2026-12-27）
// Start-Process 的 stdout/stderr 重定向每次都会清空旧文件；receiver/agent 崩溃后
// 托盘一补拉，上一份报错就没了。这里跑真的 tray.ps1 片段，确认：
//   1. 启动前把上一份非空 out/err 移进 logs\\history，内容原样保住；
//   2. 新进程正常写入当前 out/err；
//   3. logs\\history 里 48 小时以前的旧归档会被清掉，48 小时以内的留下。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const TRAY = process.env.COREAD_TRAY_PS1 || path.join(ROOT, 'installer/launcher/tray.ps1')

function extractStartChildWithHelpers() {
  const src = fs.readFileSync(TRAY, 'utf8')
  const from = src.indexOf('function Start-Child(')
  const to = src.indexOf('function Get-PortOwner(')
  assert.ok(from > 0 && to > from, '找不到 Start-Child / Get-PortOwner 这段')
  // 辅助函数写在 Start-Child 前面，随这段一起原样抠出来。
  const fromHelpers = src.indexOf('function Remove-ExpiredChildLogs')
  assert.ok(fromHelpers > 0 && fromHelpers < from, '找不到 Remove-ExpiredChildLogs')
  return src.slice(fromHelpers, to)
}

test('托盘重启子进程前保留旧 stdout/stderr，只清理 48 小时前的归档', { skip: process.platform !== 'win32' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-log-retention-'))
  try {
    const pkgRoot = path.join(tmp, 'CoRead 1.0.1 portable')
    const logsDir = path.join(pkgRoot, 'logs')
    const historyDir = path.join(logsDir, 'history')
    const agentDir = path.join(pkgRoot, 'agent')
    fs.mkdirSync(historyDir, { recursive: true })
    fs.mkdirSync(agentDir, { recursive: true })

    // 上一份日志（模拟崩溃前留下的内容）与非空 stderr
    fs.writeFileSync(path.join(logsDir, 'agent.out.log'), 'OLD-OUT: last words before exit\n', 'utf8')
    fs.writeFileSync(path.join(logsDir, 'agent.err.log'), 'OLD-ERR: previous stderr\n', 'utf8')
    // 一个过期归档（应删）与一个仍在 48 小时内的归档（应留）
    const expired = path.join(historyDir, 'agent.out.20200101-000000000.log')
    const recent = path.join(historyDir, 'agent.err.20200101-000000000.log')
    fs.writeFileSync(expired, 'EXPIRED\n', 'utf8')
    fs.writeFileSync(recent, 'RECENT\n', 'utf8')
    const now = Date.now()
    fs.utimesSync(expired, new Date(now - 49 * 3600 * 1000), new Date(now - 49 * 3600 * 1000))
    fs.utimesSync(recent, new Date(now - 24 * 3600 * 1000), new Date(now - 24 * 3600 * 1000))

    fs.writeFileSync(path.join(agentDir, 'probe.cjs'),
      "const fs = require('fs'); const path = require('path');\n" +
      "console.log('NEW-OUT'); console.error('NEW-ERR');\n" +
      "fs.writeFileSync(path.join(__dirname, 'ran.txt'), 'ok')\n")

    const ps = [
      '$ErrorActionPreference = "Stop"',
      '$PackageRoot = $env:PROBE_ROOT',
      "$LogDir = Join-Path $PackageRoot 'logs'",
      '$Node = $env:PROBE_NODE',
      '$script:children = @{ agent = $null; receiver = $null }',
      'function Write-Log($name, $msg) { Add-Content -Path (Join-Path $LogDir "$name.log") -Value $msg }',
      extractStartChildWithHelpers(),
      "$p = Start-Child 'agent' 'agent\\probe.cjs'",
      'if ($p) { [void]$p.WaitForExit(10000) }',
    ].join('\n')
    const shimPath = path.join(tmp, 'shim.ps1')
    fs.writeFileSync(shimPath, '\uFEFF' + ps, 'utf8')
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', shimPath], {
      stdio: 'ignore', timeout: 120000,
      env: { ...process.env, PROBE_ROOT: pkgRoot, PROBE_NODE: process.execPath },
    })
    assert.equal(r.status, 0, 'PowerShell 跑 Start-Child 应正常结束（退出码 ' + r.status + '）')

    const history = fs.readdirSync(historyDir).sort()
    assert.ok(!history.includes('agent.out.20200101-000000000.log'), '49 小时前的归档应被清理')
    assert.ok(history.includes('agent.err.20200101-000000000.log'), '24 小时前的归档应保留')

    const outArchives = history.filter((f) => /^agent\.out\.\d{8}-\d{9}(-\d+)?\.log$/.test(f))
    const errArchives = history.filter((f) => /^agent\.err\.\d{8}-\d{9}(-\d+)?\.log$/.test(f))
    assert.equal(outArchives.length, 1, '旧 stdout 应存成一个时间戳归档')
    assert.equal(errArchives.length, 2, '旧 stderr 的新归档 + 24 小时内原有归档都应保留')
    assert.equal(fs.readFileSync(path.join(historyDir, outArchives[0]), 'utf8'), 'OLD-OUT: last words before exit\n')
    const archivedErr = errArchives.find((f) => f !== 'agent.err.20200101-000000000.log')
    assert.ok(archivedErr, '应有一个新生成的 stderr 归档')
    assert.equal(fs.readFileSync(path.join(historyDir, archivedErr), 'utf8'), 'OLD-ERR: previous stderr\n')

    assert.match(fs.readFileSync(path.join(logsDir, 'agent.out.log'), 'utf8'), /NEW-OUT/, '新进程的 stdout 仍写入当前日志')
    assert.match(fs.readFileSync(path.join(logsDir, 'agent.err.log'), 'utf8'), /NEW-ERR/, '新进程的 stderr 仍写入当前日志')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
