// 托盘“在线模式”：真实调用 Windows 电源请求接口，验证插电申请/电池释放/菜单文案/偏好保存，
// 以及可选的“插电合盖继续运行”：记录原值、只改一次、关闭恢复且不覆盖用户后来改的值。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const TRAY = path.join(ROOT, 'installer', 'launcher', 'tray.ps1')

test('托盘在线模式：插电申请保持唤醒、电池释放、可选合盖继续且关闭恢复原值', { skip: process.platform !== 'win32' }, () => {
  const raw = fs.readFileSync(TRAY)
  assert.deepEqual([...raw.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'tray.ps1 必须保留 UTF-8 BOM，Windows PowerShell 5.1 才按 UTF-8 读中文')
  const source = raw.toString('utf8')
  const start = source.indexOf('# ── 在线模式')
  const end = source.indexOf('# ── coread://')
  assert.ok(start >= 0 && end > start, '在线模式代码段应存在')
  const block = source.slice(start, end)
  assert.match(source, /Update-OnlinePowerRequest\s*\r?\n\s*Update-OnlineLidKeep\s*\r?\n\s*Update-OnlineMenu\s*\r?\n\s*Start-StatusCheck/, '5 秒巡检应刷新在线模式与合盖状态')
  assert.match(source, /Release-OnlinePowerRequest\s*\r?\n\s*Restore-OnlineLidIfNeeded\s*\r?\n\s*\$jobTimer\.Stop\(\)/, '托盘退出时应释放请求并恢复合盖设置')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-tray-online-'))
  try {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$PackageRoot = '" + tmpRoot.replace(/'/g, "''") + "'",
      "$script:quitting = $false",
      "function Write-Log($n, $m) { }",
      block,
      "function Test-OnAcPower { return $script:testAc }",
      "$script:testAc = $true",
      "$script:onlineWanted = $true",
      "Update-OnlinePowerRequest",
      "if ($script:onlineRequest -eq [IntPtr]::Zero) { throw 'no request created on AC' }",
      "$h = $script:onlineRequest",
      "Update-OnlinePowerRequest",
      "if ($script:onlineRequest -ne $h) { throw 'request recreated unnecessarily' }",
      "$script:itemOnline = [pscustomobject]@{ Text = ''; Checked = $false; ToolTipText = '' }",
      "$script:itemLid = [pscustomobject]@{ Text = ''; Checked = $false; ToolTipText = ''; Visible = $false }",
      "Update-OnlineMenu",
      "if ($script:itemOnline.Text -notlike '*插电保持唤醒*') { throw 'bad AC label' }",
      "if (-not $script:itemLid.Visible -or $script:itemLid.Text -notlike '*关*') { throw 'lid item should be visible and off' }",
      "$script:testAc = $false",
      "Update-OnlinePowerRequest",
      "Update-OnlineMenu",
      "if ($script:onlineRequest -ne [IntPtr]::Zero) { throw 'request not released on battery' }",
      "if ($script:itemOnline.Text -notlike '*电池供电，已暂停*') { throw 'bad battery label' }",
      "$script:onlineWanted = $false",
      "$script:testAc = $true",
      "Update-OnlinePowerRequest",
      "if ($script:onlineRequest -ne [IntPtr]::Zero) { throw 'request created while disabled' }",
      "Save-OnlineModePref",
      "if ([IO.File]::ReadAllText($script:onlinePrefFile) -ne 'off') { throw 'bad off pref' }",
      "$script:onlineWanted = $true",
      "Save-OnlineModePref",
      "if ([IO.File]::ReadAllText($script:onlinePrefFile) -ne 'on') { throw 'bad on pref' }",
      "",
      "# 合盖继续：用假的电源设置读写函数验证状态机，不碰本机真实电源计划",
      "$script:lidNow = 1",
      "$script:setCalls = @()",
      "function Get-LidAcIndex { return $script:lidNow }",
      "function Set-LidAcIndex([int]$Index) { $script:setCalls += $Index; $script:lidNow = $Index; return $true }",
      "$script:onlineLidKeep = $true",
      "$script:onlineLidChanged = $false",
      "$script:onlineLidOriginal = $null",
      "Update-OnlineLidKeep",
      "if ($script:lidNow -ne 0 -or -not $script:onlineLidChanged -or $script:onlineLidOriginal -ne 1) { throw 'lid keep did not apply/record original' }",
      "Update-OnlineLidKeep",
      "if (($script:setCalls | Measure-Object).Count -ne 1) { throw 'lid keep wrote more than once' }",
      "Update-OnlineMenu",
      "if ($script:itemLid.Text -notlike '*继续运行：开*') { throw 'bad lid on label' }",
      "$script:onlineLidKeep = $false",
      "Update-OnlineLidKeep",
      "if ($script:lidNow -ne 1 -or $script:onlineLidChanged) { throw 'lid keep did not restore original' }",
      "Update-OnlineMenu",
      "if ($script:itemLid.Text -notlike '*继续运行：关*') { throw 'bad lid off label' }",
      "",
      "# 用户后来自己把合盖改成别的值：关闭时不能覆盖用户的新选择",
      "$script:lidNow = 2",
      "$script:setCalls = @()",
      "$script:onlineLidKeep = $true",
      "$script:onlineLidChanged = $false",
      "$script:onlineLidOriginal = $null",
      "Update-OnlineLidKeep",
      "if ($script:lidNow -ne 0 -or $script:onlineLidOriginal -ne 2) { throw 'lid keep should record original 2' }",
      "$script:lidNow = 3",
      "$script:onlineLidKeep = $false",
      "Update-OnlineLidKeep",
      "if ($script:lidNow -ne 3) { throw 'lid restore overwrote user value' }",
      "if ($script:onlineLidChanged) { throw 'lid changed flag should clear after detecting user value' }",
      "",
      "# 已经是“不采取任何操作”时不再重复写，菜单也不显示等待生效",
      "$script:lidNow = 0",
      "$script:setCalls = @()",
      "$script:onlineWanted = $true",
      "$script:onlineLidKeep = $true",
      "$script:onlineLidChanged = $false",
      "$script:onlineLidAlreadyOk = $false",
      "Update-OnlineLidKeep",
      "if (-not $script:onlineLidAlreadyOk -or ($script:setCalls | Measure-Object).Count -ne 0) { throw 'already no-action lid should not be rewritten' }",
      "Update-OnlineMenu",
      "if ($script:itemLid.Text -notlike '*插电合盖继续运行：开' -or $script:itemLid.Text -like '*等待*') { throw ('bad already-ok lid label: ' + $script:itemLid.Text) }",
      "",
      "# 在线模式关闭时不改动合盖设置",
      "$script:lidNow = 1",
      "$script:onlineLidAlreadyOk = $false",
      "$script:setCalls = @()",
      "$script:onlineWanted = $false",
      "$script:onlineLidKeep = $true",
      "$script:onlineLidChanged = $false",
      "Update-OnlineLidKeep",
      "if ($script:lidNow -ne 1 -or ($script:setCalls | Measure-Object).Count -ne 0) { throw 'lid changed while online mode off' }",
      "Write-Output 'PASS tray online mode'",
    ].join('\n')
    const testPath = path.join(tmpRoot, 'online-mode-test.ps1')
    fs.writeFileSync(testPath, '\uFEFF' + script, 'utf8')
    const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', testPath], { encoding: 'utf8', timeout: 25000, windowsHide: true })
    assert.equal(result.status, 0, (result.error && result.error.message) + '\n' + result.stdout + result.stderr)
    assert.match(result.stdout, /PASS tray online mode/)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
