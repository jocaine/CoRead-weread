# CoRead 托盘「检查更新」（2026-12）
#
# 干什么：由托盘菜单「检查更新」启动，在一个独立进程里完成：
#   1) 取 releases/extensions/<本包扩展版本>.json 与同名 .sig（与扩展用的是同一份配套清单），用随包的发布公钥验签
#   2) 与当前 internal\receiver\package.json 里的版本号比较；不比现在新就直接说“已是最新版本”
#   3) 有新版本：弹一次确认，下载 CoRead-<版本>-portable.zip 到临时目录，核对清单里的大小与 SHA-256
#   4) 把下载好的 zip 交给包根既有的 Update-CoRead.cmd（停机 → 再验签 → 替换程序文件 → 重启）
#
# 为什么是独立进程、要自己的窗口：下载 340 MB 可能几十秒到几分钟，不能占住托盘界面；
#   而且更新器会把托盘和 agent 一起停掉，这段逻辑如果写在托盘进程里会随更新一起被杀。
#
# 为什么下载前还要验配套清单的签名：下载地址来自这份清单，若不验，任何人改了它就能
#   让我们去下一个替换过的 zip。update.ps1 之后还会拿 packages/<版本>.json 再验一遍，但第一道门不能空着。
# 为什么不用 latest.json：那是给只认它的旧版扩展留的；扩展按自己的版本号取配套清单，
#   Windows 程序单独发新版时，老扩展仍只看到自己配套的那一版。托盘照同一份规则走。
#
# 测试/排障用参数：
#   -ReleaseBase <url>   指向本地模拟发布源（正式使用保持默认；验签公钥仍来自本包）
#   -CheckOnly           只检查并打印结果，不下载、不弹窗
#   -Silent              不弹确认框、不建窗口，直接下载并交给 Update-CoRead.cmd（自动化测试用）
#   -DownloadDir <dir>   下载落点（缺省 %TEMP%\coread-selfupdate）

param(
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$ReleaseBase = 'https://coread-real.oss-cn-beijing.aliyuncs.com/releases/',
  [switch]$CheckOnly,
  [switch]$Silent,
  [string]$DownloadDir = ''
)

$ErrorActionPreference = 'Stop'
$script:ui = $null
$script:allowClose = $false
$script:zipPath = ''
$script:logFile = ''
$script:lastLogged = ''

if (-not $Silent) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
}

function Write-UpdateLog([string]$message) {
  if (-not $script:logFile) { return }
  try {
    Add-Content -LiteralPath $script:logFile -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding UTF8
  } catch {}
}

function Set-Status([string]$text, [int]$percent = -1) {
  if ($text -ne $script:lastLogged) {
    $script:lastLogged = $text
    Write-UpdateLog $text
  }
  if ($Silent -or -not $script:ui) { return }
  try {
    $script:ui.label.Text = $text
    if ($percent -ge 0) {
      if ($percent -gt 1000) { $percent = 1000 }
      $script:ui.bar.Value = $percent
    }
    [System.Windows.Forms.Application]::DoEvents()
  } catch {}
}

function Close-UpdateWindow {
  if ($script:ui) {
    try {
      $script:allowClose = $true
      $script:ui.form.Close()
      $script:ui.form.Dispose()
    } catch {}
    $script:ui = $null
  }
}

function Show-Result([string]$text, [string]$icon = 'Information') {
  if ($Silent -or $CheckOnly) { return }
  try {
    [System.Windows.Forms.MessageBox]::Show($text, 'CoRead 更新', 'OK', $icon) | Out-Null
  } catch {}
}

function Fail-Update([string]$message) {
  Write-UpdateLog ('失败：' + $message)
  if ($script:zipPath -and (Test-Path -LiteralPath $script:zipPath)) {
    # 只删自己这轮下出来的文件；失败时别留下半截 zip
    try { Remove-Item -LiteralPath $script:zipPath -Force -EA SilentlyContinue } catch {}
  }
  if ($Silent -or $CheckOnly) {
    [Console]::Error.WriteLine($message)
  } else {
    Close-UpdateWindow
    Show-Result $message 'Warning'
  }
  exit 1
}

function Get-RemoteBytes([string]$Url) {
  # 返回原始字节：验签必须基于服务器给的原始文本，不能先转成对象再序列化。
  $wc = New-Object System.Net.WebClient
  try {
    $wc.Headers.Add('User-Agent', 'CoRead-SelfUpdate')
    return ,$wc.DownloadData($Url)
  } finally { $wc.Dispose() }
}

function Compare-DesktopVersion([string]$left, [string]$right) {
  $a = $left.Split('.')
  $b = $right.Split('.')
  for ($i = 0; $i -lt 3; $i++) {
    $x = [int]$a[$i]
    $y = [int]$b[$i]
    if ($x -lt $y) { return -1 }
    if ($x -gt $y) { return 1 }
  }
  return 0
}

try {
  $root = (Resolve-Path -LiteralPath $Root -EA Stop).Path
  if (-not (Test-Path -LiteralPath (Join-Path $root 'internal\tray.ps1'))) {
    throw "这里不是 CoRead 便携包（找不到 internal\tray.ps1）：$root"
  }
  $logDir = Join-Path $root 'logs'
  if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  $script:logFile = Join-Path $logDir 'self-update.log'

  # 单实例：托盘菜单连点两次只开一个更新窗口（跨进程的具名互斥体，与托盘单实例同一套路）
  $createdNew = $false
  $script:updateMutex = [System.Threading.Mutex]::new($true, 'Local\CoReadSelfUpdate', [ref]$createdNew)
  if (-not $createdNew) {
    if ($Silent -or $CheckOnly) { throw '已经有一个更新检查在进行中。' }
    [System.Windows.Forms.MessageBox]::Show('已经有一个更新窗口在运行了，请看任务栏。', 'CoRead 更新', 'OK', 'Information') | Out-Null
    exit 0
  }

  if (-not $Silent -and -not $CheckOnly) {
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'CoRead 检查更新'
    $form.ClientSize = New-Object System.Drawing.Size(480, 172)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.TopMost = $true
    $label = New-Object System.Windows.Forms.Label
    $label.Location = New-Object System.Drawing.Point(20, 18)
    $label.Size = New-Object System.Drawing.Size(440, 84)
    $label.Text = '正在检查更新…'
    $bar = New-Object System.Windows.Forms.ProgressBar
    $bar.Location = New-Object System.Drawing.Point(20, 108)
    $bar.Size = New-Object System.Drawing.Size(440, 22)
    $bar.Minimum = 0
    $bar.Maximum = 1000
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = '后台运行'
    $btn.Location = New-Object System.Drawing.Point(374, 138)
    $btn.Size = New-Object System.Drawing.Size(86, 26)
    $btn.add_Click({ try { $script:ui.form.Hide() } catch {} })
    $form.Controls.Add($label)
    $form.Controls.Add($bar)
    $form.Controls.Add($btn)
    # 点右上角 X = 先把窗口藏起来；更新流程继续在后台跑完（下载完会弹结果）。
    $form.add_FormClosing({ param($sender, $e) if (-not $script:allowClose) { $e.Cancel = $true; try { $sender.Hide() } catch {} } })
    $script:ui = @{ form = $form; label = $label; bar = $bar; btn = $btn }
    $form.Show()
    [System.Windows.Forms.Application]::DoEvents()
  }

  $versionFile = Join-Path $root 'internal\receiver\package.json'
  if (-not (Test-Path -LiteralPath $versionFile)) { throw '这个文件夹里读不到 Windows 程序版本（缺少 internal\receiver\package.json）。请解压一份完整的新包。' }
  $currentVersion = [string](([IO.File]::ReadAllText($versionFile, [Text.Encoding]::UTF8) | ConvertFrom-Json).version)
  if ($currentVersion -notmatch '^\d+\.\d+\.\d+$') { throw "读不到当前版本号：$currentVersion" }
  Set-Status ("正在检查更新（当前版本 $currentVersion）…")

  # ── 1. 取「当前扩展版本 → 配套 Windows 程序」清单与 .sig：先验签，再解析 ──
  # 不用 latest.json（那是给只认它的旧版扩展留的）：扩展按自己的版本号取配套清单
  # （releases/extensions/<扩展版本>.json），Windows 程序单独发新版时，老扩展仍只看到自己配套的那一版。
  # 托盘这边照同一份规则走，才不会把还没配套的更新装上去。
  $extensionManifest = Join-Path $root 'extension\manifest.json'
  if (-not (Test-Path -LiteralPath $extensionManifest)) { throw '这个文件夹里读不到扩展版本（缺少 extension\manifest.json）。请解压一份完整的新包。' }
  $extensionVersion = [string](([IO.File]::ReadAllText($extensionManifest, [Text.Encoding]::UTF8) | ConvertFrom-Json).version)
  if ($extensionVersion -notmatch '^\d+\.\d+\.\d+$') { throw "读不到扩展版本号：$extensionVersion" }

  $base = $ReleaseBase.TrimEnd('/')
  $manifestUrl = $base + '/extensions/' + $extensionVersion + '.json'
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
  try {
    $manifestBytes = Get-RemoteBytes $manifestUrl
    $sigText = [Text.Encoding]::ASCII.GetString((Get-RemoteBytes ($manifestUrl + '.sig'))).Trim()
  } catch { throw "无法获取发布清单（需要联网，或稍后再试）：$($_.Exception.Message)" }
  # 用本安装目录内置的公钥（而不是脚本所在目录）：测试时脚本从 installer\launcher 跑，安装目录是临时造的。
  $keyFile = Join-Path $root 'internal\release-public-key.xml'
  if (-not (Test-Path -LiteralPath $keyFile)) { throw '缺少内置发布公钥 release-public-key.xml，无法校验更新信息。' }
  $sigOk = $false
  try {
    $rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider
    $rsa.FromXmlString(([IO.File]::ReadAllText($keyFile, [Text.Encoding]::UTF8)))
    $sigBytes = [Convert]::FromBase64String($sigText)
    $halg = [System.Security.Cryptography.CryptoConfig]::MapNameToOID('SHA256')
    $sigOk = $rsa.VerifyData($manifestBytes, $halg, $sigBytes)
    $rsa.Dispose()
  } catch { throw "签名校验过程出错：$($_.Exception.Message)" }
  if (-not $sigOk) { throw '发布清单签名不对：这不是用 CoRead 发布私钥签出的版本，已拒绝。' }
  $manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
  try { $release = $manifestText | ConvertFrom-Json } catch { throw '发布清单不是合法 JSON，已拒绝。' }
  if ([string]$release.extensionVersion -ne $extensionVersion) { throw '配套清单对应的不是当前扩展版本，已拒绝。' }

  # ── 2. 校验清单字段，再和当前版本比较 ─────────────────────────────────
  $desktop = $release.desktop
  if (-not $desktop) { throw '配套清单里没有 Windows 程序信息。' }
  $newVersion = [string]$desktop.version
  if ($newVersion -notmatch '^\d+\.\d+\.\d+$') { throw '发布清单里的版本号不合法。' }
  $expectedFile = 'CoRead-' + $newVersion + '-portable.zip'
  if ([string]$desktop.file -ne $expectedFile) { throw '发布清单里的文件名和版本号对不上。' }
  $expectedSize = [long]$desktop.size
  if ($expectedSize -le 0) { throw '发布清单里的文件大小不对。' }
  $expectedHash = ([string]$desktop.sha256).ToLowerInvariant()
  if ($expectedHash -notmatch '^[0-9a-f]{64}$') { throw '发布清单里的 SHA-256 格式不对。' }
  # 2026-12 增量更新：配套清单的 desktop.delta 若写明「可从当前版本应用」，就只下差量包（小得多）；
  # 否则（老版本没有 delta、或本机版本不是它写的那个基线）照旧下完整便携包。
  $mode = 'full'
  $downloadFile = $expectedFile
  $zipUrl = $base + '/' + $expectedFile
  $delta = $desktop.delta
  if ($delta -and ([string]$delta.from -eq $currentVersion)) {
    $deltaFile = [string]$delta.file
    $deltaHash = ([string]$delta.sha256).ToLowerInvariant()
    $deltaSize = [long]$delta.size
    if ($deltaFile -match '^CoRead-\d+\.\d+\.\d+-delta\.zip$' -and $deltaHash -match '^[0-9a-f]{64}$' -and $deltaSize -gt 0) {
      $mode = 'delta'
      $downloadFile = $deltaFile
      $zipUrl = $base + '/' + $deltaFile
      $expectedSize = $deltaSize
      $expectedHash = $deltaHash
    }
  }

  if ((Compare-DesktopVersion $newVersion $currentVersion) -le 0) {
    Write-UpdateLog "已是最新版本：当前 $currentVersion，发布清单 $newVersion（本机不比清单旧，不更新）"
    if ($CheckOnly) {
      Write-Output "已是最新版本：当前 $currentVersion（发布清单 $newVersion）"
    } else {
      Close-UpdateWindow
      Show-Result ("已是最新版本（$currentVersion）。")
    }
    exit 0
  }
  if ($CheckOnly) {
    Write-Output "发现新版本：$newVersion（当前 $currentVersion）"
    exit 0
  }

  Set-Status ("发现新版本 $newVersion（当前 $currentVersion）。下载完成后会先保存当前对话，再替换程序文件并重启 CoRead。")
  if (-not $Silent) {
    $answer = [System.Windows.Forms.MessageBox]::Show(
      ("发现新版本 $newVersion（当前 $currentVersion）。" + [Environment]::NewLine + [Environment]::NewLine +
       "现在下载并更新吗？更新会先让 CoRead 保存记忆再重启。" + [Environment]::NewLine +
       "你的阅读记录、画像和聊天都在 data 文件夹里，更新不会动它们。"),
      'CoRead 更新', 'YesNo', 'Question')
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) {
      Write-UpdateLog '用户取消更新'
      Close-UpdateWindow
      exit 0
    }
  }

  # ── 3. 下载 zip 到临时目录 ─────────────────────────────────────────────
  $dir = if ($DownloadDir) { $DownloadDir } else { Join-Path $env:TEMP 'coread-selfupdate' }
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $zipPath = Join-Path $dir $downloadFile
  if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
  $script:zipPath = $zipPath

  if ($mode -eq 'delta') { Set-Status ("正在下载 CoRead $newVersion 的差量包（" + [math]::Round($expectedSize / 1MB, 2) + " MB，只含变更文件）…") 0 } else { Set-Status ("正在下载 CoRead $newVersion（" + [math]::Round($expectedSize / 1MB, 1) + " MB）…") 0 }
  $wc = New-Object System.Net.WebClient
  try {
    $wc.Headers.Add('User-Agent', 'CoRead-SelfUpdate')
    $wc.DownloadFileAsync([Uri]$zipUrl, $zipPath)
    $lastPaint = Get-Date
    while ($wc.IsBusy) {
      if (-not $Silent) {
        [System.Windows.Forms.Application]::DoEvents()
        $now = Get-Date
        if (($now - $lastPaint).TotalMilliseconds -ge 250) {
          $lastPaint = $now
          $got = 0
          try { $got = (Get-Item -LiteralPath $zipPath -EA SilentlyContinue).Length } catch {}
          if ($got -gt 0 -and $expectedSize -gt 0) {
            $pct = [int][Math]::Min(1000, [Math]::Floor(($got * 1000.0) / $expectedSize))
            $shown = [Math]::Min($got, $expectedSize)
            Set-Status ("正在下载 CoRead $newVersion：" + [math]::Round($shown / 1MB, 1) + ' / ' + [math]::Round($expectedSize / 1MB, 1) + ' MB') $pct
          }
        }
      }
      Start-Sleep -Milliseconds 80
    }
  } finally { $wc.Dispose() }

  # ── 4. 核对大小与 SHA-256（update.ps1 收到后还会按官方 packages 清单再验一遍）──
  if (-not (Test-Path -LiteralPath $zipPath)) { throw "下载没有完成（网络中断或下载服务器出错），请稍后重试。" }
  $actualSize = (Get-Item -LiteralPath $zipPath).Length
  if ($actualSize -ne $expectedSize) {
    throw "下载的文件大小不对（清单 $expectedSize 字节，实际 $actualSize 字节），可能下载中断了，请重试。"
  }
  Set-Status '正在核对下载文件的 SHA-256 指纹…' 1000
  $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) { throw '下载的文件与官方清单的 SHA-256 不一致，已删除，请稍后重试。' }

  # ── 5. 交给既有更新器（包根 Update-CoRead.cmd）──────────────────────────
  $updater = Join-Path $root 'Update-CoRead.cmd'
  if (-not (Test-Path -LiteralPath $updater)) { throw '这个文件夹里没有 Update-CoRead.cmd，无法自动更新。请手动解压一份完整的新包。' }
  Write-UpdateLog "下载完成并通过校验：$zipPath（$actualHash）"
  Set-Status '下载完成，正在启动更新程序（新窗口会显示替换进度；会先等 CoRead 保存记忆）…' 1000
  if ($mode -eq 'delta') {
    Start-Process -FilePath $updater -ArgumentList ('--delta "' + $zipPath + '"') | Out-Null
  } else {
    Start-Process -FilePath $updater -ArgumentList ('"' + $zipPath + '"') | Out-Null
  }
  # 已交给更新器：它还要用这个 zip，从这里开始即使出错也不能删它
  $script:zipPath = ''
  if (-not $Silent) {
    Start-Sleep -Milliseconds 1200
    Close-UpdateWindow
  }
  exit 0
} catch {
  Fail-Update $_.Exception.Message
}
