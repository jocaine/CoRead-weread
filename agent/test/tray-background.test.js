// 用真实后台任务函数验证：查询等待期间，窗口事件仍持续处理。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { spawn } from 'node:child_process'
import http from 'node:http'
const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('托盘慢查询不阻塞窗口，重复请求合并，完成后回到界面处理结果', { skip: process.platform !== 'win32' }, () => {
  const source = fs.readFileSync(path.join(__dirname, '../../installer/launcher/tray.ps1'), 'utf8')
  const helpers = source.slice(source.indexOf('$script:trayJobs ='), source.indexOf('# ── 单实例保护'))
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    function Write-Log($name,$msg) { }
    ${helpers}
    $script:ticks = 0
    $script:completed = 0
    $script:failed = 0
    function Write-Log($name,$msg) { if ($msg -like '*失败*') { $script:failed++ } }
    $form = New-Object Windows.Forms.Form
    $button = New-Object Windows.Forms.Button
    $form.Controls.Add($button)
    $script:clicks = 0
    $button.add_Click({ $script:clicks++ })
    $form.Show()
    $timer = New-Object Windows.Forms.Timer
    $timer.Interval = 30
    $timer.add_Tick({ $script:ticks++; $button.PerformClick(); Receive-TrayJobs })
    $timer.Start()
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Start-TrayJob 'slow' 'Start-Sleep -Milliseconds 1600; "done"' @() { param($r)
      if ($r[0] -ne 'done') { throw 'bad result' }
      $script:completed++
    }
    Start-TrayJob 'slow' 'throw "duplicate"' @() { throw 'duplicate callback' }
    if ($sw.ElapsedMilliseconds -gt 800) { throw 'start blocked UI' }
    while ($sw.ElapsedMilliseconds -lt 5000 -and $script:completed -eq 0) {
      [Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 5
    }
    Start-TrayJob 'failure' 'throw "expected failure"' @() { throw 'must not consume failure' }
    while ($sw.ElapsedMilliseconds -lt 6000 -and $script:failed -eq 0) {
      [Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 5
    }
    $timer.Stop(); $form.Close(); $form.Dispose()
    if ($script:completed -ne 1 -or $script:clicks -lt 15 -or $script:failed -ne 1 -or $script:trayJobs.Count -ne 0) {
      throw "completed=$script:completed clicks=$script:clicks failures=$script:failed jobs=$($script:trayJobs.Count)"
    }
    Write-Output "PASS clicks=$script:clicks completed=$script:completed failures=$script:failed"
  `
  const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 12000, windowsHide: true })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /PASS clicks=/)
})

test('浏览器后台结果保留零个、一个、多个浏览器，并完成待打开动作', { skip: process.platform !== 'win32' }, () => {
  const source = fs.readFileSync(path.join(__dirname, '../../installer/launcher/tray.ps1'), 'utf8')
  const helpers = source.slice(source.indexOf('$script:trayJobs ='), source.indexOf('# ── 单实例保护'))
  const browsers = source.slice(source.indexOf('$script:readerBrowsers = @()'), source.indexOf('# ── 用哪个浏览器打开：'))
  const script = `
    $ErrorActionPreference = 'Stop'
    function Write-Log($name,$msg) { throw $msg }
    ${helpers}
    ${browsers}
    function Find-BrowserByExeName { }
    function Get-InstalledUnpackedExtensions { }
    function Find-ReaderBrowsers {
      $out = @()
      for ($i=0; $i -lt [int]$PackageRoot; $i++) { $out += @{ Key = "browser$i"; Exe = "browser$i.exe" } }
      return ,$out
    }
    function Update-ReaderBrowserMenu { $script:updates++ }
    function Open-Reader([switch]$UseCached) { if (-not $UseCached) { throw 'rescanning' }; $script:opened++ }
    $script:updates = 0; $script:opened = 0
    foreach ($count in 0,1,2) {
      $PackageRoot = [string]$count
      $script:openReaderAfterScan = $true
      Request-ReaderBrowserScan
      $deadline = (Get-Date).AddSeconds(4)
      while ($script:trayJobs.Count -and (Get-Date) -lt $deadline) { Receive-TrayJobs; Start-Sleep -Milliseconds 10 }
      $list = Get-ReaderBrowsers
      if ($list.Count -ne $count) { throw "expected $count browsers, got $($list.Count)" }
      if ($count -gt 0 -and $list[0].Key -ne 'browser0') { throw 'browser fields lost' }
    }
    if ($script:updates -ne 3 -or $script:opened -ne 3) { throw 'callback missing' }
    Write-Output 'PASS browser results'
  `
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /PASS browser results/)
})

test('状态检查走后台任务：界面线程立即返回，结果回到界面生效', { skip: process.platform !== 'win32' }, () => {
  const trayPath = path.join(__dirname, '../../installer/launcher/tray.ps1').replace(/'/g, "''")
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile('${trayPath}', [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw 'tray.ps1 parse error' }
    $defs = @{}
    $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { $defs[$_.Name] = $_.Extent.Text }
    foreach ($n in 'Start-TrayJob','Receive-TrayJobs','Get-CoreadProcesses','Get-PortOwner','Test-PortConflict','Get-NormalizedRoot','Test-SamePath','Get-AgentPipeInfo','Get-AgentState','Test-ChildAlive','Get-Status','Start-StatusCheck','Apply-StatusCheck','Update-ReaderBrowserMenu') {
      if (-not $defs.ContainsKey($n)) { throw "missing function $n" }
      Invoke-Expression $defs[$n]
    }
    function Write-Log($name,$msg) { }
    function Get-Status { Start-Sleep -Milliseconds 1200; return 'running' }
    function Get-AgentState { return 'mine' }
    function Test-ChildAlive([string]$name) { return $true }
    $PackageRoot = 'x'; $Node = 'node'; $AgentScript = 'a'; $ReceiverScript = 'r'; $IsPortable = $false
    $script:trayJobs = @{}
    $script:agentPipeName = 'CoReadAgent'; $script:myRootKey = ''; $script:agentOtherRoot = ''
    $script:agentProbe = @{ at = [datetime]::MinValue; state = '' }
    $script:children = @{ agent = $null; receiver = $null }
    $script:quitting = $true; $script:firstTick = $false; $script:lastRestart = @{}
    $notify = New-Object psobject -Property @{ Text = '' }
    $itemStatus = New-Object psobject -Property @{ Text = '' }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Start-StatusCheck
    if ($sw.ElapsedMilliseconds -gt 500) { throw "status check blocked UI $($sw.ElapsedMilliseconds) ms" }
    $deadline = (Get-Date).AddSeconds(6)
    while ($script:trayJobs.Count -and (Get-Date) -lt $deadline) { Receive-TrayJobs; Start-Sleep -Milliseconds 10 }
    if ($script:trayJobs.Count) { throw 'status job did not finish' }
    if ($itemStatus.Text -notlike '*运行中*') { throw "status not applied: $($itemStatus.Text)" }
    Write-Output 'PASS status background'
  `
  const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /PASS status background/)
})

test('菜单展开时不重建下拉项，收起后再刷新', { skip: process.platform !== 'win32' }, () => {
  const trayPath = path.join(__dirname, '../../installer/launcher/tray.ps1').replace(/'/g, "''")
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile('${trayPath}', [ref]$tokens, [ref]$errors)
    $def = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Update-ReaderBrowserMenu' }, $true) | Select-Object -First 1
    if (-not $def) { throw 'Update-ReaderBrowserMenu missing' }
    Invoke-Expression $def.Extent.Text
    function Get-ReaderBrowsers { return ,@() }
    function Get-ReaderBrowserPref { return '' }
    function Set-ReaderBrowserPref([string]$Key) { return $true }
    function Open-ReaderIn($pick, [string]$Why = '') { }
    function Request-ReaderBrowserScan { $script:rescan++ }
    $script:readerBrowsers = @(); $script:readerScanReady = $true
    $script:readerMenu = New-Object System.Windows.Forms.ToolStripMenuItem
    $script:readerMenu.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripMenuItem)) | Out-Null
    $script:readerMenuOpen = $true; $script:readerMenuDirty = $false
    Update-ReaderBrowserMenu
    if (-not $script:readerMenuDirty) { throw 'dirty not set' }
    if ($script:readerMenu.DropDownItems.Count -ne 1) { throw 'menu mutated while open' }
    $script:readerMenuOpen = $false
    Update-ReaderBrowserMenu
    if ($script:readerMenu.DropDownItems.Count -lt 2) { throw 'menu not rebuilt after close' }
    Write-Output 'PASS menu guard'
  `
  const result = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 12000, windowsHide: true })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /PASS menu guard/)
})

test('真实视频查询发送本机请求并读取结果', { skip: process.platform !== 'win32' }, async () => {
  const source = fs.readFileSync(path.join(__dirname, '../../installer/launcher/tray.ps1'), 'utf8')
  const worker = source.slice(source.indexOf("      Start-TrayJob 'video-completions' {") + "      Start-TrayJob 'video-completions' {".length, source.indexOf('      }.ToString() @() {'))
  let received = false
  const server = http.createServer((req, res) => {
    received = req.method === 'POST' && req.headers['x-coread-client'] === 'tray' && req.url === '/tray/video-completions'
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ videos: [{ title: 'test', elapsedSeconds: 3 }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const script = `$ErrorActionPreference='Stop'; $r = & { ${worker.replace('127.0.0.1:7239', `127.0.0.1:${server.address().port}`)} }; if (($r | ConvertFrom-Json).videos[0].title -ne 'test') { throw 'bad response' }; 'PASS video query'`
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true })
    let output = ''
    child.stdout.on('data', b => { output += b })
    child.stderr.on('data', b => { output += b })
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
    assert.equal(code, 0, output)
    assert.equal(received, true)
    assert.match(output, /PASS video query/)
  } finally { await new Promise(resolve => server.close(resolve)) }
})
