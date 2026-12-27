# CoRead 托盘程序
#
# 为什么用 PowerShell 而不是编译一个 exe：
#   Windows 自带 PowerShell 和 WinForms，能直接做托盘图标 + 右键菜单，
#   不需要额外运行时、不需要编译、不需要签名。体积为零。
# 这个文件是"临时托盘"，接口刻意留成可替换的：
#   将来换成正式的托盘 exe，只要保证同样的行为（拉起两个进程、能停、能看日志）即可。

param(
  [string]$AppDir = (Split-Path -Parent $PSCommandPath),
  [string]$NodeExe = ''
  # 这里原来还有一个 [switch]$AutoStart —— 2026-10 删掉：它声明了但**全项目没有
  # 一处使用**（也没有任何代码写注册表自启项），而说明书却三处承诺"会写开机自启项"，
  # 其中一处还拿它当作"杀软为什么报警"的解释。留着死参数比删掉更危险：它会让下一个
  # 读代码的人以为自启已经实现，于是继续把文档留在错的状态。
  # 要真做自启功能时再加回来，并且必须同时补一个"关掉自启"的入口。
)

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# WinForms 视觉样式（按钮/文本框走系统主题，而不是老的灰底 3D 样子）。
# 必须在**创建任何控件之前**调用，所以放在这儿 —— 后面才会建 NotifyIcon。
# 托盘右键菜单是 .NET 自绘的（ContextMenuStrip 有自己的渲染器），不受这句影响；
# 开着自建窗体时（比如「用哪个浏览器打开」选择窗），按钮、单选框会走系统主题。
[System.Windows.Forms.Application]::EnableVisualStyles()

# ── 目录约定（两种布局都支持，自动判断）─────────────────────────────
# 便携包布局（读者用的）：
#   <包根>\            用户看到的：data\、logs\、extension\、README-FIRST.txt
#   <包根>\internal\   程序自己用的：node.exe、tray.ps1、agent\、receiver\
#   <包根>\data\       用户数据（config/profile/sessions/reading/runtime/toolbox/backups）
#   <包根>\builtin\    空目录（2026-10 起不再随包分发图谱文件；不是用户数据）
#
# 开发布局（仓库根）：
#   <仓库根>\          同样的 data\、logs\、extension\
#   <仓库根>\agent\     程序直接在根下（没有 internal\ 这一层）
#   <仓库根>\receiver\
#   <仓库根>\Start-CoRead.vbs              双击入口（与包里同名）
#   <仓库根>\installer\launcher\tray.ps1   ← 本文件在这儿
#
# **同一份脚本、同一个入口，两种布局共用**（2026-10 定调）。为什么值得这么做：
# 开发期跑的启动/停止路径因此与发行版**完全一致** —— 优雅停机（写哨兵→等 agent
# 自退→关库）、端口冲突检测、崩溃自愈，这些以前在开发时永远走不到，于是
# "托盘退出的哨兵写错地方、导致从来没有优雅过"这种 bug 能藏两个月（见 Stop-All）。
#
# 判定规则只有一条：**程序目录里有没有 node.exe**。
#   有（便携包自带 node.exe）→ 便携包布局，程序在 internal\，根 = 上一级
#   没有（开发机用 PATH 里的 node）→ 开发布局，程序就在根下，node 走 PATH
# 数据路径不在这里拼：agent\lib\paths.js 用同一个信号（父目录叫不叫 internal）判断，
# 两边必须一致 —— 改这里就要改那里。
$PackageRoot = $AppDir
$InternalDir = Split-Path -Parent $PSCommandPath      # internal（便携包）或 installer\launcher（开发）
$IsPortable = Test-Path (Join-Path $InternalDir 'node.exe')
if (-not $IsPortable) {
  if (-not (Test-Path (Join-Path $PackageRoot 'agent\index.js'))) {
    [System.Windows.Forms.MessageBox]::Show(
      ("既没有 internal\node.exe，也没有 agent\index.js。" + [Environment]::NewLine +
       "程序目录不像一个完整的 CoRead：" + [Environment]::NewLine + $PackageRoot),
      'CoRead 启动失败', 'OK', 'Error') | Out-Null
    exit 1
  }
  $InternalDir = $PackageRoot                          # 开发布局：程序直接就在根下
}
$LayoutKind = if ($IsPortable) { 'package' } else { 'dev' }   # 只用于日志/提示文案
# 子进程脚本路径：便携包在 internal\ 下，开发目录直接在根下
$AgentScript = if ($IsPortable) { 'internal\agent\index.js' } else { 'agent\index.js' }
$ReceiverScript = if ($IsPortable) { 'internal\receiver\index.js' } else { 'receiver\index.js' }

# Node 可执行文件：便携包用自带的，开发机用 PATH 里的 node（-NodeExe 可显式覆盖）
if ($NodeExe) { $Node = $NodeExe }
elseif ($IsPortable) { $Node = Join-Path $InternalDir 'node.exe' }
else { $Node = 'node' }

$LogDir = Join-Path $PackageRoot 'logs'
if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }

# ── 日志写入 ────────────────────────────────────────────────────────
# 用 -Encoding Default（中文 Windows 上就是 ANSI/GBK）。
# 为什么不用 UTF8：PowerShell 5.1 的 -Encoding UTF8 会写出带 BOM 的文件，
# 而子进程（node）被 Start-Process 重定向时是按系统 ANSI 写的。两种编码混在
# 一个日志目录里，用户用记事本打开会看到乱码。统一 ANSI 后与子进程一致。
function Write-Log($name, $msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path (Join-Path $LogDir "$name.log") -Value $line -Encoding Default
}

# ── 在线模式（2026-12）：插电时保持系统不自动睡眠 ─────────────────────
# 用户打开后，托盘通过 Windows 的“电源请求”接口申请 SYSTEM 保持唤醒（PowerRequestSystemRequired）。
# 它不是改注册表/电源计划，也不是模拟鼠标：只要请求句柄还在，Windows 就不会因为空闲
# 自动睡眠；屏幕仍按原设置关闭。用电池、手动关闭在线模式或托盘退出时立刻释放请求，
# 系统恢复原来的睡眠策略。手动点“睡眠/关机”和合盖动作不归这个请求管（合盖是否睡眠看 Windows 设置）。
$script:onlinePrefFile = Join-Path $PackageRoot 'data\config\online-mode.txt'
$script:onlineWanted = $false
$script:onlineRequest = [IntPtr]::Zero
$script:onlineFailedAt = [DateTime]::MinValue
$script:onlineNativeOk = $false
$script:onlineLidFile = Join-Path $PackageRoot 'data\config\online-mode-lid.json'
$script:onlineLidKeep = $false
$script:onlineLidOriginal = $null
$script:onlineLidChanged = $false
$script:onlineLidAlreadyOk = $false
$script:onlineLidFailedAt = [DateTime]::MinValue
try {
  if (Test-Path -LiteralPath $script:onlinePrefFile) {
    $rawPref = ([IO.File]::ReadAllText($script:onlinePrefFile, [Text.Encoding]::UTF8)).Trim().ToLowerInvariant()
    $script:onlineWanted = ($rawPref -eq 'on' -or $rawPref -eq '1' -or $rawPref -eq 'true')
  }
} catch {}
try {
  if (Test-Path -LiteralPath $script:onlineLidFile) {
    $lidCfg = [IO.File]::ReadAllText($script:onlineLidFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($lidCfg) {
      $script:onlineLidKeep = [bool]$lidCfg.keep
      if ($null -ne $lidCfg.originalAc) { $script:onlineLidOriginal = [int]$lidCfg.originalAc }
      $script:onlineLidChanged = [bool]$lidCfg.changedByUs
    }
  }
} catch {}
try {
  if (-not ('CoReadOnlineMode.Native' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace CoReadOnlineMode {
  public static class Native {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct REASON_CONTEXT {
      public uint Version;
      public uint Flags;
      public IntPtr LocalizedReasonModule;
      public uint LocalizedReasonId;
      public uint ReasonStringCount;
      public IntPtr ReasonStrings;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr PowerCreateRequest(ref REASON_CONTEXT Context);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool PowerSetRequest(IntPtr PowerRequestHandle, int RequestType);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool PowerClearRequest(IntPtr PowerRequestHandle, int RequestType);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);
    public static IntPtr Create(string reason) {
      REASON_CONTEXT c = new REASON_CONTEXT();
      c.Version = 0;
      c.Flags = 1;
      IntPtr p = Marshal.StringToHGlobalUni(reason);
      try {
        c.LocalizedReasonModule = p;
        return PowerCreateRequest(ref c);
      } finally { Marshal.FreeHGlobal(p); }
    }
    public static bool Set(IntPtr h) { return h != IntPtr.Zero && PowerSetRequest(h, 1); }
    public static bool Clear(IntPtr h) { return h != IntPtr.Zero && PowerClearRequest(h, 1); }
    public static void Close(IntPtr h) { if (h != IntPtr.Zero) { CloseHandle(h); } }
  }
}
'@
  }
  $script:onlineNativeOk = $true
} catch {
  Write-Log 'tray' ('在线模式组件初始化失败：' + $_.Exception.Message)
}

function Test-OnAcPower {
  try {
    return ([System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -ne [System.Windows.Forms.PowerLineStatus]::Offline)
  } catch { return $true }
}

function Save-OnlineModePref {
  try {
    $dir = Split-Path -Parent $script:onlinePrefFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $text = if ($script:onlineWanted) { 'on' } else { 'off' }
    [IO.File]::WriteAllText($script:onlinePrefFile, $text, (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    Write-Log 'tray' ('在线模式设置保存失败：' + $_.Exception.Message)
  }
}

function Release-OnlinePowerRequest {
  if ($script:onlineRequest -ne [IntPtr]::Zero) {
    try { [void][CoReadOnlineMode.Native]::Clear($script:onlineRequest) } catch {}
    try { [CoReadOnlineMode.Native]::Close($script:onlineRequest) } catch {}
    $script:onlineRequest = [IntPtr]::Zero
    Write-Log 'tray' '在线模式：已释放保持唤醒请求'
  }
}

function Update-OnlinePowerRequest {
  $shouldKeep = ([bool]$script:onlineWanted) -and (Test-OnAcPower) -and (-not $script:quitting)
  if (-not $shouldKeep) {
    Release-OnlinePowerRequest
    return
  }
  if ((-not $script:onlineNativeOk) -or ($script:onlineRequest -ne [IntPtr]::Zero)) { return }
  $h = [IntPtr]::Zero
  try { $h = [CoReadOnlineMode.Native]::Create('CoRead 在线模式：保持自动检查与 QQ 连接运行') } catch { $h = [IntPtr]::Zero }
  $ok = $false
  if ($h -ne [IntPtr]::Zero) {
    try { $ok = [CoReadOnlineMode.Native]::Set($h) } catch { $ok = $false }
    if (-not $ok) { try { [CoReadOnlineMode.Native]::Close($h) } catch {} }
  }
  if ($ok) {
    $script:onlineRequest = $h
    $script:onlineFailedAt = [DateTime]::MinValue
    Write-Log 'tray' '在线模式：已开启（插电，保持系统不自动睡眠；屏幕仍按原设置关闭）'
  } else {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    $now = Get-Date
    if (($script:onlineFailedAt -eq [DateTime]::MinValue) -or (($now - $script:onlineFailedAt).TotalSeconds -ge 60)) {
      Write-Log 'tray' ("在线模式：保持唤醒请求失败（Win32 错误 $err）")
      $script:onlineFailedAt = $now
    }
  }
}

function Update-OnlineMenu {
  if (-not $script:itemOnline) { return }
  $script:itemOnline.Checked = [bool]$script:onlineWanted
  if (-not $script:onlineWanted) {
    $script:itemOnline.Text = '在线模式：关闭（点此开启）'
  } elseif (-not (Test-OnAcPower)) {
    $script:itemOnline.Text = '在线模式：已开启 · 电池供电，已暂停'
  } elseif (-not $script:onlineNativeOk) {
    $script:itemOnline.Text = '在线模式：已开启 · 无法保持唤醒（看日志）'
  } elseif ($script:onlineRequest -ne [IntPtr]::Zero) {
    $script:itemOnline.Text = '在线模式：已开启 · 插电保持唤醒'
  } else {
    $script:itemOnline.Text = '在线模式：已开启 · 等待系统响应'
  }
  $script:itemOnline.ToolTipText = '开启后：插电时保持电脑不自动睡眠，屏幕仍按原设置关闭；用电池自动暂停。' + [Environment]::NewLine + '自动检查还需要 Chrome 保持运行；手动睡眠、合盖仍遵循 Windows 设置。'
  if ($script:itemLid) {
    $script:itemLid.Visible = [bool]$script:onlineWanted
    $script:itemLid.Checked = [bool]$script:onlineLidKeep
    if (-not $script:onlineLidKeep) {
      $script:itemLid.Text = '插电合盖继续运行：关'
    } elseif ($script:onlineLidChanged -or $script:onlineLidAlreadyOk) {
      $script:itemLid.Text = '插电合盖继续运行：开'
    } else {
      $script:itemLid.Text = '插电合盖继续运行：开（等待生效）'
    }
    $script:itemLid.ToolTipText = '只把当前电源方案的“接通电源 → 合上盖子”改为不采取任何操作；用电池仍按原设置睡眠。' + [Environment]::NewLine + '关闭本项或退出 CoRead 时会恢复原来的插电合盖设置。' + [Environment]::NewLine + '注意：只适合放在通风良好的桌面，不要合盖放进包里。'
  }
}

# ── 在线模式：插电合盖继续运行（需要用户单独开启）──────────────────
# 只改当前电源方案的“接通电源时合上盖子”动作（5ca83367… = 合上盖子操作），
# 电池值不动。改前记下原值；关闭本项/退出 CoRead 时，仅当当前值仍是我们写入的
# “不采取任何操作(0)”才恢复原值，绝不覆盖用户后来自己改的设置。
function Save-OnlineLidState {
  try {
    $dir = Split-Path -Parent $script:onlineLidFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $obj = [ordered]@{ keep = [bool]$script:onlineLidKeep; originalAc = $script:onlineLidOriginal; changedByUs = [bool]$script:onlineLidChanged }
    [IO.File]::WriteAllText($script:onlineLidFile, ($obj | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    Write-Log 'tray' ('合盖继续设置保存失败：' + $_.Exception.Message)
  }
}

function Get-LidAcIndex {
  try {
    $out = & powercfg.exe /qh SCHEME_CURRENT 4f971e89-eebd-4455-a8de-9e59040e7347 5ca83367-6e45-459f-a27b-476b1d01c936 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    $text = ($out -join "`n")
    if ($text -match '当前交流电源设置索引\s*[:：]\s*0x([0-9a-fA-F]+)') { return [Convert]::ToInt32($Matches[1], 16) }
    if ($text -match '(?im)Current AC Power Setting Index\s*:\s*0x([0-9a-fA-F]+)') { return [Convert]::ToInt32($Matches[1], 16) }
  } catch {}
  return $null
}

function Set-LidAcIndex([int]$Index) {
  try {
    & powercfg.exe /setacvalueindex SCHEME_CURRENT 4f971e89-eebd-4455-a8de-9e59040e7347 5ca83367-6e45-459f-a27b-476b1d01c936 $Index | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
    & powercfg.exe /setactive SCHEME_CURRENT | Out-Null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

function Restore-OnlineLidIfNeeded {
  if (-not $script:onlineLidChanged) { return }
  $current = Get-LidAcIndex
  if ($null -eq $current) { return }
  if ($current -ne 0) {
    Write-Log 'tray' ("在线模式：当前插电合盖动作已是 $current（不是我们设置的 0），不再改回旧值")
  } elseif ($null -ne $script:onlineLidOriginal) {
    $orig = [int]$script:onlineLidOriginal
    if ($orig -ne 0) {
      if (-not (Set-LidAcIndex $orig)) { Write-Log 'tray' '在线模式：恢复插电合盖动作失败（看系统电源设置）'; return }
      Write-Log 'tray' ("在线模式：已恢复插电合盖动作（索引 $orig）")
    }
  }
  $script:onlineLidChanged = $false
  $script:onlineLidAlreadyOk = $false
  $script:onlineLidOriginal = $null
  Save-OnlineLidState
}

function Update-OnlineLidKeep {
  $should = ([bool]$script:onlineWanted) -and ([bool]$script:onlineLidKeep) -and (-not $script:quitting)
  if (-not $should) {
    Restore-OnlineLidIfNeeded
    return
  }
  if ($script:onlineLidChanged) { return }
  $current = Get-LidAcIndex
  if ($null -eq $current) {
    $now = Get-Date
    if (($script:onlineLidFailedAt -eq [DateTime]::MinValue) -or (($now - $script:onlineLidFailedAt).TotalSeconds -ge 60)) {
      Write-Log 'tray' '在线模式：读取当前合盖动作失败，无法设置插电合盖继续运行'
      $script:onlineLidFailedAt = $now
    }
    return
  }
  if ($current -eq 0) {
    $script:onlineLidAlreadyOk = $true
    return
  }
  $script:onlineLidAlreadyOk = $false
  $script:onlineLidOriginal = $current
  if (Set-LidAcIndex 0) {
    $script:onlineLidChanged = $true
    $script:onlineLidFailedAt = [DateTime]::MinValue
    Save-OnlineLidState
    Write-Log 'tray' ("在线模式：插电合盖动作由 $current 改为不采取任何操作（电池保持原样）")
  } else {
    $now = Get-Date
    if (($script:onlineLidFailedAt -eq [DateTime]::MinValue) -or (($now - $script:onlineLidFailedAt).TotalSeconds -ge 60)) {
      Write-Log 'tray' '在线模式：设置插电合盖继续运行失败（系统电源设置未改动）'
      $script:onlineLidFailedAt = $now
    }
  }
}

# ── coread:// 链接协议（2026-12）────────────────────────────────────
# 连接页上的「启动 CoRead」「打开程序文件夹」两个入口走 coread://：浏览器自己不碰本机文件，
# 只把这个链接交给 Windows；真正干活的是同目录的 coread-protocol.vbs（开发在 installer\launcher\，随包在 internal\）。
# 登记写在 HKCU（当前用户），不需要管理员；每次托盘启动都比对一遍，用户把文件夹挪了位置后
# 从新位置启动一次，登记就跟着改过来。开发目录也登记：协议脚本会往上找到仓库根的 Start-CoRead.vbs。
function Register-CoreadProtocol {
  $handler = Join-Path $PSScriptRoot 'coread-protocol.vbs'
  if (-not (Test-Path -LiteralPath $handler)) {
    Write-Log 'tray' ('缺少协议脚本，跳过 coread:// 协议登记：' + $handler)
    return
  }
  try {
    $base = 'HKCU:\Software\Classes\coread'
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $command = '"' + $wscript + '" //B //nologo "' + $handler + '" "%1"'
    $icon = Join-Path $PackageRoot 'assets\icons\coread.ico'
    $existing = ''
    try { $existing = [string](Get-ItemProperty -Path "$base\shell\open\command" -Name '(default)' -EA SilentlyContinue).'(default)' } catch {}
    if ($existing -eq $command) { return }      # 已登记且指向同一处：不重复写，不刷日志
    New-Item -Path $base -Force | Out-Null
    Set-ItemProperty -Path $base -Name '(default)' -Value 'URL:CoRead Protocol'
    Set-ItemProperty -Path $base -Name 'URL Protocol' -Value ''
    New-Item -Path "$base\DefaultIcon" -Force | Out-Null
    if (Test-Path -LiteralPath $icon) { Set-ItemProperty -Path "$base\DefaultIcon" -Name '(default)' -Value ('"' + $icon + '"') }
    New-Item -Path "$base\shell\open\command" -Force | Out-Null
    Set-ItemProperty -Path "$base\shell\open\command" -Name '(default)' -Value $command
    Write-Log 'tray' ("已登记 coread:// 链接协议 → " + $handler)
  } catch {
    Write-Log 'tray' ("coread:// 链接协议登记失败：" + $_.Exception.Message)
  }
}

# 后台任务只做查询，不碰窗口；100ms 定时器只取已完成的结果，不等待。
# PowerShell 工作空间（独立执行脚本的后台环境）不能共享界面变量，参数显式传入。
$script:trayJobs = @{}
function Start-TrayJob([string]$Name, [string]$Code, [object[]]$Arguments, [scriptblock]$Done) {
  if ($script:trayJobs.ContainsKey($Name)) { return }
  $ps = [PowerShell]::Create()
  try {
    $null = $ps.AddScript($Code)
    foreach ($arg in $Arguments) { $null = $ps.AddArgument($arg) }
    $script:trayJobs[$Name] = @{ ps = $ps; pending = $ps.BeginInvoke(); done = $Done; started = Get-Date }
  } catch { $ps.Dispose(); Write-Log 'tray' ("后台查询启动失败：$Name；" + $_.Exception.Message) }
}
function Receive-TrayJobs {
  foreach ($name in @($script:trayJobs.Keys)) {
    $job = $script:trayJobs[$name]
    if (-not $job.pending.IsCompleted) { continue }
    $script:trayJobs.Remove($name)
    try {
      $result = @($job.ps.EndInvoke($job.pending))
      if ($job.ps.HadErrors) { throw ($job.ps.Streams.Error | Out-String) }
      & $job.done $result
    } catch { Write-Log 'tray' ("后台查询失败：$name；" + $_.Exception.Message) }
    finally {
      $elapsed = [int]((Get-Date) - $job.started).TotalMilliseconds
      if ($elapsed -ge 1000) { Write-Log 'tray' "后台查询耗时：$name；$elapsed ms（未阻塞界面）" }
      $job.ps.Dispose()
    }
  }
}

# ── 单实例保护 ──────────────────────────────────────────────────────
# 没有这道检查时，用户连点两次「启动」会起两个托盘，而两个托盘各自管一套
# 子进程：一个抢到 7239 端口，另一个的接收端起不来就会触发自愈反复重启，
# 日志刷屏、行为难以解释。
#
# 2026-10-07 换成**具名互斥体**（named mutex）。旧做法是"扫进程命令行 + 读
# .running.pid，两条取并集"，三条都不成立：
#   1. **不是原子的**：两个进程几乎同时启动时，双方都在对方登记之前查完 → 双双放行。
#      单实例必须由内核的原子操作裁决，不能"先看看有没有人，再起"。
#   2. **PID 文件不是锁**：进程被强杀后文件残留，等 Windows 把那个编号复用给别的
#      进程，下次启动就会看到"这个 PID 活着"而**拒绝启动**。误拒比误放更糟：
#      误放有端口冲突检测兜底；误拒只会让用户以为程序坏了（而且弹窗把原因指向端口）。
#   3. **判据写死了 powershell.exe**：哪天改用 pwsh 启动，检测会静默失效 —— 不报错，
#      只是再也挡不住第二个实例。
# 互斥体由内核保证原子：同时创建只有一个进程拿到 createdNew=$true。进程无论怎么退出
# （正常、强杀、崩溃），内核都会在最后一个句柄关闭时销毁它 —— 不留文件、没有残留、
# 没有编号复用问题。命名空间用 Local\ 而不是 Global\：Global\ 需要
# SeCreateGlobalPrivilege，普通用户没有（会直接抛权限错），而"同一会话里连点两次"
# 正是要挡的场景。
# 旧托盘点「退出 CoRead」后会创建并一直持有 Local\CoReadTrayExiting；进程退出时内核自动回收。
# 这里只看一眼有没有，拿到句柄立刻关掉 —— 我们自己绝不能长期持有，否则就成了给标记续命的人。
function Test-TrayExiting {
  $m = $null
  try {
    $m = [System.Threading.Mutex]::OpenExisting('Local\CoReadTrayExiting')
    return $true
  } catch { return $false }
  finally { if ($m) { try { $m.Dispose() } catch {} } }
}

$mutexCreatedNew = $false
try {
  # 句柄一直持有到进程结束（故意不 ReleaseMutex：对象存在本身就是“已有实例在跑”）
  $script:trayMutex = [System.Threading.Mutex]::new($false, 'Local\CoReadTray', [ref]$mutexCreatedNew)
} catch {
  # 宁可漏挡，也不要因为这道检查本身出错而起不来
  Write-Log 'tray' ("单实例互斥体创建失败，跳过这道检查继续启动：" + $_.Exception.Message)
  $mutexCreatedNew = $true
}
# 没抢到“新建”时要走的两种情况：
#   $alreadyRunning = $true → 真的已有一份在正常运行（请它用托盘气泡回答，本进程立刻退出）
#   $alreadyRunning = $false → 旧托盘正在退出：等它退完，由本进程接管启动
$alreadyRunning = $false
if (-not $mutexCreatedNew) {
  # ⚠️ 没抢到“新建”不等于可以把它丢在一边：这次 new Mutex 仍给了我们一张指向已有
  #    互斥体的句柄。不关掉的话，原托盘退出后内核也不会销毁这块互斥体（最后一个句柄
  #    关闭才销毁），于是这个进程活多久，“已在运行”就被续命多久。
  #    2026-12 实测：第二个进程弹着窗、原托盘已退出时，第三个仍拿到 createdNew=False。
  if ($script:trayMutex) { try { $script:trayMutex.Dispose() } catch {} }
  $script:trayMutex = $null

  if (Test-TrayExiting) {
    # 旧托盘正在优雅退出（等 agent 保存记忆，最长约 90 秒），马上就不是“正在运行”了。
    # 这时弹“已经在运行”，等它退完就成了一句假话，还留下一个没人管的窗口。
    # 做法：不打扰用户，等待旧托盘释放互斥体，再由本次启动直接接管。
    Write-Log 'tray' '上一份托盘正在退出，本次启动等它结束后接管'
    $deadline = (Get-Date).AddSeconds(125)
    $takeover = $false
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 250
      try {
        $script:trayMutex = [System.Threading.Mutex]::new($false, 'Local\CoReadTray', [ref]$mutexCreatedNew)
      } catch { $script:trayMutex = $null }
      if ($mutexCreatedNew) { $takeover = $true; break }
      if ($script:trayMutex) { try { $script:trayMutex.Dispose() } catch {} }
      $script:trayMutex = $null
      if (-not (Test-TrayExiting)) {
        # “退出中”标记消失：旧托盘刚退完，或互斥体被另一个同时等待的启动抢走了。
        # 再宽容地试 2 秒：抢到了就接管；始终抢不到就是别人已经在跑了 → 走气泡提示。
        $grace = (Get-Date).AddSeconds(2)
        while ((Get-Date) -lt $grace) {
          Start-Sleep -Milliseconds 100
          try {
            $script:trayMutex = [System.Threading.Mutex]::new($false, 'Local\CoReadTray', [ref]$mutexCreatedNew)
          } catch { $script:trayMutex = $null }
          if ($mutexCreatedNew) { $takeover = $true; break }
          if ($script:trayMutex) { try { $script:trayMutex.Dispose() } catch {} }
          $script:trayMutex = $null
        }
        break
      }
    }
    if ($takeover) {
      Write-Log 'tray' '上一份托盘已退出，本次启动接管'
    } elseif ((Get-Date) -ge $deadline) {
      Write-Log 'tray' '等待上一份托盘退出超时（125 秒），本次启动放弃'
      [System.Windows.Forms.MessageBox]::Show(
        ("上一份 CoRead 还没退干净（可能仍在保存记忆）。" + [Environment]::NewLine + [Environment]::NewLine +
         "请等它完全结束后，再双击 Start-CoRead.vbs。"),
        'CoRead', 'OK', 'Information') | Out-Null
      exit 0
    } else {
      $alreadyRunning = $true
    }
  } else {
    $alreadyRunning = $true
  }
}
if ($alreadyRunning) {
  # 真有一份在正常跑着。别自己弹窗：请那一份用托盘气泡作答（气泡自己会消失，
  # 不产生第二个窗口），本进程发完信号就退出。
  $notified = $false
  $tryUntil = (Get-Date).AddMilliseconds(800)
  while ($true) {
    $ev = $null
    try {
      $ev = [System.Threading.EventWaitHandle]::OpenExisting('Local\CoReadTrayNotify')
      [void]$ev.Set()
      $notified = $true
      break
    } catch {
      if ((Get-Date) -ge $tryUntil) { break }
      Start-Sleep -Milliseconds 100
    } finally {
      if ($ev) { try { $ev.Dispose() } catch {} }
    }
  }
  if ($notified) {
    Write-Log 'tray' '已有实例在运行，已请它用托盘气泡提示；本次启动退出'
  } else {
    # 兜底：占着互斥体的是没有气泡通道的旧版本托盘。只在这时用一次弹窗；
    # 句柄上面已经关掉了，这个窗口不会再把后面的启动判成“仍在运行”。
    Write-Log 'tray' '已有实例在运行（旧版托盘，无气泡通道），本次启动退出'
    [System.Windows.Forms.MessageBox]::Show(
      ("CoRead 已经在运行了。" + [Environment]::NewLine + [Environment]::NewLine +
       "请看屏幕右下角托盘里的图标。" + [Environment]::NewLine +
       "右键那个图标可以退出 CoRead，退出后再重新启动即可。"),
      'CoRead', 'OK', 'Information') | Out-Null
  }
  exit 0
}

# 单实例检查通过后再登记 coread://：没抢到锁就退出的第二份副本，不能把链接抢到自己这边。
Register-CoreadProtocol

# ── “已在运行”的气泡通道（2026-12）────────────────────────────────────
# 新启动的进程发现已有实例时，不自己弹窗，而是 Set 这个事件后立即退出；
# 正在运行的托盘在 100ms 定时器里 WaitOne(0) 取到，用托盘气泡提示用户。
# AutoReset：一次 Set 只对应一次提示。尽量在其它初始化之前建好，别让新进程等。
$script:notifyEvent = $null
try {
  $script:notifyEvent = [System.Threading.EventWaitHandle]::new($false, [System.Threading.EventResetMode]::AutoReset, 'Local\CoReadTrayNotify')
} catch {
  Write-Log 'tray' ("提示事件 Local\CoReadTrayNotify 创建失败（不影响启动）：" + $_.Exception.Message)
}

# ── 拉起一个子进程 ──────────────────────────────────────────────────
# 用 Start-Process 直接起 node.exe，并把输出重定向到日志文件。
# 脚本路径相对**包根**给（internal\agent\index.js）：agent/lib/paths.js 按脚本自身位置
# 判断"装没装在 internal 下"，进而定位 <包根>\data\ —— 所以这个相对关系不能改。
# ── 自己起的孩子，自己记住 ──────────────────────────────────────────
# 2026-10-07：以前 Start-Child 的返回值被六处 `| Out-Null` 丢掉，于是看门狗只能靠
# `Get-CimInstance` 扫全机进程 + **猜命令行文本**来"认亲"。那条路依赖权限、会被安全
# 软件拦（实测：受限环境里 CIM 连自己的进程都查不到）。一旦它瞎了，看门狗就以为 agent
# 掉了，于是**又拉一个** —— 两个 agent 同时回同一条消息，用户看到的就是"被回复两次"。
# 现在把句柄留着：问 $p.HasExited 就够，可靠、不需要任何权限、不受安全软件影响。
$script:children = @{ agent = $null; receiver = $null }

// 旧日志保留（2026-12-27）：Start-Process 重定向到同一文件会先清空它，上一次崩溃的
// 报错就被下一次重启覆盖了。每次拉起子进程前把上一份非空 stdout/stderr 移进
// logs\history，文件名带归档时间；只自动清理 48 小时以前的归档，不动当前日志。
function Remove-ExpiredChildLogs {
  try {
    $historyDir = Join-Path $LogDir 'history'
    if (-not (Test-Path -LiteralPath $historyDir)) { return }
    $cutoff = (Get-Date).AddHours(-48)
    Get-ChildItem -LiteralPath $historyDir -File -EA SilentlyContinue |
      Where-Object { $_.Name -match '\.(out|err)\.\d{8}-\d{9}(-\d+)?\.log$' -and $_.LastWriteTime -lt $cutoff } |
      ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -EA SilentlyContinue }
  } catch {}
}

function Preserve-ChildLogs($name, $outLog, $errLog) {
  $historyDir = Join-Path $LogDir 'history'
  try { Remove-ExpiredChildLogs } catch {}
  foreach ($item in @(@{ Path = $outLog; Tag = 'out' }, @{ Path = $errLog; Tag = 'err' })) {
    try {
      if (-not (Test-Path -LiteralPath $item.Path)) { continue }
      $info = Get-Item -LiteralPath $item.Path -EA SilentlyContinue
      if (-not $info -or $info.Length -le 0) { continue }
      if (-not (Test-Path -LiteralPath $historyDir)) { New-Item -ItemType Directory -Path $historyDir -Force | Out-Null }
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmssfff'
      $dest = Join-Path $historyDir ("{0}.{1}.{2}.log" -f $name, $item.Tag, $stamp)
      $n = 1
      while (Test-Path -LiteralPath $dest) {
        $dest = Join-Path $historyDir ("{0}.{1}.{2}-{3}.log" -f $name, $item.Tag, $stamp, $n)
        $n++
      }
      Move-Item -LiteralPath $item.Path -Destination $dest -Force -EA Stop
      Write-Log $name "已保留上一份 $($item.Tag) 日志：$([IO.Path]::GetFileName($dest))"
    } catch {
      try { Write-Log $name "保留上一份 $($item.Tag) 日志失败：$($_.Exception.Message)" } catch {}
    }
  }
}
function Start-Child($name, $scriptRelPath) {
  $script = Join-Path $PackageRoot $scriptRelPath
  if (-not (Test-Path $script)) { Write-Log 'tray' "找不到 $scriptRelPath，跳过"; return $null }
  $outLog = Join-Path $LogDir "$name.out.log"
  $errLog = Join-Path $LogDir "$name.err.log"
  Preserve-ChildLogs $name $outLog $errLog
  Write-Log $name "启动: $scriptRelPath"
  try {
    # ⚠️ 参数必须**自带引号**（2026-11 实测）。为什么：Windows 给程序传参数不是给一张清单，
    # 而是给**一整行文字**，程序只能自己按**半角空格**切。而 -ArgumentList 的语义只是
    # "我把数组用空格拼成一行交出去"，它不会替你加引号。于是路径里有半角空格时
    # （D:\CoRead 1.0.1\...、C:\Users\Zhang San\... 这种），下面这行交给 node 的是
    #     "...\node.exe" D:\CoRead 1.0.1\internal\agent\index.js
    # node 按空格切完，把第一个词当成要运行的脚本 → 打开 D:\CoRead → 没有 → 打印
    # "Error: Cannot find module 'D:\CoRead'" 后**立刻退出**（实测退出码 1）。
    # 接收端与 agent 是同一行代码、同一个拼法，所以**两个一起死** → 托盘状态"已停止"，
    # 而托盘自己的日志（tray.log / agent.log：有"启动:"、有 PID）看不出任何异常 ——
    # 2026-11 用户报的"启动后托盘显示未运行"就是这个，真凶只在 logs\*.err.log 里。
    # 加引号后 node 收到的是完整路径（同一台机器实测：err 文件为空、脚本正常运行）。
    # 全项目只有这一处要改：另一处 -ArgumentList 传的是浏览器 URL，URL 里不会有空格。
    $p = Start-Process -FilePath $Node -ArgumentList @("`"$script`"") `
      -WorkingDirectory $PackageRoot -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    Write-Log $name "PID $($p.Id)"
    $script:children[$name] = $p
    return $p
  } catch {
    Write-Log $name "启动失败: $($_.Exception.Message)"
    return $null
  }
}

# 启动托盘时也清一次过期的历史日志（即使今天没有再重启子进程）。
Remove-ExpiredChildLogs

# ── 端口检查：7239 是否已被别人占用 ─────────────────────────────────
# 为什么要查：用户可能之前用开发方式（start.bat）起过一份接收端还没关。
# 那种情况下我们这份接收端会因端口冲突立刻退出，自愈逻辑又不断重启它，
# 看起来像"坏了"。所以显式检测并给出明确提示。
function Get-PortOwner([int]$port) {
  try {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -EA SilentlyContinue | Select-Object -First 1
    if ($conn) { return [int]$conn.OwningProcess }
  } catch {}
  return 0
}

function Test-PortConflict {
  $owner = Get-PortOwner 7239
  if ($owner -eq 0) { return $false }
  $mine = Get-CoreadProcesses | Where-Object { $_.ProcessId -eq $owner }
  return (-not $mine)
}

function Get-CoreadProcesses {
  # 只认"我们自己启动的" node 进程，避免误杀用户其他 node 程序。
  # 便携包：按可执行文件路径精确比对（自带 internal\node.exe）。
  # 开发布局：用的是 PATH 里的 node，没有独占路径可比，改按命令行匹配我们的入口脚本
  #          （agent\index.js / receiver\index.js）——比裸的 '*index.js*' 窄得多，
  #          不会误伤同目录下跑的其他工具脚本。
  if ($IsPortable) {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue |
      Where-Object { $_.ExecutablePath -eq $Node }
  } else {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue |
      Where-Object {
        $_.CommandLine -like "*$AgentScript*" -or $_.CommandLine -like "*$ReceiverScript*"
      }
  }
}

# ── agent 身份探测（2026-11）：直接问那把锁，而不是猜 ────────────────────
# 为什么要有它：agent 用一个**全机唯一**的命名管道（\\.\pipe\CoReadAgent）做单实例锁，
# 而"占线"这件事本身就是权威事实 —— 拨得通就一定有 agent 占着它。托盘以前只能靠
# ① 自己启动时留下的进程手柄 ② 扫全机找"长得像的"进程，两者都有盲区：上一班托盘留下的
# agent、另一份 CoRead 文件夹（或旧版本）的 agent，它都看不见 → 状态瞎报"未运行"，
# 还每 30 秒白拉一个（新 agent 撞锁即退，只刷日志）。
# 现在改成拨一次号，对方（agent/lib/agent-identity.js）回一行 JSON：
#     {"role":"coread-agent","v":1,"pid":1234,"root":"D:\\CoRead"}
# root 用来分辨"我们这一份"还是"另一份安装"。协议两边必须逐字对齐，有测试盯着：
# agent/test/agent-pipe-protocol.test.js
$script:agentPipeName = 'CoReadAgent'      # 不带 \\.\pipe\ 前缀（.NET 的 API 只要短名）
$script:myRootKey = ''                     # 本包根（规范化后），下面立刻填
$script:agentOtherRoot = ''                # 最近一次探测到"另一份"的包根，供菜单点名
$script:agentProbe = @{ at = [datetime]::MinValue; state = '' }   # 2 秒缓存（见 Get-AgentState）

function Get-NormalizedRoot([string]$p) {
  # 与 agent 侧 normalizeRoot() 同一个规则：去掉结尾的分隔符
  if (-not $p) { return '' }
  return $p.TrimEnd('\', '/')
}

function Test-SamePath([string]$a, [string]$b) {
  # Windows 路径大小写不敏感，结尾斜杠也要忽略
  if (-not $a -or -not $b) { return $false }
  return [string]::Equals((Get-NormalizedRoot $a), (Get-NormalizedRoot $b), [StringComparison]::OrdinalIgnoreCase)
}

function Get-AgentPipeInfo {
  # 拨一次号，把对方说的一行 JSON 读回来。
  #   kind='none'   —— 这个名字不存在：这台机器上没有 agent（最干脆的一档）
  #   kind='hello'  —— 拨通并读到一行合法 JSON（info 里是 role/v/pid/root）
  #   kind='silent' —— 名字在，但对方一个字都不说：旧版本的 agent 就是这样（它对连接直接
  #                    destroy()），也可能是别的程序占了这个名字
  #   kind='error'  —— 拨号这件事本身出错，判不了（调用方回退到旧判据）
  $result = @{ kind = 'error'; info = $null }
  try {
    if (-not (Test-Path ('\\.\pipe\' + $script:agentPipeName))) {
      $result.kind = 'none'
      return $result
    }
  } catch { return $result }
  try {
    $c = New-Object System.IO.Pipes.NamedPipeClientStream('.', $script:agentPipeName, [System.IO.Pipes.PipeDirection]::InOut)
    try {
      $c.Connect(500)          # 正常是毫秒级；对方卡住时不把托盘的 UI 线程无限挂住
      # 读也要有超时：对方接下连接却不写也不关时，不能一直等。
      # ⚠️ 不能用 $c.ReadTimeout —— .NET Framework 的管道流设这个属性会抛
      #    InvalidOperationException（实测：SetValueInvocationException），然后被下面的兜底
      #    吞成 'silent'，症状是**永远认不出自己的 agent**。这条 bug 是测试当场抓到的
      #    （agent/test/agent-pipe-protocol.test.js，见那次 3 红 3 绿）。改用
      #    BeginRead + WaitOne：纯 .NET API，不需要在别的线程上跑 PowerShell 脚本块。
      $buf = New-Object byte[] 1024
      $sb = New-Object System.Text.StringBuilder
      $deadline = (Get-Date).AddMilliseconds(500)
      while ($true) {
        $ar = $c.BeginRead($buf, 0, $buf.Length, $null, $null)
        $left = [int][Math]::Max(1, ($deadline - (Get-Date)).TotalMilliseconds)
        if (-not $ar.AsyncWaitHandle.WaitOne($left)) { break }   # 超时：读到多少算多少
        $n = $c.EndRead($ar)
        if ($n -le 0) { break }                                  # 对端关了
        [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $n))
        if ($sb.ToString().Contains("`n")) { break }              # 一行读完了
      }
      $line = $sb.ToString().Trim()
      if (-not $line) {
        $result.kind = 'silent'      # 连上了但一个字没说（旧版 agent 就是这样）
      } else {
        $obj = $line | ConvertFrom-Json
        if ($obj -and $obj.role -eq 'coread-agent') { $result.kind = 'hello'; $result.info = $obj }
        else { $result.kind = 'silent' }      # 能读到东西但不认这个协议 = 号被别的程序占了
      }
    } finally {
      try { $c.Dispose() } catch {}
    }
  } catch {
    # 名字既然存在（上面 Test-Path 过了），连不上/读超时就都归到 silent：
    # 有东西占着号，只是问不出话。**绝不能**归成 none —— 那会让看门狗去拉一个
    # 必然被锁挡回的进程。
    $result.kind = 'silent'
  }
  return $result
}

function Get-AgentState {
  # agent 现在是什么状况？
  #   'mine'   —— 我们这一份的引擎在跑（手柄活着，或回话里的 root 就是本包根）
  #   'other'  —— 另一份 CoRead 的引擎在跑（回话的 root 不是本包根，路径记在 $script:agentOtherRoot）
  #   'silent' —— 号被占着，但对方不答话（多半是旧版本的 agent）
  #   'none'   —— 号是空的：真没有 agent
  # 顺序讲究：**先问手柄**（最快，健康时一次系统调用就够），手柄说"没了"才拨号 ——
  # 所以正常情况下一个 tick 都不拨号，不会因为拨号超时把托盘菜单卡住。
  $now = Get-Date
  if ($script:agentProbe.state -and ($now - $script:agentProbe.at).TotalSeconds -lt 2) {
    # 2 秒内复用：一个 tick 里会被问两次（状态显示 + 看门狗），没必要拨两回号
    return $script:agentProbe.state
  }
  $state = 'none'
  $p = $script:children['agent']
  if ($p) {
    try { if (-not $p.HasExited) { $state = 'mine' } } catch {}
  }
  if ($state -eq 'none') {
    $probe = Get-AgentPipeInfo
    switch ($probe.kind) {
      'hello' {
        if (Test-SamePath $probe.info.root $script:myRootKey) { $state = 'mine' }
        else { $script:agentOtherRoot = [string]$probe.info.root; $state = 'other' }
      }
      'silent' { $state = 'silent' }
      default {
        # 号是空的 / 拨号判不了 → 用旧的整机扫描兜底（同一文件夹里的旧进程还能扫到）
        if (@(Get-CoreadProcesses | Where-Object { $_.CommandLine -like '*agent*' }).Count -gt 0) { $state = 'mine' }
      }
    }
  }
  $script:agentProbe = @{ at = $now; state = $state }
  return $state
}

function Test-AgentRunning {
  # 看门狗用：现在**该不该**去拉一个 agent？只有"号是空的"才该拉 —— 号被占着时拉了也进不来
  # （撞锁即退），只会白刷日志、还让状态继续说不清。
  return ((Get-AgentState) -ne 'none')
}

# 本包根的规范形式：与 agent 回话里的 root 比对用。放在函数定义之后（脚本从上往下跑，
# 这里已经能调用 Get-NormalizedRoot 了）。
# 尽量取"文件系统认得的那种写法"（解析掉相对路径、..、盘符大小写）—— 对面 agent 报的是它
# 自己 __dirname 推出来的绝对路径，两边写法不一致会被判成"另一份安装"，而那一档是要弹提示
# 让用户去关另一份的，误报很扰民。三层兜底：Resolve-Path → GetFullPath → 原样。
$script:myRootKey = ''
if ($PackageRoot) {
  try { $script:myRootKey = Get-NormalizedRoot (Resolve-Path -LiteralPath $PackageRoot -EA Stop).Path }
  catch {
    try { $script:myRootKey = Get-NormalizedRoot ([IO.Path]::GetFullPath($PackageRoot)) }
    catch { $script:myRootKey = Get-NormalizedRoot $PackageRoot }
  }
}

# ── QQ 代管进程的收尾 ──────────────────────────────────────────────
# qq-host.js 是 receiver 用 detached 方式拉起的独立 node 进程，命令行是
# <...>\receiver\qq-host.js；它又拉起了 NapCatWinBootMain.exe → QQ.exe。
# 它不在 Get-CoreadProcesses 认的 agent\index.js / receiver\index.js 名单里，
# 所以以前托盘退出只杀前两类 node 时，它和它的 QQ 会成为孤儿继续运行，
# 一直占着 data\qq\napcat 下的 SQLite 文件（-wal / -shm 删不掉、拷不走）。
# 这里走它自己的停机协议：写 qq-stop-request → 等它结束自己拉起的进程树 →
# 超时未退则 taskkill /T 强杀整棵树（只杀 node 会留下孤儿 QQ）。
#
# 2026-12-26：停 QQ 代管之前必须先停 receiver。receiver 有一个 5 秒的 QQ 巡检，
# 看到代管心跳消失就会立刻 ensureQqHost() 再拉起一份；先停代管、后停 receiver 的
# 空档里，刚停下的代管会被它重新拉起来并快速登录一次。当天 20:37 实测：退出时
# 新旧两份代管在 57 秒内各快速登录成功一次，随后 22:42 又被 QQ 踢下线。
function Stop-Receiver {
  $receivers = @(Get-CoreadProcesses | Where-Object { $_.CommandLine -like "*$ReceiverScript*" })
  foreach ($p in $receivers) {
    Write-Log 'tray' "先结束 receiver PID $($p.ProcessId)，避免退出途中 QQ 巡检重新拉起代管"
    Stop-Process -Id $p.ProcessId -Force -EA SilentlyContinue
  }
  # 等 receiver 真的消失再写 QQ 停机哨兵；否则它可能在下一个巡检 tick 里抢先拉起代管。
  $deadline = [DateTime]::UtcNow.AddSeconds(2)
  while ([DateTime]::UtcNow -lt $deadline) {
    $left = @(Get-CoreadProcesses | Where-Object { $_.CommandLine -like "*$ReceiverScript*" })
    if ($left.Count -eq 0) { break }
    Start-Sleep -Milliseconds 50
  }
}
function Stop-QqHost {
  $runtimeDir = Join-Path $PackageRoot 'data\qq\runtime'
  $stopFile = Join-Path $runtimeDir 'qq-stop-request'
  $isHost = { param($p) $p.Name -eq 'node.exe' -and $p.CommandLine -and $p.CommandLine -like '*receiver\qq-host.js*' }
  $isBoot = { param($p) $p.Name -eq 'NapCatWinBootMain.exe' -and $p.CommandLine -and $p.CommandLine -like '*\data\qq\napcat\*' }
  $hosts = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue | Where-Object { & $isHost $_ })
  $boots = @(Get-CimInstance Win32_Process -Filter "Name='NapCatWinBootMain.exe'" -EA SilentlyContinue | Where-Object { & $isBoot $_ })
  if ($hosts.Count -eq 0 -and $boots.Count -eq 0) { return }
  try {
    if (-not (Test-Path $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }
    [IO.File]::WriteAllText($stopFile, '{"at":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}')
  } catch {}
  Write-Log 'tray' '已请求 QQ 代管进程退出（等待它结束自己拉起的 NapCat/QQ）…'
  $deadline = [DateTime]::UtcNow.AddSeconds(8)
  while ([DateTime]::UtcNow -lt $deadline) {
    $left = @(Get-CimInstance Win32_Process -EA SilentlyContinue | Where-Object { (& $isHost $_) -or (& $isBoot $_) })
    if ($left.Count -eq 0) { break }
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 250
  }
  $left = @(Get-CimInstance Win32_Process -EA SilentlyContinue | Where-Object { (& $isHost $_) -or (& $isBoot $_) })
  foreach ($p in $left) {
    Write-Log 'tray' "QQ 代管未在 8 秒内退出，强制结束进程树 PID $($p.ProcessId) ($($p.Name))"
    try { & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null } catch {}
  }
  Remove-Item $stopFile -Force -EA SilentlyContinue
}

# 某个角色（agent / receiver）还活着吗？（2026-10-07 起，2026-11 改判据）
# 优先问我们自己的句柄 —— 可靠、不需要任何权限、不受安全软件影响。
# ⚠️ 但手柄说"已退出"**不等于**这个角色没人干：上一班托盘留下的进程、另一份安装的进程，
#    都不在我们的抽屉里。所以 2026-11 去掉了这里原来那句"手柄说退了就 return $false"，
#    让它落到下面扫一眼整机 —— 扫到就算活着（看门狗因此不会去拉一个必然被锁挡回的进程）。
#    agent 那一半另有更权威的判据（管道拨号，见 Get-AgentState）。
function Test-ChildAlive([string]$name) {
  $p = $script:children[$name]
  if ($p) {
    try { if (-not $p.HasExited) { return $true } } catch {}
  }
  return (@(Get-CoreadProcesses | Where-Object { $_.CommandLine -like "*$name*" }).Count -gt 0)
}

function Stop-All {
  # 优雅停机：写哨兵文件，agent 轮询到就保存记忆再自己退出。
  #
  # ⚠️ 这个路径**必须**与 agent/lib/paths.js 里的 STOP_FILE 一致：
  #     <包根>\data\sessions\stop-request
  # 2026-10 修过一个 bug：这里原来写的是 <包根>\data\agent\.stop，而 agent 查的是
  # internal\agent\.stop（当时数据路径还跟着代码走）——两边对不上，于是"托盘右键退出"
  # 从来没有触发过优雅停机，日志里永远是写入哨兵后 3 秒强杀，最后一场对话的记忆不固化
  # （实测日志：18:19:51 写哨兵 → 18:19:54 结束进程）。顺带这行还凭空造了一个
  # <包根>\data\agent\ 空目录，正是 README 里说"不要去造"的那种误导性空壳。
  # 数据路径改成 data\ 统一目录后，这里只需跟着 STOP_FILE 走一次；改路径时**同时**改
  # agent/lib/paths.js 和 installer\launcher\stop.bat。
  $stopFile = Join-Path $PackageRoot 'data\sessions\stop-request'
  try {
    $dir = Split-Path -Parent $stopFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    New-Item -ItemType File -Path $stopFile -Force | Out-Null
  } catch {}
  Write-Log 'tray' '已请求 agent 保存记忆（等待它自己退出）…'

  # 等 agent **进程**结束，而不是等哨兵文件消失。
  # 为什么：agent 的退出顺序是「先保存记忆 → 删哨兵 → 关聊天库 → 退出」（见 agent/index.js
  # 的优雅停机分支）。如果盯着哨兵，会在它刚删完哨兵、还没关库的时候就动手强杀——
  # 那正好破坏了"干净退出"（-wal 不搬回主库）。盯进程才是真的等它收尾。
  # 一次记忆固化要调一次 LLM，可能几十秒，所以给到 90 秒——与 stop.bat 同口径。
  # 以前这里是写死 3 秒强杀，等于白写哨兵。
  $agentProc = Get-CoreadProcesses | Where-Object { $_.CommandLine -like '*agent*' } | Select-Object -First 1
  $waited = 0
  $agentExited = $true          # 没有 agent 在跑时也算"已退出"
  if ($agentProc) {
    $agentHandle = Get-Process -Id $agentProc.ProcessId -EA SilentlyContinue
    if ($agentHandle) {
      $agentExited = $false
      while (-not $agentExited -and $waited -lt 90) {
        # 等待期间继续处理窗口消息，避免退出窗口表现为卡死。
        $until = [DateTime]::UtcNow.AddSeconds(3)
        while ([DateTime]::UtcNow -lt $until) {
          [System.Windows.Forms.Application]::DoEvents()
          Start-Sleep -Milliseconds 50
        }
        $waited += 3
        $phase = '正在等待后台结束工作…'
        try {
          $state = [IO.File]::ReadAllText($stopFile, [Text.Encoding]::UTF8) | ConvertFrom-Json -ErrorAction Stop
          switch ($state.phase) {
            'answers' { $phase = '正在等待当前回答完成…' }
            'memory' { $phase = '正在保存本次对话的记忆…' }
            'training' { $phase = '正在结束本地学习任务…' }
          }
        } catch {}
        $script:quitLabel.Text = "$phase`r`n已等待 $waited 秒，完成后会自动退出。`r`n请稍候，最长等待约 90 秒。"
        $notify.Text = "CoRead 正在退出（已等待 $waited 秒）"
        try { $agentExited = $agentHandle.HasExited } catch { $agentExited = $true }
      }
    }
  }
  if ($agentProc -and -not $agentExited) {
    Write-Log 'tray' "等待 $waited 秒仍未结束，强制停止（进行中的讨论留在讨论栈里，不会丢）"
  } elseif ($agentProc) {
    Write-Log 'tray' "agent 已完成记忆保存并退出（用时约 $waited 秒）"
  } else {
    Write-Log 'tray' '没有发现运行中的 agent，直接停止其余进程'
  }

  # 顺序不能反：先停 receiver（连同它的 QQ 自愈巡检），再停 QQ 代管。
  # 反过来的话，代管退出的空档里 receiver 会把另一份代管再拉起来；那份会做一次
  # 快速登录，然后在 8 秒超时后被下面的 Stop-QqHost 强杀，等于退出时又登了一次 QQ。
  Stop-Receiver

  # QQ 代管进程是 detached 的独立 node 进程（不是 agent/receiver 入口），必须单独收尾，
  # 否则 NapCat/QQ 会带着 SQLite 库句柄留下来，用户关掉 CoRead 后仍删不掉 guild*.db-wal/-shm。
  Stop-QqHost

  foreach ($p in (Get-CoreadProcesses)) {
    Write-Log 'tray' "结束 PID $($p.ProcessId) ($($p.Name))"
    Stop-Process -Id $p.ProcessId -Force -EA SilentlyContinue
  }
  Remove-Item $stopFile -Force -EA SilentlyContinue
}

function Get-Status {
  if (Test-PortConflict) { return 'port-conflict' }
  $hasReceiver = Test-ChildAlive 'receiver'
  $agentState = Get-AgentState
  # "引擎被别人占着"优先于接收端那一半：那是用户唯一能采取行动的信息（去关掉那一份）。
  # 接收端要是也掉了，看门狗会在同一个 tick 里把它补起来，不用在这儿抢着报。
  if ($agentState -eq 'other') { return 'agent-other' }
  if ($agentState -eq 'silent') { return 'agent-silent' }
  $hasAgent = ($agentState -ne 'none')
  if ($hasReceiver -and $hasAgent) { return 'running' }
  if ($hasReceiver) { return 'receiver-only' }
  if ($hasAgent) { return 'partial' }
  return 'stopped'
}

# ── 状态检查也放后台 ─────────────────────────────────────────────────
# 为什么：状态检查里最慢的是 Get-NetTCPConnection（实测本机 519 ms），
# 还有 Win32_Process 的 Get-CimInstance（实测 103 ms）与管道拨号的 500 ms 超时。
# 它们原来每 5 秒在界面线程上跑一次 —— 菜单开着时 WinForms 的模态消息循环照样会派发
# 定时器消息，于是用户把鼠标停在下拉项上就能感到一顿一顿的。现在整份检查交给后台任务，
# 界面只在小定时器里取结果、改控件。
function Start-StatusCheck {
  if ($script:trayJobs.ContainsKey('status')) { return }
  $nl = [Environment]::NewLine
  $code = 'param($PackageRoot,$Node,$AgentScript,$ReceiverScript,$IsPortable,$PipeName,$MyRootKey,$AgentPid,$ReceiverPid)' + $nl
  $code += '$script:children = @{ agent = $null; receiver = $null }' + $nl
  $code += '$script:agentPipeName = $PipeName; $script:myRootKey = $MyRootKey; $script:agentOtherRoot = ""; $script:agentProbe = @{ at = [datetime]::MinValue; state = "" }' + $nl
  $code += 'foreach ($pair in @(@("agent",$AgentPid), @("receiver",$ReceiverPid))) { if ($pair[1] -gt 0) { $p = Get-Process -Id $pair[1] -EA SilentlyContinue; $script:children[$pair[0]] = [pscustomobject]@{ HasExited = (-not $p) } } }' + $nl
  foreach ($name in 'Get-CoreadProcesses', 'Get-PortOwner', 'Test-PortConflict', 'Get-NormalizedRoot', 'Test-SamePath', 'Get-AgentPipeInfo', 'Get-AgentState', 'Test-ChildAlive', 'Get-Status') {
    $code += "function $name {" + (Get-Item "Function:\$name").Definition + "}" + $nl
  }
  $code += '$st = Get-Status; $a = Get-AgentState; $hr = Test-ChildAlive "receiver"; @{ status = $st; receiverAlive = [bool]$hr; agentAlive = [bool]($a -ne "none"); otherRoot = [string]$script:agentOtherRoot } | ConvertTo-Json -Compress'
  $agentPid = 0
  try { $p = $script:children['agent']; if ($p -and -not $p.HasExited) { $agentPid = [int]$p.Id } } catch {}
  $receiverPid = 0
  try { $p = $script:children['receiver']; if ($p -and -not $p.HasExited) { $receiverPid = [int]$p.Id } } catch {}
  Start-TrayJob 'status' $code @($PackageRoot, $Node, $AgentScript, $ReceiverScript, [bool]$IsPortable, $script:agentPipeName, $script:myRootKey, [int]$agentPid, [int]$receiverPid) {
    param($result)
    Apply-StatusCheck $result
  }
}

function Apply-StatusCheck($result) {
  $raw = (@($result) -join '').Trim()
  if (-not $raw) { return }
  try { $o = $raw | ConvertFrom-Json } catch { Write-Log 'tray' ("状态查询结果解析失败：" + $_.Exception.Message); return }
  if (-not $o) { return }
  $st = [string]$o.status
  if ($o.otherRoot) { $script:agentOtherRoot = [string]$o.otherRoot }
  $isFirstStatusCheck = $script:firstTick
  switch ($st) {
    'running'       { $notify.Text = 'CoRead 运行中';              $itemStatus.Text = '状态：运行中 ✅' }
    'receiver-only' { $notify.Text = 'CoRead 部分运行（引擎未起）';  $itemStatus.Text = '状态：引擎未运行 ⚠️' }
    'partial'       { $notify.Text = 'CoRead 部分运行';             $itemStatus.Text = '状态：部分运行 ⚠️' }
    'port-conflict' { $notify.Text = 'CoRead：端口 7239 被占用';    $itemStatus.Text = '状态：端口被占用 ❌（另一个实例在跑？）' }
    # 2026-11 新增两档：引擎被**别人**占着。以前这两种情况都显示"已停止"（因为托盘
    # 只认自己启动的进程），用户看到的是"没运行"却又能用，谁也查不出为什么。
    # 图标名有 63 字上限，所以路径只放在菜单那一行里（菜单项没有长度限制）。
    'agent-other'   { $notify.Text = 'CoRead：引擎被另一份占用'
                      $itemStatus.Text = '状态：引擎被另一份 CoRead 占用 ❌' +
                        $(if ($script:agentOtherRoot) { "（$($script:agentOtherRoot)）" } else { '' }) }
    'agent-silent'  { $notify.Text = 'CoRead：引擎占着但不答话'
                      $itemStatus.Text = '状态：引擎被旧版本/其它程序占用 ⚠️（建议用那个文件夹里的 stop.bat 收工）' }
    default         { $notify.Text = 'CoRead 已停止';               $itemStatus.Text = '状态：已停止' }
  }

  # ── 首启气泡：等**第一次看完成事实**再说"已启动" ─────────────────────
  # 2026-11 改。以前这里没有判断，托盘一起来就无条件弹"CoRead 已启动"；而那时两个子进程
  # 可能早就死了（最常见：程序目录路径带半角空格 → 见 Start-Child 的注释）。于是用户看到的
  # 是"已启动"→ 5 秒后"已停止"，**托盘自己把唯一的线索说反了**，用户能报出来的只剩
  # "启动后显示未运行"，排查信息为零。现在改成：状态确实 running 才报已启动；
  # 否则直接告诉用户去看哪两个文件。气泡正文有 250 字左右的上限，两句都要压着写。
  if ($script:firstTick) {
    $script:firstTick = $false
    if ($st -eq 'running') {
      $notify.BalloonTipTitle = 'CoRead 已启动'
      $notify.BalloonTipText = '双击这个图标打开 CoRead 阅读器（推荐）。右键图标可退出。'
      $notify.ShowBalloonTip(6000)
      Write-Log 'tray' '首次状态检查：运行中'
    } elseif ($st -eq 'agent-other' -or $st -eq 'agent-silent') {
      # 引擎在跑，但不是我们这一份 —— 这条比"没能启动"更准确，也直接给了用户下一步。
      $notify.BalloonTipTitle = 'CoRead 引擎被占用'
      $notify.BalloonTipText = '引擎被另一份 CoRead（或旧版本）占着，这一份暂时收不到回复。右键图标 → 第一行能看到是哪一份。'
      $notify.ShowBalloonTip(10000)
      Write-Log 'tray' "首次状态检查：$st（占着的是 $($script:agentOtherRoot)）—— 已用气泡告知用户"
    } elseif ($st -ne 'port-conflict') {
      # 端口被占用那条路，启动时已经弹过模态框说明过了，不再重复打扰。
      $notify.BalloonTipTitle = 'CoRead 没能启动'
      $notify.BalloonTipText = '引擎没有起来。右键这个图标 →「查看日志（出错时看这里）」，把 agent.err.log 与 receiver.err.log 一起发给我。'
      $notify.ShowBalloonTip(10000)
      Write-Log 'tray' "首次状态检查：$st —— 已用气泡提示用户看日志"
    }
  }
  if (-not $script:quitting -and $o.receiverAlive -and -not $isFirstStatusCheck) {
    try {
      Start-TrayJob 'video-completions' {
        # 后台请求不走系统代理，避免本机通信被代理发现拖慢。
        $request = [Net.HttpWebRequest]::Create('http://127.0.0.1:7239/tray/video-completions')
        $request.Proxy = $null
        $request.Method = 'POST'
        $request.ContentLength = 0
        $request.Headers.Add('X-CoRead-Client', 'tray')
        $request.Timeout = 1000
        $request.ReadWriteTimeout = 1000
        $response = $request.GetResponse()
        try {
          $reader = New-Object IO.StreamReader($response.GetResponseStream())
          try { $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $response.Dispose() }
      }.ToString() @() {
      param($result)
      $completed = ($result -join '') | ConvertFrom-Json
      $videos = @($completed.videos | Where-Object { $_ })
      if ($videos.Count -gt 0) {
        $notify.BalloonTipTitle = if ($videos.Count -eq 1) { 'CoRead · 视频代读完成' } else { "CoRead · $($videos.Count) 份视频代读完成" }
        $lines = @($videos | Select-Object -Last 3 | ForEach-Object {
          $title = ([string]$_.title -replace '\s+', ' ').Trim()
          if ($title.Length -gt 36) { $title = $title.Substring(0, 35) + '…' }
          if ($null -ne $_.elapsedSeconds) { "$title · $($_.elapsedSeconds) 秒" } else { $title }
        })
        $notify.BalloonTipText = $lines -join [Environment]::NewLine
        $notify.ShowBalloonTip(6000)
      }
      }
    } catch {
      # 接收端正在启动或退出时，下一次托盘检查再取。
    }
  }
  # 崩溃自愈：不在退出流程里、且某一半掉了，就补起来（最多每 30 秒一次）
  # 端口被占用时不自愈——重启多少次都没用，只会在日志里刷屏
  #
  # 2026-10-07 两处改动：
  #   ① 判据从"扫 WMI 认亲"改成问句柄（Test-ChildAlive）——那条路一旦瞎了，
  #      看门狗会把活着的 agent 当成死的，于是**多拉一个**，两个 agent 同时回话。
  #   ② 节流键合并：以前 'agent' 与 'all' 各算各的，所以 30 秒拦不住连着拉
  #      （实测 15:19:30 与 15:19:50 两次，间隔 20 秒）。
  # 2026-11 改动：agent 那一半改问 **管道拨号**（Get-AgentState）。手柄说"退了"
  #   不再等于"没人干"——上一班/另一份安装的 agent 都算数。只有"号是空的"才去拉，
  #   免得每 30 秒拉一个必然撞锁退出的进程、把 agent-instances.log 刷满。
  # 2026-12 改动：判定所用的布尔量（receiverAlive / agentAlive）由后台任务带回来；
  #   界面线程不再自己调 Get-CimInstance / 管道拨号。
  if (-not $script:quitting -and $st -ne 'port-conflict') {
    if (-not $o.receiverAlive -or -not $o.agentAlive) {
      $now = Get-Date
      $last = $script:lastRestart['any']
      if (-not $last -or ($now - $last).TotalSeconds -gt 30) {
        if (-not $o.receiverAlive) {
          Write-Log 'tray' '检测到 receiver 未运行，尝试重启'
          Start-Child 'receiver' $ReceiverScript | Out-Null
          Start-Sleep -Milliseconds 1200     # 让接收端先占好端口
        }
        if (-not $o.agentAlive) {
          Write-Log 'tray' '检测到管道是空的（没有 agent 在跑），尝试拉起'
          Start-Child 'agent' $AgentScript | Out-Null
        }
        $script:lastRestart['any'] = $now
      }
    }
  }
}

# ── 启动 ────────────────────────────────────────────────────────────
# 便携包：检查自带的 node.exe 在不在（不在 = 包不完整）。
# 开发布局：$Node 是 'node'，得去 PATH 里找；找不到就提示装 Node。
if ($IsPortable) {
  if (-not (Test-Path $Node)) {
    [System.Windows.Forms.MessageBox]::Show(
      ("找不到 node.exe：" + [Environment]::NewLine + $Node + [Environment]::NewLine + [Environment]::NewLine +
       "安装似乎不完整，请重新解压整个压缩包。"),
      'CoRead 启动失败', 'OK', 'Error') | Out-Null
    exit 1
  }
} else {
  $nodeCmd = Get-Command $Node -EA SilentlyContinue
  if (-not $nodeCmd) {
    [System.Windows.Forms.MessageBox]::Show(
      ("开发布局下需要 PATH 里有 node（找不到 '$Node'）。" + [Environment]::NewLine + [Environment]::NewLine +
       "装一个 Node 24+，或用 -NodeExe 指定完整路径。" ),
      'CoRead 启动失败', 'OK', 'Error') | Out-Null
    exit 1
  }
}

if (Test-PortConflict) {
  # 端口被别人的程序占着（最常见：另一个 CoRead 实例还在跑 —— 便携包与开发目录
  # 都用 7239，同时只能跑一个）。
  # 这时不要拉起接收端——它起来也会立刻因端口冲突退出，然后被自愈反复重启。
  $owner = Get-PortOwner 7239
  Write-Log 'tray' "端口 7239 已被 PID $owner 占用（不是本程序启动的进程），跳过接收端"
  Start-Child 'agent' $AgentScript | Out-Null
  [System.Windows.Forms.MessageBox]::Show(
    ("端口 7239 已被另一个程序占用，CoRead 的接收端无法启动。" + [Environment]::NewLine + [Environment]::NewLine +
     "最常见的原因：另一个 CoRead 还在运行（便携包与开发目录共用这个端口，" + [Environment]::NewLine +
     "同时只能跑一个）。请从那个实例的托盘点「退出 CoRead」，再启动这个。"),
    'CoRead：端口被占用', 'OK', 'Warning') | Out-Null
} else {
  Start-Child 'receiver' $ReceiverScript | Out-Null
  Start-Sleep -Milliseconds 1200          # 让接收端先占好端口
  Start-Child 'agent' $AgentScript | Out-Null
}
Write-Log 'tray' "已启动（$LayoutKind 布局，node = $Node）"

# ── 托盘图标与菜单 ──────────────────────────────────────────────────
# 图标文件：assets\icons\coread.ico（含 16/32/48/128/256 五个尺寸，Windows 会挑合适的）。
# 生成脚本 tools\make-icons.ps1 已于 2026-10-07 删除（要改图标就从 git 历史取回它）。
# 不报错（图标是锦上添花，不该因为它缺失让程序起不来）。
function Get-TrayIcon {
  $candidates = @(
    (Join-Path $PackageRoot 'assets\icons\coread.ico'),
    (Join-Path $PackageRoot 'installer\build\portable\assets\icons\coread.ico')
  )
  foreach ($p in $candidates) {
    try {
      if (Test-Path $p) { return (New-Object System.Drawing.Icon($p)) }
    } catch {}
  }
  try {
    $p = Join-Path $PackageRoot 'assets\icons\icon32.png'
    if (Test-Path $p) {
      $bmp = [System.Drawing.Image]::FromFile($p)
      $h = $bmp.GetHicon()
      $bmp.Dispose()
      return [System.Drawing.Icon]::FromHandle($h)
    }
  } catch {}
  return [System.Drawing.SystemIcons]::Application
}
# ── CoRead 自己的阅读器（2026-10：托盘里也要能直接进）──────────────────
# 阅读器是**浏览器插件自己的页面**，地址形如 chrome-extension://<扩展ID>/reader.html。
#
# ── 那个 ID 从哪来 ──────────────────────────────────────────────────────
# 它是扩展目录**绝对路径**的 SHA256 前 16 字节（十六进制再把 0-9a-f 映射成 a-p）。
# 算法固定、可复现，本机自己就算得出来 —— 不需要问任何人。实测对账过两次：
#   C:\Users\lengdrug\CoRead-weread\extension → bjoeiphhecggpckaiekpigobpffdgjmo（与 Chrome 记的一致）
#   E:\coRead\extension                       → ocfjjjjhhiikpabdadcppobakffidgfb（与 Edge 记的一致）
# 所以：**换个目录装，ID 就变**。这意味着拿"某个固定文件里的 ID"当唯一依据是错的
# （第一版就这么设计，结果那份文件一旦缺失、浏览器又一直开着，就再也没机会补上，
# 功能整个断掉）。现在一律**按各自路径现算**，算不出来才回退读 data\runtime\extension-id。
function Get-ExtensionIdFromPath([string]$Dir) {
  if (-not $Dir -or -not (Test-Path $Dir)) { return '' }
  try {
    # ⚠️ Chrome 是对路径的 **UTF-16LE** 字节做 SHA256（.NET 的 Unicode 编码就是这个），
    #    不是 UTF-8。用错编码算出来的是一串同样像模像样的 32 位 ID，但打不开任何东西 ——
    #    这个坑没有报错、只有"页面不存在"，所以别改这一行。
    $sha = [System.Security.Cryptography.SHA256]::Create().ComputeHash(
             [Text.Encoding]::Unicode.GetBytes($Dir))
    $hex = -join ($sha[0..15] | ForEach-Object { $_.ToString('x2') })
    $alphabet = 'abcdefghijklmnop'
    $id = -join ($hex.ToCharArray() | ForEach-Object { $alphabet[[Convert]::ToInt32($_, 16)] })
    if ($id -cnotmatch '^[a-p]{32}$') { return '' }   # 形状自检（大小写敏感）
    return $id
  } catch { return '' }
}

# 按 exe 文件名找浏览器：先查 App Paths（Chrome 与 Edge 安装时都会登记，值是完整路径，
# **装到 D 盘也照样准确**），再扫卸载项里登记的安装目录，最后试常见安装路径。
function Find-BrowserByExeName([string]$exeName) {
  foreach ($root in 'HKCU:', 'HKLM:') {
    $k = "$root\Software\Microsoft\Windows\CurrentVersion\App Paths\$exeName"
    try {
      if (Test-Path $k) {
        $v = (Get-ItemProperty $k -Name '(default)' -EA SilentlyContinue).'(default)'
        if ($v -and (Test-Path $v)) { return $v }
      }
    } catch {}
  }
  try {
    $roots = @(
      'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($item in (Get-ItemProperty $roots -EA SilentlyContinue)) {
      if (-not $item.InstallLocation) { continue }
      $hit = Get-ChildItem -LiteralPath $item.InstallLocation -Filter $exeName -Recurse -File -Depth 2 -EA SilentlyContinue |
             Select-Object -First 1
      if ($hit) { return $hit.FullName }
    }
  } catch {}
  foreach ($c in @(
    (Join-Path $env:ProgramFiles "Google\Chrome\Application\$exeName"),
    (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\$exeName"),
    (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\$exeName"),
    (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\$exeName"),
    (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\$exeName")
  )) { if ($c -and (Test-Path $c)) { return $c } }
  return ''
}


# 列出某个浏览器 profile 里**所有未打包扩展**的 (ID, 安装路径)。
#
# 为什么要有这个"笨"函数（2026-10-07 用户提出"我 Edge 和 Chrome 都装了"）：
# 早先的做法是"拿本包算出的 ID 去这个 profile 里找"——那只认**从本包目录加载**的那一份。
# 实测本机：Chrome 加载的是本仓库那份，Edge 加载的是 E:\coRead 那份便携包，
# 两者的 ID 根本不是同一个 —— 于是 Edge 被彻底漏掉，用户想用 Edge 都用不了。
# 现在改成"把这个浏览器装了哪些本地扩展**全列出来**，再按路径判断谁是我们"，
# 这样无论 CoRead 是从哪个目录加载的、装了几份，都能认出来。
#
# ⚠️ 下面这几条是实测踩出来的，改之前先读：
#   · 文件是**单行巨型 JSON**（实测 245 KB 一行），所以一律全文匹配，不能按行找；
#   · `"path"` 用非贪婪匹配会撞上条目内部**嵌套的** path 字段（preferences /
#     content_settings 里就有），必须先把每个 `"<ID>":{…}` 的花括号配对圈出来再取。
function Get-InstalledUnpackedExtensions([string]$ProfDir) {
  $pref = Join-Path $ProfDir 'Secure Preferences'
  if (-not (Test-Path $pref)) { return @() }
  $raw = ''
  try {
    $fs = [IO.File]::Open($pref, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try { $sr = New-Object IO.StreamReader($fs); $raw = $sr.ReadToEnd() } finally { $fs.Dispose() }
  } catch { return @() }
  if (-not $raw) { return @() }
  $out = @()
  foreach ($m in [regex]::Matches($raw, '"([a-p]{32})"\s*:\s*\{')) {
    $id = $m.Groups[1].Value
    $brace = $raw.IndexOf('{', $m.Index)
    if ($brace -lt 0) { continue }
    $depth = 0; $end = -1
    for ($k = $brace; $k -lt $raw.Length; $k++) {
      $c = $raw[$k]
      if ($c -eq '{') { $depth++ }
      elseif ($c -eq '}') { $depth--; if ($depth -eq 0) { $end = $k; break } }
    }
    if ($end -le $brace) { continue }
    $body = $raw.Substring($brace, $end - $brace + 1)
    # 只认"未打包扩展"（location:4）—— 商店装的扩展没有可读的 path，也不是我们这份
    if (-not $body.Contains('"location":4')) { continue }
    $pm = [regex]::Match($body, '"path"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if (-not $pm.Success) { continue }
    $p = ($pm.Groups[1].Value -replace '\\\\', '\')
    if ($p) { $out += @{ Id = $id; Path = $p } }
  }
  return $out
}

# 找出这台机器上"哪些浏览器装了 CoRead"。返回数组，每项：
#   @{ Key; Name; Exe; ExtId; Profile; Updated; Path }
#
# 判定依据是**扩展的安装路径**，不是"某个固定 ID"：
#   · 路径里带 CoRead（`\coread\`、`\CoRead-0.3.1-portable\` …）→ 就是我；
#   · 或路径等于我们自己的两个可能安装目录（本包根、本包的 internal\）。
# 为什么必须这样（2026-10-07 实测踩到）：同一份插件可以从**不同目录**加载到不同浏览器，
# 而 ID 是按目录路径算的 —— 本机 Chrome 装的是本仓库那份（bjoeiph…），
# Edge 装的是 E:\coRead 那份便携包（ocfjjj…），**两个 ID 根本不一样**。
# 早先拿"本包算出的 ID"去找，结果 Edge 被彻底漏掉（用户想用 Edge 都用不了）。
function Find-ReaderBrowsers {
  $map = @(
    @{ key = 'chrome';   name = 'Chrome';   local = 'Google\Chrome\User Data';               exe = 'chrome.exe' }
    @{ key = 'edge';     name = 'Edge';     local = 'Microsoft\Edge\User Data';              exe = 'msedge.exe' }
    @{ key = 'brave';    name = 'Brave';    local = 'BraveSoftware\Brave-Browser\User Data'; exe = 'brave.exe' }
    @{ key = 'vivaldi';  name = 'Vivaldi';  local = 'Vivaldi\User Data';                     exe = 'vivaldi.exe' }
    @{ key = 'chromium'; name = 'Chromium'; local = 'Chromium\User Data';                    exe = 'chrome.exe' }
    @{ key = 'liebao';   name = '猎豹';     local = 'liebao\User Data';                      exe = 'liebao.exe' }
    @{ key = '360';      name = '360极速';  local = '360Chrome\Chrome\User Data';            exe = '360chrome.exe' }
    @{ key = 'qq';       name = 'QQ浏览器'; local = 'Tencent\QQBrowser\User Data';           exe = 'QQBrowser.exe' }
    @{ key = 'sogou';    name = '搜狗';     local = 'SogouExplorer\User Data';               exe = 'SogouExplorer.exe' }
  )
  # 我们自己可能的安装目录（便携包是 <包根>\extension，仓库是同一层）
  $ours = @()
  foreach ($d in @((Join-Path $PackageRoot 'extension'), (Join-Path $PackageRoot 'internal\extension'))) {
    if (Test-Path $d) { $ours += $d.TrimEnd('\').ToLower() }
  }
  $out = @()
  foreach ($b in $map) {
    $ud = Join-Path $env:LOCALAPPDATA $b.local
    if (-not (Test-Path $ud)) { continue }
    $exe = Find-BrowserByExeName $b.exe
    if (-not $exe) { continue }                    # exe 找不到就没法打开，别浪费时间翻清单
    $profs = @()
    if (Test-Path (Join-Path $ud 'Default')) { $profs += (Join-Path $ud 'Default') }
    $profs += @(Get-ChildItem (Join-Path $ud 'Profile *') -Directory -EA SilentlyContinue |
                 Select-Object -ExpandProperty FullName)
    foreach ($pd in $profs) {
      # @() 与函数末尾 `return ,$out` 是同一个理由：这个函数返回的是 hashtable 列表，
      # 只剩一个时会被 PowerShell 拆包。这里纯属侥幸能用（foreach 遍历 hashtable 恰好
      # 只迭代一次，`$ext.Path` 又正好是键查询），@() 把它变成不依赖巧合的写法。
      foreach ($ext in @(Get-InstalledUnpackedExtensions $pd)) {
        $p = $ext.Path.TrimEnd('\')
        $pl = $p.ToLower()
        $isOurs = ($ours -contains $pl) -or $pl.Contains('\coread') -or $pl.Contains('\co-read')
        if (-not $isOurs) { continue }
        $updated = ''
        try { $updated = (Get-Item $p -EA SilentlyContinue).LastWriteTime.ToString('yyyy-MM-dd') } catch {}
        $out += @{
          Key = $b.key; Name = $b.name; Exe = $exe; ExtId = $ext.Id
          Profile = [IO.Path]::GetFileName($pd); Updated = $updated; Path = $p
        }
        break                                       # 一个 profile 里认一个就够
      }
    }
  }
  # ⚠️ 这个逗号不能删（2026-10-07 实测踩到，症状就在"双击托盘图标"上）：
  # PowerShell 的函数返回会把**只有一个元素的数组拆包**成那个元素本身。于是"只有一个
  # 浏览器装着本插件"（最常见的情况）时，调用方拿到的不是数组、而是那张 hashtable：
  # `$list.Count` 读出来是 7（它有 7 个键，不是 7 个浏览器），代码就判定成"多个浏览器
  # 让你选"，弹框问用哪个（框里只列了一条，还写着"共 7 个可用"）；而 `$list[0]` 在
  # hashtable 上取不到东西 → 返回空 → 紧接着又弹"没能打开 CoRead 阅读器"。
  # `,$out` 是把数组再包一层，这样拆包就拆不掉它。
  #
  # ⚠️ 兜底只做在这一处，调用方**不要**再套 @()：两边同时做会反过来把"零个"算成"一个"
  # （外层 @() 把那个空数组本身当成一个元素收进来）。实测三种情况：
  #   零个 → Count 0（只写 @() 的话是 1，错，会走进"只有一个可用"的分支）
  #   一个 → Count 1      多个 → Count N
  return ,$out
}

# 查找可能遍历安装目录，只允许在后台执行。界面用上一次结果。
$script:readerBrowsers = @()
$script:readerScanReady = $false
$script:openReaderAfterScan = $false
$script:readerMenuOpen = $false      # 右键菜单是否正展开（展开期间不改菜单项，见 Update-ReaderBrowserMenu）
$script:readerMenuDirty = $false     # 展开期间收到了新结果，等菜单收起后再重建
function Request-ReaderBrowserScan {
  $code = 'param($PackageRoot)' + [Environment]::NewLine
  foreach ($name in 'Find-BrowserByExeName', 'Get-InstalledUnpackedExtensions', 'Find-ReaderBrowsers') {
    $code += "function $name {" + (Get-Item "Function:\$name").Definition + "}" + [Environment]::NewLine
  }
  $code += 'Find-ReaderBrowsers'
  Start-TrayJob 'browsers' $code @($PackageRoot) {
    param($result)
    $script:readerBrowsers = @($result | ForEach-Object { $_ })
    $script:readerScanReady = $true
    Update-ReaderBrowserMenu
    if ($script:openReaderAfterScan) {
      $script:openReaderAfterScan = $false
      Open-Reader -UseCached
    }
  }
}
function Get-ReaderBrowsers { return ,$script:readerBrowsers }

# ── 用哪个浏览器打开：记在 data\config\reader-browser.txt ────────────────
# 为什么要有这个设置（2026-10-07 用户提出"两个都装了怎么办"）：
#   Chrome 与 Edge 都装了插件时没有唯一正确答案 —— 只能用户说了算。
#   而**多份安装的阅读进度是各存各的**（译文与读到第几页存在那个浏览器的
#   chrome.storage.local 里），所以这个选择有实际后果，不能随机挑。
# 放 data\config\ 的理由：那正是"设置"这一格，与模型 API 配置同级；
# 而且文件是纯文本带注释，用户想手改也知道写什么。
function Get-ReaderBrowserPref {
  $f = Join-Path $PackageRoot 'data\config\reader-browser.txt'
  if (-not (Test-Path $f)) { return '' }
  $lines = @()
  try { $lines = [IO.File]::ReadAllLines($f) } catch { return '' }
  foreach ($ln in $lines) {
    $t = $ln.Trim()
    if (-not $t -or $t.StartsWith('#')) { continue }
    return $t.Trim('"').Trim("'").ToLower()
  }
  return ''
}
function Set-ReaderBrowserPref([string]$Key) {
  $f = Join-Path $PackageRoot 'data\config\reader-browser.txt'
  try {
    $dir = Split-Path -Parent $f
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $txt = @(
      '# CoRead 用哪个浏览器打开自己的阅读器（写出名字即可，程序只读非注释行）',
      '# 可选值：chrome / edge / brave / vivaldi / chromium / liebao / 360 / qq / sogou',
      '# 删掉这个文件（或删掉下面那行）→ 恢复"每次列出来让你选"（只有一个可用时自动用它）。',
      '# 为什么需要它：Chrome 与 Edge 都装了插件时没有唯一答案；而且两边的阅读进度',
      '# （译文、读到第几页）是各存各的，所以选哪个是有后果的。',
      $Key
    )
    [IO.File]::WriteAllLines($f, $txt, (New-Object System.Text.UTF8Encoding($false)))
    return $true
  } catch {
    Write-Log 'tray' "写 reader-browser.txt 失败: $($_.Exception.Message)"
    return $false
  }
}

# 当前该用哪个浏览器（结果放 $script:readerPick，同时把 $script:browserSource 写好）
function Resolve-ReaderBrowser {
  # 这里**不要**写成 @(Get-ReaderBrowsers)。兜底只做在函数那一侧（`return ,$out`）：
  # 两边同时做会把"零个"算成"一个"（外层 @() 会把那个空数组本身当成一个元素收进来），
  # 于是"一个浏览器都没装插件"会走进"只有一个可用"的分支，报出错误的理由。
  # 实测数字：零个 → Count 0（对，只写 @() 的话是 1，错）。
  $list = Get-ReaderBrowsers
  $script:readerBrowsers = $list
  $script:readerPick = $null
  $script:readerAsk = $false        # "该不该弹选择窗"在这里判定；真正弹窗的动作在 Open-Reader 里
  if (-not $list -or $list.Count -eq 0) {
    $script:browserSource = '清单里没有任何浏览器装着本插件'
    return $null
  }
  # ① 用户指定过的
  $pref = Get-ReaderBrowserPref
  if ($pref) {
    $hit = $list | Where-Object { $_.Key -eq $pref -or $_.Name.ToLower() -eq $pref } | Select-Object -First 1
    if ($hit) { $script:browserSource = "你指定过用 $($hit.Name)"; $script:readerPick = $hit; return $hit }
    Write-Log 'tray' "设置里写的 $pref 没装着本插件，重新判断该用哪个"
  }
  # ② 只有一个可用 → 直接用它（大多数用户是这种，不该被打扰）
  if ($list.Count -eq 1) {
    $script:browserSource = "只有 $($list[0].Name) 装着本插件"
    $script:readerPick = $list[0]
    return $list[0]
  }
  # ③ 多个可用、又没设置过 → 交给"用哪个浏览器打开阅读器"那个选择窗（Show-ReaderPicker）。
  #    这里只举手说"该问了"，不弹任何东西 —— 弹窗是界面的事，判定是这里的事，分开才测得动。
  #
  # 2026-10-07 换掉了原来的做法：那时是把名单打在 MessageBox 正文里，然后写一句
  # 「按「是」用第一个，按「否」用最后一个」让用户自己数。用户原话："应该不会有任何其他
  # 软件会这么设计"。四个毛病：① 是/否 与浏览器名字没有对应关系，3 个以上时中间那个根本
  # 选不了；② 名单是文字、不可点；③ 它是模态的，开着期间托盘界面停摆；④ 系统 MessageBox
  # 的按钮文字写死、改不了，所以只能靠一句解释去补。现在与"打开方式"那种系统对话框一致。
  $script:readerAsk = $true
  $script:browserSource = "多个可用（共 $($list.Count) 个），还没选过用哪个"
  return $null
}

# 阅读器打不开时的说明。
# 为什么不悄悄改成打开微信读书：用户点的就是"我自己的阅读器"，目标被偷偷换掉，
# 行为不可预测 —— 而真正该说的解决办法本来就得说出来。
function Show-ReaderHint([string]$Why) {
  $msg = @(
    '托盘没能打开 CoRead 阅读器。可能的原因：'
    ''
    '· 插件还没在任何浏览器里加载过 → 在浏览器工具栏点一下 CoRead 图标（拼图块形状），'
    '  或者打开一次微信读书网页版；'
    '· extension 目录被挪了位置或改了名 → 插件编号是按目录路径算的，路径变了编号就变，'
    '  浏览器里那份要重新「加载已解压的扩展程序」选一次（托盘会重新认出来）。'
  ) -join [Environment]::NewLine
  if ($Why) { $msg += ([Environment]::NewLine + [Environment]::NewLine + $Why) }
  [System.Windows.Forms.MessageBox]::Show($msg, 'CoRead 阅读器', 'OK', 'Information') | Out-Null
}

# 打开阅读器：**交给浏览器 exe**（不走协议关联，理由见下面那一段注释），地址按该浏览器的 ID 现拼。
# 拆成两个函数：Open-ReaderIn 只管"用这个浏览器打开"，Open-Reader 负责"先决定用哪个"。
# 为什么必须拆：选择窗是**非模态**的 —— 窗口弹出去以后这次调用早就返回了，结果没法 return
# 回来，只能由窗口自己回头调 Open-ReaderIn（模态 ShowDialog 能把值等回来，但会挡住托盘界面）。
function Open-ReaderIn($pick, [string]$Why = '') {
  if (-not $pick) { return }
  $url = "chrome-extension://$($pick.ExtId)/reader.html"
  $src = if ($Why) { $Why } else { $script:browserSource }
  try {
    Start-Process -FilePath $pick.Exe -ArgumentList @($url)
    Write-Log 'tray' "已打开 CoRead 阅读器（$($pick.Name) / $($pick.Exe)；选择依据：$src）"
  } catch {
    Write-Log 'tray' "打开 CoRead 阅读器失败: $($_.Exception.Message)"
    Show-ReaderHint ("系统没能用这个浏览器打开地址：" + $pick.Exe)
  }
}

function Open-Reader([switch]$UseCached) {
  if (-not $UseCached) {
    $script:openReaderAfterScan = $true
    Request-ReaderBrowserScan
    return
  }
  $pick = Resolve-ReaderBrowser
  if ($pick) { Open-ReaderIn $pick; return }
  if ($script:readerAsk) { Show-ReaderPicker; return }   # 非模态：选完由窗口那边负责打开
  Write-Log 'tray' "打不开 CoRead 阅读器：没有任何浏览器装着本插件（$($script:browserSource)）"
  Show-ReaderHint ''
}

# ── "用哪个浏览器打开阅读器"选择窗（2026-10-07 换掉原来的 Yes/No 弹框）──────
# 与"打开方式"那种系统对话框同一套路：每个浏览器一行、单选，底下带一个
# 「以后都用它打开」的勾选框。勾了就写进 data\config\reader-browser.txt（下次不再问），
# 不勾就只这一次生效（下次还问）。
#
# 为什么自建窗体：系统 MessageBox 只能选按钮组合，文字样式一概改不了 ——
# 想把浏览器逐个列出来就没法用它。
# 为什么 Show 而不是 ShowDialog：非模态不挡托盘，开着的时候自愈轮询照常跑。
#
# ⚠️ 控件一律放 $script:（本文件已踩过）：事件处理器里的脚本块**看不到**外层局部变量；
#    而 `.GetNewClosure()` 里的 $script: 又指向 closure 自己的模块作用域，写不回来。
#    所以下面用 $script:readerPickerRadios / $script:readerPickerAlways 这两个中间变量。
#
# 用到的 Add-HelpLabel 定义在文件靠下那一节 —— 这里只是**定义**函数，真正被调用是用户双击
# 图标之后（那时整份脚本早已执行完），所以先后顺序不影响。

function Confirm-ReaderPick {
  $item = $null
  foreach ($r in $script:readerPickerRadios) { if ($r.Radio.Checked) { $item = $r.Item; break } }
  if (-not $item) { return }
  $always = [bool]($script:readerPickerAlways -and $script:readerPickerAlways.Checked)
  $n = $script:readerPickerRadios.Count
  $script:readerPickerForm.Close()      # 先关窗：FormClosed 会把上面两个 $script: 中间变量清空
  if ($always) {
    Set-ReaderBrowserPref $item.Key | Out-Null
    Write-Log 'tray' "阅读器浏览器已记住：$($item.Name)（$($item.Key)）"
    Update-ReaderBrowserMenu            # 右键菜单里那个 ✔ 跟着改
  } else {
    Write-Log 'tray' "本次用 $($item.Name) 打开阅读器（没写设置，下次还会问）"
  }
  Open-ReaderIn $item "你刚在窗口里选的（共 $n 个可用）"
}

function New-ReaderPickerForm($List) {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'CoRead · 用哪个浏览器打开阅读器'
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.ShowInTaskbar = $true           # 要让用户找得到（他接下来要切回浏览器）
  $form.TopMost = $true
  try { $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9) } catch { }
  try { $form.Icon = Get-TrayIcon } catch { }

  $margin = 20
  $w      = 520
  $y      = 18
  $fBase  = $form.Font
  $fTitle = New-Object System.Drawing.Font($fBase.FontFamily, ($fBase.Size + 3), [System.Drawing.FontStyle]::Bold)
  $fSmall = New-Object System.Drawing.Font($fBase.FontFamily, ($fBase.Size - 0.5))
  $cText  = [System.Drawing.SystemColors]::ControlText
  $cGray  = [System.Drawing.SystemColors]::GrayText

  $y += (Add-HelpLabel $form '用哪个浏览器打开阅读器？' $margin $y $w $fTitle $cText) + 6
  $y += (Add-HelpLabel $form 'CoRead 插件在下面这些浏览器里都装着。选一个用来打开阅读器。' $margin $y $w $fSmall $cGray) + 16

  # 每个浏览器一行单选。同一容器里的 RadioButton 自动互斥，不用自己管
  $script:readerPickerRadios = @()
  $script:readerPickerTips = @()      # 悬停提示组件的引用（见循环里的说明）
  $first = $true
  foreach ($it in $List) {
    $rb = New-Object System.Windows.Forms.RadioButton
    $txt = "$($it.Name)（$($it.Profile)）"
    if ($it.Updated) { $txt += "      插件更新于 $($it.Updated)" }
    $rb.Text = $txt
    $rb.Location = New-Object System.Drawing.Point($margin, $y)
    $rb.Size = New-Object System.Drawing.Size($w, 24)
    $rb.Checked = $first                  # 默认选第一个，回车即可用
    # 编号与磁盘路径进悬停提示：正文只留人看得懂的名字，排查要用的东西也不丢
    # ⚠️ $tip 得留个引用：ToolTip 是独立组件、不挂在窗体上，没人引用会被 GC 收走，提示就没了
    $tip = New-Object System.Windows.Forms.ToolTip
    $tip.SetToolTip($rb, "$($it.ExtId)`r`n$($it.Path)")
    $script:readerPickerTips += $tip
    $form.Controls.Add($rb)
    $script:readerPickerRadios += @{ Radio = $rb; Item = $it }
    $first = $false
    $y += 26
  }

  $y += 4
  $y += (Add-HelpLabel $form '注意：各浏览器里的阅读进度（译文、读到第几页）是各存各的，选哪个会影响你看到的进度。' $margin $y $w $fSmall $cGray) + 14

  $chk = New-Object System.Windows.Forms.CheckBox
  $chk.Text = '以后都用它打开，不再问我'
  $chk.Checked = $true                    # 与"打开方式"一致：默认记住；想改见下面那行灰字
  $chk.Location = New-Object System.Drawing.Point($margin, $y)
  $chk.Size = New-Object System.Drawing.Size($w, 24)
  $form.Controls.Add($chk)
  $script:readerPickerAlways = $chk
  $y += 26
  $y += (Add-HelpLabel $form '（想改：右键托盘图标 →「阅读器用哪个浏览器」）' $margin $y $w $fSmall $cGray) + 18

  $btnOpen = New-Object System.Windows.Forms.Button
  $btnOpen.Text = '打开'
  $btnOpen.Size = New-Object System.Drawing.Size(100, 32)
  $btnOpen.Location = New-Object System.Drawing.Point(($margin + $w - 212), $y)
  $btnOpen.add_Click({ Confirm-ReaderPick })
  $form.Controls.Add($btnOpen)
  $form.AcceptButton = $btnOpen           # 回车 = 打开

  $btnCancel = New-Object System.Windows.Forms.Button
  $btnCancel.Text = '取消'
  $btnCancel.Size = New-Object System.Drawing.Size(100, 32)
  $btnCancel.Location = New-Object System.Drawing.Point(($margin + $w - 100), $y)
  $btnCancel.add_Click({ $script:readerPickerForm.Close() })
  $form.Controls.Add($btnCancel)
  $form.CancelButton = $btnCancel         # Esc = 取消

  $y += 32 + 18
  $form.ClientSize = New-Object System.Drawing.Size(($margin * 2 + $w), $y)

  $form.add_FormClosed({
    $script:readerPickerForm = $null
    $script:readerPickerRadios = @()
    $script:readerPickerAlways = $null
  })
  return $form
}

function Show-ReaderPicker {
  # 已经开着 → 拉到前面，不再开第二个
  $prev = $script:readerPickerForm
  if ($prev -and -not $prev.IsDisposed) { $prev.Activate(); $prev.BringToFront(); return }
  # 重扫一遍：上一次判定到现在，用户完全可能又装/又删了一份插件
  $list = Get-ReaderBrowsers
  if (-not $list -or $list.Count -eq 0) {
    Write-Log 'tray' '打不开 CoRead 阅读器：没有任何浏览器装着本插件'
    Show-ReaderHint ''
    return
  }
  if ($list.Count -eq 1) {
    # 重扫完只剩一个 → 没什么可问的，直接用（不再让用户白点一次）
    Write-Log 'tray' "重扫后只剩 $($list[0].Name) 一个，直接用它打开"
    Open-ReaderIn $list[0] '重扫后只有一个可用'
    return
  }
  $form = New-ReaderPickerForm $list
  $script:readerPickerForm = $form
  $form.Show()          # Show = 非模态（ShowDialog 会挡住托盘那一摊）
  $form.Activate()
}

# ── 找浏览器：不要交给 Windows 去猜（2026-10-07 实测踩到）────────────────
# 踩的坑：早先直接 Start-Process 'chrome-extension://…'。但那要求 Windows 注册表里
# 有 chrome-extension 这个协议的**关联程序**，而实测本机：
#     HKCU\...\UrlAssociations\chrome-extension\UserChoice  → 不存在
#     HKLM/HKCU\SOFTWARE\Classes\chrome-extension*          → 一个都没有
# 也就是说 Windows 根本不认识这个协议。于是它按"找能打开它的应用"处理，
# **弹出「你要如何打开?」并把人送去微软商店** —— 用户看到的就是这个。
# 而且它不报错（Start-Process 不抛异常），所以当时的 catch 兜底永远不会触发。
# 正解就是上面那样：自己定位浏览器 exe，把地址当命令行参数传给它。
#
# 另一个坑：**"默认浏览器"不等于"装着插件的浏览器"**。实测本机默认浏览器是猎豹
# （D:\liebao\liebao.exe），而插件装在 Chrome 与 Edge 里 —— 按默认浏览器打开，
# 只会得到一个"找不到扩展程序"的错误页。所以挑浏览器一律以"谁装了插件"为准
# （Get-ReaderBrowsers 翻的就是各浏览器自己的插件清单），默认浏览器从来不参与。

# 状态变量：开机先扫一遍，供右键菜单里的「阅读器用哪个浏览器」用（点那些菜单项会重扫）
$script:readerBrowsers = @()
$script:readerPick = $null
$script:browserSource = ''
$script:readerAsk = $false          # Resolve-ReaderBrowser 判定"要不要问用户"
$script:readerPickerForm = $null    # 选择窗本体（非模态；同时只允许存在一个）
$script:readerPickerRadios = @()    # 每项 @{ Radio = 单选钮; Item = 浏览器条目 }
$script:readerPickerAlways = $null  # 「以后都用它打开」那个勾选框


# 扫描一次并刷新「打开 CoRead 阅读器」那一项**底下**的子菜单（2026-10-07 起挂在那里）。
# 子菜单里每一行就是"用这个浏览器打开"；打勾的那行 = 现在会用的那个（这就是"当前设置"）。
# 菜单只读后台查询的结果；重新检测会启动后台任务，期间仍可操作其它菜单。
function Update-ReaderBrowserMenu {
  # ⚠️ 菜单展开时绝不能动它的菜单项。后台扫描完成时用户可能正把鼠标停在下拉项上，
  #    这时 Clear()/Add() 会让 WinForms 在菜单自己的模态消息循环里重排子项，表现为
  #    「鼠标一移上去菜单就卡住」。所以先记脏标记，等关闭/下次展开前（Opening）再重建。
  if ($script:readerMenuOpen) { $script:readerMenuDirty = $true; return }
  $list = Get-ReaderBrowsers      # 别加 @()：兜底在函数那侧，见 Resolve-ReaderBrowser 里那段注释
  $script:readerBrowsers = $list
  $pref = Get-ReaderBrowserPref
  # 子菜单的子项挂在 **DropDownItems** 上 —— ToolStripMenuItem.Items 是 null（实测），
  # 顶层菜单（ContextMenuStrip）才用 .Items。写错的表现是点开这一项直接报 null 异常。
  $script:readerMenu.DropDownItems.Clear()
  if (-not $list -or $list.Count -eq 0) {
    $none = New-Object System.Windows.Forms.ToolStripMenuItem
    $none.Text = if ($script:readerScanReady) { '（没找到装着 CoRead 插件的浏览器）' } else { '（正在检测浏览器…）' }
    $none.Enabled = $false
    $script:readerMenu.DropDownItems.Add($none) | Out-Null
    $retry = New-Object System.Windows.Forms.ToolStripMenuItem
    $retry.Text = '重新检测'
    $retry.add_Click({ Request-ReaderBrowserScan })
    $script:readerMenu.DropDownItems.Add($retry) | Out-Null
    return
  }
  $pickKey = ''
  if ($pref) {
    $hit = $list | Where-Object { $_.Key -eq $pref -or $_.Name.ToLower() -eq $pref } | Select-Object -First 1
    if ($hit) { $pickKey = $hit.Key }
  } elseif ($list.Count -eq 1) {
    # 只有一个可用时托盘根本不问、直接用 —— 勾必须跟上（2026-10-07 补）：
    # 以前这里不勾，于是"实际会用的那个"在菜单里看不出被选中，菜单与行为对不上。
    $pickKey = $list[0].Key
  }
  foreach ($it in $list) {
    $mi = New-Object System.Windows.Forms.ToolStripMenuItem
    # 文案写成"用 X 打开"，让这一行自己说清点了会发生什么（旧版只有浏览器名字，
    # 于是"点它是切换设置还是立刻打开"得靠猜）。
    # 打勾的那行 = 现在会用的那个："当前设置"不是"默认值"—— 只有一个可用时我们自动用它，也算在用。
    $label = "用 $($it.Name) 打开（$($it.Profile)）"
    $mi.Text = $(if ($it.Key -eq $pickKey) { "✔ $label" } else { "   $label" })
    # 编号与磁盘路径进悬停提示：正文只留人看得懂的东西，排查要用的信息也不丢
    $mi.ToolTipText = "$($it.ExtId)`r`n配置：$($it.Profile)`r`n来自：$($it.Path)"
    # 点了它 = 用这个浏览器打开阅读器，并把它记为当前设置（勾跟着走）。
    # 为什么要写设置：不写的话，"勾"和"实际会用的那个"就会分家 —— 用户看着勾在 Chrome 上，
    # 双击图标却弹选择窗，那种不一致比"顺手改了设置"更让人困惑。
    #
    # 闭包捕获：$it 是循环变量，事件触发时循环早已结束，不 GetNewClosure 会全部指向最后一个。
    # （这是 PowerShell 的经典坑：不写它，"点 Edge"实际会把偏好写成最后那项。）
    $mi.add_Click({
      Set-ReaderBrowserPref $it.Key | Out-Null
      Open-ReaderIn $it "你刚在托盘菜单里选的"
      Update-ReaderBrowserMenu
    }.GetNewClosure())
    $script:readerMenu.DropDownItems.Add($mi) | Out-Null
  }
  $script:readerMenu.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
  $auto = New-Object System.Windows.Forms.ToolStripMenuItem
  $auto.Text = '每次让我选（清掉设置）'
  # 删掉偏好文件 = 回到"每次都问"，与文件里写的说明一致
  $auto.add_Click({ Remove-Item (Join-Path $PackageRoot 'data\config\reader-browser.txt') -Force -EA SilentlyContinue; Update-ReaderBrowserMenu })
  $script:readerMenu.DropDownItems.Add($auto) | Out-Null
  $again = New-Object System.Windows.Forms.ToolStripMenuItem
  $again.Text = '重新检测'
  $again.add_Click({ Request-ReaderBrowserScan })
  $script:readerMenu.DropDownItems.Add($again) | Out-Null
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = Get-TrayIcon
# ⚠️ NotifyIcon.Text（图标名，不是下面那个气泡）有 **63 个字符**的硬上限，超了会直接抛
# ArgumentException 让托盘起不来。现在这个 11 字的写法离上限很远，但**别在这条上堆文案**：
# 想加说明就加到右键菜单项或气泡里（那两处没有这个限制）。
$notify.Text = 'CoRead 共读'
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$itemStatus = New-Object System.Windows.Forms.ToolStripMenuItem
$itemStatus.Text = '状态：启动中…'
$itemStatus.Enabled = $false
$menu.Items.Add($itemStatus) | Out-Null

$script:itemOnline = New-Object System.Windows.Forms.ToolStripMenuItem
$script:itemOnline.Text = '在线模式：关闭（点此开启）'
$script:itemOnline.add_Click({
  $script:onlineWanted = -not [bool]$script:onlineWanted
  $script:onlineFailedAt = [DateTime]::MinValue
  Save-OnlineModePref
  Update-OnlinePowerRequest
  Update-OnlineMenu
  Write-Log 'tray' ('在线模式开关：' + $(if ($script:onlineWanted) { '开' } else { '关' }))
})
$menu.Items.Add($script:itemOnline) | Out-Null

$script:itemLid = New-Object System.Windows.Forms.ToolStripMenuItem
$script:itemLid.Text = '插电合盖继续运行：关'
$script:itemLid.Visible = $false
$script:itemLid.add_Click({
  $script:onlineLidKeep = -not [bool]$script:onlineLidKeep
  Save-OnlineLidState
  Update-OnlineLidKeep
  Update-OnlineMenu
  Write-Log 'tray' ('插电合盖继续运行开关：' + $(if ($script:onlineLidKeep) { '开' } else { '关' }))
})
$menu.Items.Add($script:itemLid) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

  # ── 阅读入口（2026-10 用户定调：只留自己的）──────────────────────────
  # 名字里带"阅读"二字，必须点明是 CoRead 自己的阅读器。
  $itemReader = New-Object System.Windows.Forms.ToolStripMenuItem
$itemReader.Text = '打开 CoRead 阅读器（推荐）'
# 2026-10-07 用户定调：**取消**原来单独那一行「阅读器用哪个浏览器」，把"用哪个浏览器"
# 收进这一项的子菜单 —— 它是"打开阅读器"这件事的一部分设置，不该另起一行跟它并排。
#
# ⚠️ 这一项**故意不挂 add_Click**（实测过，别加回来）：WinForms 里带子菜单的菜单项被点击时，
#    Click 事件**照样会触发**（我用真鼠标事件测的：parent.Click 触发 1 次，同时子菜单展开）。
#    所以这里挂上 Open-Reader 的后果是 —— 用户只是想展开子菜单换个浏览器，浏览器窗口先自己
#    开一个。"一键打开"这件事由**双击托盘图标**承担（那本来就是本程序最快的一条路）。
$script:readerMenu = $itemReader        # 子菜单挂在它身上，内容由 Update-ReaderBrowserMenu 填
Update-ReaderBrowserMenu                # 先显示检测中，不在创建界面时扫描
Request-ReaderBrowserScan
  $menu.Items.Add($itemReader) | Out-Null

  # ── 自建窗体用的小标签（「用哪个浏览器打开」选择窗在用）─────────────────
# 高度取两种口径的较大值（2026-10 实测，别简化成一个）：
#   · TextRenderer.MeasureText → 文字墨迹高度（长文本还知道换几行）
#   · Label.PreferredHeight    → Label 按行高算的高度
# 实测微软雅黑：13pt 粗体 墨迹 25 / 行高 28。只取前者，粗体会少 1~3px；只取后者，
# 长文本换行时可能不够。
function Add-HelpLabel($Form, [string]$Text, [int]$X, [int]$Y, [int]$W, $Font, $Color) {
  $l = New-Object System.Windows.Forms.Label
  $l.AutoSize = $false
  $l.Text = $Text
  $l.Font = $Font
  $l.ForeColor = $Color
  $l.Location = New-Object System.Drawing.Point($X, $Y)
  $l.Size = New-Object System.Drawing.Size($W, 10)     # 先定宽；高度下面按量出来的改
  $hMeas = [System.Windows.Forms.TextRenderer]::MeasureText(
             $Text, $Font, (New-Object System.Drawing.Size($W, 4000)),
             [System.Windows.Forms.TextFormatFlags]::WordBreak).Height
  $l.Size = New-Object System.Drawing.Size($W, [Math]::Max($hMeas, $l.PreferredHeight))
  $Form.Controls.Add($l)
  return $l.Size.Height
}

# 「装浏览器插件」已从托盘菜单移除（2026-12-20）：装插件是一次性的，步骤写在 README-FIRST.txt 与 instructions-zh.txt 里。
$itemData = New-Object System.Windows.Forms.ToolStripMenuItem
$itemData.Text = '打开数据文件夹（我的记录）'
# 2026-10 目录重构后，数据就在包根的 data\（与 internal\ 同级）。
# 这个路径由 agent\lib\paths.js 决定；改那里就要改这里。
$itemData.add_Click({ Start-Process 'explorer.exe' (Join-Path $PackageRoot 'data') })
$menu.Items.Add($itemData) | Out-Null

$itemLogs = New-Object System.Windows.Forms.ToolStripMenuItem
$itemLogs.Text = '查看日志（出错时看这里）'
$itemLogs.add_Click({ Start-Process 'explorer.exe' $LogDir })
$menu.Items.Add($itemLogs) | Out-Null

# 「检查更新」不再放在托盘：扩展「连接与更新」页的「检查 Windows 更新」→「一键更新」走同一条
# self-update.ps1；托盘菜单只留侧栏替不了的入口（2026-12-20）。
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemQuit = New-Object System.Windows.Forms.ToolStripMenuItem
$itemQuit.Text = '退出 CoRead'
$itemQuit.add_Click({
  if ($script:quitting) { $script:quitForm.Activate(); return }
  $script:quitting = $true          # 先置位，避免自愈逻辑在退出途中又把进程拉起来
  Release-OnlinePowerRequest
  Restore-OnlineLidIfNeeded
  # 挂出“退出中”标记（存在即表示正在退出；进程退出后内核自动回收）。
  # 这期间再双击 Start-CoRead.vbs 的那一份会等我们退完再接管，而不是弹出一个
  # “已经在运行”的窗 —— 那个说法几秒后就不成立了，还会留在屏幕上没人管。
  try { $script:trayExiting = [System.Threading.Mutex]::new($false, 'Local\CoReadTrayExiting') } catch {}
  $timer.Stop()
  $menu.Enabled = $false
  $script:quitForm = New-Object System.Windows.Forms.Form
  $script:quitForm.Text = 'CoRead 正在退出'
  $script:quitForm.ClientSize = New-Object System.Drawing.Size(440, 120)
  $script:quitForm.StartPosition = 'CenterScreen'
  $script:quitForm.FormBorderStyle = 'FixedDialog'
  $script:quitForm.ControlBox = $false
  $script:quitForm.TopMost = $true
  $script:quitLabel = New-Object System.Windows.Forms.Label
  $script:quitLabel.Location = New-Object System.Drawing.Point(20, 20)
  $script:quitLabel.Size = New-Object System.Drawing.Size(400, 85)
  $script:quitLabel.Text = "正在通知后台结束工作…`r`n完成当前工作并保存记忆后会自动退出。`r`n请稍候，最长等待约 90 秒。"
  $script:quitForm.Controls.Add($script:quitLabel)
  $script:quitForm.Show()
  [System.Windows.Forms.Application]::DoEvents()
  Stop-All
  $script:quitForm.Close()
  $script:quitForm.Dispose()
  $notify.Visible = $false
  [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($itemQuit) | Out-Null

$notify.ContextMenuStrip = $menu

# 菜单展开/收起时维护 readerMenuOpen：后台扫描结果回来时若菜单正开着，只记脏标记，
# 不在用户悬停时重建下拉项（那正是「鼠标移上去卡住」的来源）。
$menu.add_Opening({
  Update-OnlinePowerRequest
  Update-OnlineLidKeep
  Update-OnlineMenu
  if ($script:readerMenuDirty) { $script:readerMenuDirty = $false; Update-ReaderBrowserMenu }
})
$menu.add_Opened({ $script:readerMenuOpen = $true })
$menu.add_Closed({
  $script:readerMenuOpen = $false
  if ($script:readerMenuDirty) { $script:readerMenuDirty = $false; Update-ReaderBrowserMenu }
})

# 双击托盘图标 = 打开 CoRead 阅读器（推荐的那个动作）。
# 2026-10 改：以前双击是打开微信读书；现在最顺手的动作落在 CoRead 自己的阅读器上。
# 拿不到扩展 ID 时 Open-Reader 会弹窗说明怎么让它可用，不会静默失败。
$notify.add_DoubleClick({ if ($script:quitting) { $script:quitForm.Activate() } else { Open-Reader } })

# ── 状态刷新 + 崩溃自愈 ─────────────────────────────────────────────
$script:lastRestart = @{}
$script:quitting = $false
Update-OnlinePowerRequest
Update-OnlineLidKeep
Update-OnlineMenu
# 首次状态刷新还没发生（气泡要等**看过事实**再说话，见 tick 末尾那段注释）
$script:firstTick = $true
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
  # 慢查询一律交给后台任务；这个定时器只负责「发起」和「不重复发起」，本身不做等待。
  if ($script:quitting) { return }
  Update-OnlinePowerRequest
  Update-OnlineLidKeep
  Update-OnlineMenu
  Start-StatusCheck
})
$timer.Start()
$jobTimer = New-Object System.Windows.Forms.Timer
$jobTimer.Interval = 100
$jobTimer.add_Tick({
  Receive-TrayJobs
  # 另一个启动尝试发来的“已在运行”提示：用托盘气泡回答，不另开窗口（气泡会自己消失）。
  if ($script:notifyEvent) {
    try {
      if ($script:notifyEvent.WaitOne(0)) {
        $notify.BalloonTipTitle = 'CoRead 已经在运行'
        $notify.BalloonTipText = '图标在屏幕右下角。双击打开阅读器，右键可退出。'
        $notify.ShowBalloonTip(6000)
      }
    } catch {}
  }
})
$jobTimer.Start()

# 首启气泡已经挪进状态轮询的**第一次**刷新里（2026-11 改，理由见 tick 里那段注释）。
# 这里刻意不留无条件的气泡：启动那一刻就说"已启动"，等于在事实之前替用户下结论 ——
# 那正是"启动后托盘显示未运行"这条报告里最误导人的一环。
# 气泡仍是"该去哪儿读书"这句话唯一的落点（菜单要右键才看见），内容没丢，只是等到看清楚了再说。

# ── 主循环 ──────────────────────────────────────────────────────────
try { [System.Windows.Forms.Application]::Run() }
finally {
  Release-OnlinePowerRequest
  Restore-OnlineLidIfNeeded
  $jobTimer.Stop()
  $jobTimer.Dispose()
  foreach ($job in @($script:trayJobs.Values)) {
    # 不在界面上等待后台结束；进程退出会回收未完成的查询。
    $null = $job.ps.BeginStop($null, $null)
  }
}
