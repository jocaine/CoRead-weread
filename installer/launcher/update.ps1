# CoRead 升级脚本（2026-11）
#
# 干什么：把新版本的便携包（zip）装到当前这个程序目录上，并**清掉旧版本留下的文件**。
#
# 为什么需要它：在这之前，升级的唯一做法是"把新 zip 解压覆盖到旧文件夹上"。覆盖有两个
# 治不好的毛病 —— ① 新版本删掉的文件会永远留着；② 新版本不再用的文件（比如 builtin\
# 里的旧回退图谱）**代码可能还在读它**，于是同一个版本号在不同人的机器上表现不一样。
# 谁调用它：包根的 Update-CoRead.cmd（双击，或把 zip 拖到它上面）。那个 .cmd 会先把
# 自己与本脚本复制到 %TEMP% 再启动 —— 因为本脚本要删的目录里就包含它自己。
#
# 设计要点（按"考虑到的方面 → 怎么处理"列）：
#   · 数据永不触碰：data\、logs\ 一个字节都不动，只在不存在的把空目录补出来。
#     打包脚本那边也有闸门保证 zip 里 data\ 是空的，两头对得上。
#   · 先解压校验、后动老文件：顺序不能反 —— 一个下坏了的 zip 不该把用户唯一的程序目录清掉。
#   · 删之前先做占用预检：任何一个要删的文件被占用（最常见是浏览器还开着）就整体中止，
#     绝不进入"删了一半"的状态。
#   · 停机复用包里的 internal\stop.bat：停机哨兵的路径在 paths.js / tray.ps1 / stop.bat
#     三处有约定（AGENTS.md 第 4 条），这里不再写第四份。
#   · 不认识的根目录文件只报告、不删（用户自己放的笔记、快捷方式、下载的 zip）。
#   · 只有本来就开着 CoRead 才在更新后把它拉起来，否则不动。
#
# 用法（一般由 Update-CoRead.cmd 调用）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File update.ps1 -Root <程序目录>
#   powershell ... -File update.ps1 -Root <程序目录> -Zip <新版本 zip>

param(
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$Zip = '',
  # 2026-12 增量更新：-Delta 表示 $Zip 是差量包（CoRead-<版本>-delta.zip，只含相对路径的变更文件），
  # 核对与替换都改走「目标文件清单 files」（signed packages 清单里）；不带 -Delta 就是原来的完整便携包。
  [switch]$Delta,
  # 测试时指向本地模拟发布源；正式使用保持默认（签名仍须由内置公钥验证，换源不能伪造官方包）。
  [string]$ReleaseBase = 'https://coread-real.oss-cn-beijing.aliyuncs.com/releases/'
)

$ErrorActionPreference = 'Stop'
$script:replacementStarted = $false
$startedAt = Get-Date

function Set-UpdateTitle([string]$status) {
  try { $Host.UI.RawUI.WindowTitle = "$status - CoRead 更新" } catch {}
}

function Say($m) { Write-Host $m }
function Step($m) { Write-Host "  $m" }
function Fail($m) {
  Set-UpdateTitle '更新未完成'
  Write-Host "`n=== 更新未完成 ===" -ForegroundColor Red
  Say $m
  if ($script:replacementStarted) {
    Say '程序文件可能只替换了一部分。请重新运行更新，或解压一份完整的新包。'
  } else { Say '尚未替换程序文件。' }
  Say '个人阅读数据不会被更新脚本删除。'
  exit 1
}

trap { Fail ("发生错误：" + $_.Exception.Message) }

function Get-RemoteBytes([string]$Url) {
  # 返回原始字节（验签必须基于服务器给的原始文本，不能先转成对象再序列化）。
  $wc = New-Object System.Net.WebClient
  try {
    $wc.Headers.Add('User-Agent', 'CoRead-Updater')
    return ,$wc.DownloadData($Url)
  } finally { $wc.Dispose() }
}

Set-UpdateTitle '正在更新'

# 程序自己占的格与文件（更新时整体替换）。判断依据 = 打包白名单，不是猜：
#   <包根>\internal\   node.exe / tray.ps1 / stop.bat / instructions-zh.txt / agent\ / receiver\
#   <包根>\extension\  浏览器插件
#   <包根>\assets\     图标等
#   <包根>\builtin\    内置回退图谱（现在必须为空，见打包脚本第 3 步注释）
# 另外三个根文件也归程序：入口、说明、以及本升级脚本的入口。
$PROG_DIRS = @('internal', 'extension', 'assets', 'builtin')
$PROG_ROOT_FILES = @('Start-CoRead.vbs', 'README-FIRST.txt', 'Update-CoRead.cmd')
# 老版本用过、现在没有的根文件：一并清掉（不清的话用户会看到好几个入口，不知道该点哪个）
$OBSOLETE_ROOT_FILES = @('01-START-CoRead.bat', 'unblock.bat')

Write-Host "`n=== CoRead 升级 ===" -ForegroundColor Cyan

# ── 1. 校验目标目录确实是一个 CoRead 包 ──────────────────────────────
if (-not (Test-Path -LiteralPath $Root)) { Fail "找不到这个目录：$Root" }
$root = (Resolve-Path -LiteralPath $Root).Path
if (-not (Test-Path -LiteralPath (Join-Path $root 'internal\tray.ps1'))) {
  Fail "这里不像是 CoRead 便携包（找不到 internal\tray.ps1）：`n  $root`n  请把本脚本和它所在的文件夹对应上，或直接解压一份新包。"
}
if ($root -like 'C:\Program Files*' -or $root -like 'C:\Program Files (x86)*') {
  Fail "程序装在 Program Files 下：替换文件需要管理员权限，中途失败会留下半新半旧的状态。`n  请把 CoRead 解压到普通文件夹（比如 D:\CoRead）再升级。"
}
Say "程序目录：$root"

function Get-PkgVersion([string]$dir) {
  # 旧便携包从扩展清单取版本；两种文件都显式按 UTF-8 读。
  $versionFile = Join-Path $dir 'internal\receiver\package.json'
  $legacyFile = Join-Path $dir 'extension\manifest.json'
  try {
    if (Test-Path -LiteralPath $versionFile) {
      $desktop = [IO.File]::ReadAllText($versionFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
      if ($desktop.version) { return [string]$desktop.version }
    }
    $legacy = [IO.File]::ReadAllText($legacyFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    return [string]$legacy.version
  } catch { return '' }
}
$curVer = Get-PkgVersion $root

# ── 2. 拿到新版本的 zip ───────────────────────────────────────────────
if (-not $Zip) {
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  $dlg = New-Object System.Windows.Forms.OpenFileDialog
  $dlg.Title = '选择新版本的 CoRead 便携包（zip）'
  $dlg.Filter = 'CoRead 便携包 (*.zip)|*.zip|所有文件 (*.*)|*.*'
  $dlg.CheckFileExists = $true
  if ($dlg.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { Set-UpdateTitle '已取消更新'; Say '更新已取消，未替换程序文件。'; exit 0 }
  $Zip = $dlg.FileName
}
if (-not (Test-Path -LiteralPath $Zip)) { Fail "找不到这个文件：$Zip" }
$Zip = (Resolve-Path -LiteralPath $Zip).Path
Say "新版本包：$Zip"
if ($curVer) { Say "当前版本：$curVer" }

# ── 2.5 先验官方签名，再核对更新包指纹（在解压、停机之前）────────────────
# 信任链：更新器内置公钥 → 验证官方清单签名 → 清单里的 SHA-256/大小 → 核对这个 zip。
# 任何一步不过就 Fail：不动旧程序、不解压、不执行包里的任何东西。
Say "`n[校验] 正在核对更新包签名与 SHA-256…"
$leafName = Split-Path $Zip -Leaf
if ($Delta) {
  $nameMatch = [regex]::Match($leafName, '^CoRead-(\d+\.\d+\.\d+)-delta\.zip$')
  if (-not $nameMatch.Success) { Fail "差量包文件名不是官方格式（CoRead-<版本>-delta.zip）：$leafName" }
} else {
  $nameMatch = [regex]::Match($leafName, '^CoRead-(\d+\.\d+\.\d+)-portable\.zip$')
  if (-not $nameMatch.Success) { Fail "更新包文件名不是官方格式（CoRead-<版本>-portable.zip）：$leafName" }
}
$pkgVersion = $nameMatch.Groups[1].Value
$manifestUrl = $ReleaseBase.TrimEnd('/') + '/packages/' + $pkgVersion + '.json'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
try {
  $manifestBytes = Get-RemoteBytes $manifestUrl
  $sigText = [Text.Encoding]::ASCII.GetString((Get-RemoteBytes ($manifestUrl + '.sig'))).Trim()
} catch { Fail "无法获取官方发布清单或签名（需要联网）：$($_.Exception.Message)" }
$keyFile = Join-Path $PSScriptRoot 'release-public-key.xml'
if (-not (Test-Path -LiteralPath $keyFile)) { Fail '更新器缺少内置发布公钥 release-public-key.xml，无法校验更新包。' }
try {
  $rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider
  $rsa.FromXmlString(([IO.File]::ReadAllText($keyFile, [Text.Encoding]::UTF8)))
  $sigBytes = [Convert]::FromBase64String($sigText)
  $halg = [System.Security.Cryptography.CryptoConfig]::MapNameToOID('SHA256')
  $sigOk = $rsa.VerifyData($manifestBytes, $halg, $sigBytes)
  $rsa.Dispose()
} catch { Fail "签名校验过程出错：$($_.Exception.Message)" }
if (-not $sigOk) { Fail "更新包清单签名不对：这不是用 CoRead 发布私钥签出的版本，已拒绝更新。`n  请从官方渠道重新下载。" }
$manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
try { $manifest = $manifestText | ConvertFrom-Json } catch { Fail '官方发布清单不是合法 JSON，已拒绝更新。' }

# 目标文件清单（只在差量模式用）：files 把「相对路径 → 目标 sha256/size」列全，签在同一个 packages 清单里。
$targetFiles = @{}
if (-not $Delta -and $manifest.files) { foreach ($prop in $manifest.files.PSObject.Properties) { $targetFiles[$prop.Name] = $prop.Value } }
if ($Delta) {
  if (-not $manifest.delta) { Fail '这份发布清单没有差量更新信息，不能用差量包。请改下完整便携包。' }
  if ([string]$manifest.delta.file -ne $leafName) { Fail '发布清单里的差量包文件名与手头这个对不上，已拒绝更新。' }
  if ([string]$manifest.delta.from -ne $curVer) { Fail "这个差量包只能从 $($manifest.delta.from) 升上来（当前是 $curVer），请改下完整便携包。" }
  if (-not $manifest.files) { Fail '发布清单缺少目标文件清单（files），不能用差量包。' }
  foreach ($prop in $manifest.files.PSObject.Properties) { $targetFiles[$prop.Name] = $prop.Value }
  if ($targetFiles.Count -eq 0) { Fail '发布清单的目标文件清单是空的，不能用差量包。' }
  $expectedHash = ([string]$manifest.delta.sha256).ToLowerInvariant()
  if ($expectedHash -notmatch '^[0-9a-f]{64}$') { Fail '差量包清单里的 SHA-256 格式不对，已拒绝更新。' }
  $actualSize = (Get-Item -LiteralPath $Zip).Length
  if ([long]$manifest.delta.size -ne [long]$actualSize) { Fail "差量包大小与官方清单对不上（清单 $($manifest.delta.size) 字节，实际 $actualSize 字节），可能没下完或被替换，已拒绝更新。" }
  $actualHash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) { Fail "差量包 SHA-256 与官方清单不一致，已拒绝更新。`n  清单：$expectedHash`n  实际：$actualHash`n  请重新下载更新。" }
} else {
  if ([string]$manifest.version -ne $pkgVersion -or [string]$manifest.file -ne $leafName) { Fail '发布清单里的版本/文件名与更新包对不上，已拒绝更新。' }
  $expectedHash = ([string]$manifest.sha256).ToLowerInvariant()
  if ($expectedHash -notmatch '^[0-9a-f]{64}$') { Fail '发布清单里的 SHA-256 格式不对，已拒绝更新。' }
  $actualSize = (Get-Item -LiteralPath $Zip).Length
  if ($null -ne $manifest.size -and [long]$manifest.size -ne [long]$actualSize) { Fail "更新包大小与官方清单对不上（清单 $($manifest.size) 字节，实际 $actualSize 字节），可能没下完或被替换，已拒绝更新。" }
  $actualHash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) { Fail "更新包 SHA-256 与官方清单不一致，已拒绝更新。`n  清单：$expectedHash`n  实际：$actualHash`n  请从官方渠道重新下载。" }
}
Say ("签名有效，SHA-256 与官方清单一致：" + $actualHash + $(if ($Delta) { '（差量包）' } else { '' }))


# ── 3. 解压到临时目录（先解压、先校验，之后才动老文件）────────────────
# 顺序很重要：半个下坏的 zip 不该把用户唯一的程序目录清掉。
Say "`n[1/6] 正在解压并检查更新包，请稍候…"
$tmp = Join-Path $env:TEMP ('coread-update-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
try {
  $archive = [System.IO.Compression.ZipFile]::OpenRead($Zip)
  # zip-slip 防护：条目名不许带 .. 或绝对路径（.NET Framework 的 ExtractToDirectory 不查这个）
  foreach ($e in $archive.Entries) {
    if ($e.FullName -match '\.\.' -or [System.IO.Path]::IsPathRooted($e.FullName)) {
      $bad = $e.FullName; $archive.Dispose(); Fail "这个 zip 里有可疑路径，已中止：$bad"
    }
  }
  $archive.Dispose()
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $tmp)
} catch {
  Fail "解压失败：$($_.Exception.Message)`n  如果文件是刚下载的，可能是没下完，重新下一遍再试。"
}
Step "已解压到临时目录"

$pkgRoot = $tmp
if ($Delta) {
  # 差量包：条目就是相对安装目录的路径（internal\...、extension\...、根文件），没有顶层 CoRead-<版本>\ 文件夹。
  # 只接受目标清单（files）里列出的文件；多出来的东西直接拒绝。
  foreach ($f in @(Get-ChildItem -LiteralPath $tmp -Recurse -File -Force -EA SilentlyContinue)) {
    $rel = $f.FullName.Substring($tmp.Length + 1).Replace('\', '/')
    if (-not $targetFiles.ContainsKey($rel)) { Fail "差量包里有目标文件清单之外的文件，已拒绝更新：$rel" }
  }
  $newVer = [string]$manifest.version
  if (-not $newVer) { Fail '发布清单里读不到目标版本号，中止。' }
} else {
  # 2026-12 起便携包 zip 里多了一层顶层文件夹 CoRead-<版本>\（用户解压时得到一个文件夹，而不是散落一桌的文件）。
  # 这里同时认两种形状：新包 = $tmp\CoRead-<版本>\internal\...；2.0.6 及更早的老包 = $tmp\internal\...。
  # 找到真正的「包根」后，后面所有源文件路径都从 $pkgRoot 取；$tmp 只负责解压与收尾清理。
  if (-not (Test-Path -LiteralPath (Join-Path $pkgRoot 'internal\tray.ps1'))) {
    $topDirs = @(Get-ChildItem -LiteralPath $tmp -Directory -Force -EA SilentlyContinue)
    if ($topDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $topDirs[0].FullName 'internal\tray.ps1'))) { $pkgRoot = $topDirs[0].FullName }
  }
  # ── 4. 校验解压结果像个 CoRead 包，并读出新版本号 ─────────────────────
  foreach ($need in @('internal\tray.ps1', 'extension\manifest.json', 'Start-CoRead.vbs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $pkgRoot $need))) {
      Fail "这个 zip 不像是 CoRead 便携包（缺少 $need）。`n  请确认下载的是 CoRead-<版本>-portable.zip。"
    }
  }
  $newVer = Get-PkgVersion $pkgRoot
  if (-not $newVer) { Fail "新包里读不到版本号，中止。" }
}
Say "新版本：$newVer"
if ($curVer -and $newVer -eq $curVer) { Say "  （和当前版本号一样：这会是一次同版本覆盖）" }
if ($curVer -and ([version]($newVer + '.0') -lt [version]($curVer + '.0'))) {
  Say "  ⚠️ 新包版本比当前低，这是降级。要继续就继续，出问题可用旧包再升回来。"
}

function Get-ContentHash([string]$file) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = $null
  try {
    $stream = [System.IO.File]::OpenRead($file)
    return [BitConverter]::ToString($sha.ComputeHash($stream))
  } finally {
    if ($stream) { $stream.Dispose() }
    $sha.Dispose()
  }
}

# 完整包仍带一份扩展供首次安装。已安装的目录逐个文件相同时，保留原目录，
# 让浏览器可以继续读它。同版本也可能缺文件或损坏，所以不能只看版本号。
function Test-SameExtension([string]$source, [string]$installed) {
  if (-not (Test-Path -LiteralPath $installed -PathType Container)) { return $false }
  try {
    $expected = @(Get-ChildItem -LiteralPath $source -Recurse -File -Force)
    $local = @(Get-ChildItem -LiteralPath $installed -Recurse -File -Force)
    if (-not $expected.Count -or $local.Count -ne $expected.Count) { return $false }
    foreach ($file in $expected) {
      $dest = Join-Path $installed $file.FullName.Substring($source.Length + 1)
      if (-not (Test-Path -LiteralPath $dest -PathType Leaf)) { return $false }
      if ((Get-ContentHash $file.FullName) -ne (Get-ContentHash $dest)) { return $false }
    }
    return $true
  } catch { return $false }
}

$replaceDirs = $PROG_DIRS
$extensionChanged = $false
if (-not $Delta) {
  $extensionChanged = -not (Test-SameExtension (Join-Path $pkgRoot 'extension') (Join-Path $root 'extension'))
  if (-not $extensionChanged) {
    $replaceDirs = @($PROG_DIRS | Where-Object { $_ -ne 'extension' })
    Step '浏览器扩展文件一致，保留现有目录'
  }
}

# ── 5. 停机：复用包里的 stop.bat（不自己再写一份停机哨兵路径）──────────
function Test-CoReadRunning([string]$r) {
  $hits = 0
  try {
    # 后台训练使用随包 Python。即使 agent 已退出，也必须等其子进程释放训练运行组件。
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='python.exe' OR Name='pythonw.exe'" -EA SilentlyContinue)) {
      $exe = $null
      try { $exe = $p.ExecutablePath } catch {}
      if ($exe -and $exe.StartsWith($r.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { $hits++ }
    }
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -EA SilentlyContinue)) {
      $cl = $null
      try { $cl = $p.CommandLine } catch {}
      if ($cl -and $cl -like '*tray.ps1*' -and $cl -like "*$r*") { $hits++ }
    }
  } catch {}
  return ($hits -gt 0)
}

Say "`n[2/6] 检查 CoRead 是否需要关闭…"
$wasRunning = Test-CoReadRunning $root
if ($wasRunning) {
  Say 'CoRead 正在运行，先让它停下来（会先把记忆存好）…'
  $stopBat = Join-Path $root 'internal\stop.bat'
  if (Test-Path -LiteralPath $stopBat) {
    $p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$stopBat`"" -WindowStyle Hidden -PassThru
    $p.WaitForExit(150000) | Out-Null
  }
  # 再等一小会儿：stop.bat 杀掉进程后，文件句柄不一定立刻释放
  for ($i = 0; $i -lt 20; $i++) { if (-not (Test-CoReadRunning $root)) { break }; Start-Sleep -Milliseconds 500 }
  if (Test-CoReadRunning $root) {
    Fail "还有 CoRead 或本地训练进程占着这些文件，没法替换。`n  请等待训练结束，右键托盘图标退出（或用 internal\stop.bat），然后重新跑一遍。"
  }
  Step '已停机'
} else {
  Step 'CoRead 没在运行，跳过停机'
}

# ── 6. 占用预检：任何一个要删的文件被占用，就在**动手之前**中止 ────────
# 不这么做的话，可能出现"internal 删了一半、extension 删不掉"的半残状态。
# 最常见的占用者：浏览器还开着（它会盯着 unpacked 插件的目录）。
Say "`n[3/6] 检查程序文件是否被占用…"
$toRemove = New-Object System.Collections.Generic.List[string]
if ($Delta) {
  # 差量模式只动真的会变的文件：要覆盖的目标 + 本地比新清单多出来（会被删掉）的旧程序文件
  foreach ($f in @(Get-ChildItem -LiteralPath $tmp -Recurse -File -Force -EA SilentlyContinue)) {
    $rel = $f.FullName.Substring($tmp.Length + 1).Replace('\', '/')
    if ($rel -like 'extension/*') { $extensionChanged = $true }
    $dstFull = Join-Path $root ($rel.Replace('/', '\'))
    if (Test-Path -LiteralPath $dstFull) { $toRemove.Add($dstFull) }
  }
  foreach ($d in $replaceDirs) {
    $full = Join-Path $root $d
    if (-not (Test-Path -LiteralPath $full)) { continue }
    foreach ($f in @(Get-ChildItem -LiteralPath $full -Recurse -File -Force -EA SilentlyContinue)) {
      $rel = $f.FullName.Substring($root.Length + 1).Replace('\', '/')
      if (-not $targetFiles.ContainsKey($rel)) {
        $toRemove.Add($f.FullName)
        if ($d -eq 'extension') { $extensionChanged = $true }
      }
    }
  }
  foreach ($f in ($PROG_ROOT_FILES + $OBSOLETE_ROOT_FILES)) {
    $full = Join-Path $root $f
    if (-not (Test-Path -LiteralPath $full)) { continue }
    if (-not $targetFiles.ContainsKey($f)) { $toRemove.Add($full) }
  }
  $toRemove = @($toRemove | Sort-Object -Unique)
} else {
  foreach ($d in $replaceDirs) {
    $full = Join-Path $root $d
    if (Test-Path -LiteralPath $full) {
      foreach ($f in @(Get-ChildItem -LiteralPath $full -Recurse -File -Force -EA SilentlyContinue)) { $toRemove.Add($f.FullName) }
    }
  }
  foreach ($f in ($PROG_ROOT_FILES + $OBSOLETE_ROOT_FILES)) {
    $full = Join-Path $root $f
    if (Test-Path -LiteralPath $full) { $toRemove.Add($full) }
  }
}
$locked = @()
foreach ($f in $toRemove) {
  try {
    $h = [System.IO.File]::Open($f, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    $h.Close()
  } catch { $locked += $f }
}
if ($locked.Count) {
  Write-Host "`n[错误] 有 $($locked.Count) 个文件正被占用，已中止（什么都没删）：" -ForegroundColor Red
  $locked | Select-Object -First 6 | ForEach-Object { Write-Host "   $_" }
  if ($locked.Count -gt 6) { Write-Host "   …另有 $($locked.Count - 6) 个" }
  if ($extensionChanged) { Step '如果浏览器正在使用随包扩展，请先关闭浏览器。' }
  Fail '请关闭占用上述文件的程序后重试。'
}
Step "待替换 $($toRemove.Count) 个文件，没有占用"

function Invoke-Robocopy([string]$Src, [string]$Dst) {
  # 大批量文件复制用 robocopy（比 PowerShell 的 Copy-Item 逐文件走 provider 快很多）；退出码 0–7 都算成功，≥8 才是失败
  if (-not (Test-Path -LiteralPath $Src)) { return }
  $null = & robocopy $Src $Dst /E /NFL /NDL /NJH /NJS /NP /MT:8
  if ($LASTEXITCODE -ge 8) { throw "robocopy 复制失败（退出码 $LASTEXITCODE）：$Src → $Dst" }
}

# ── 7. 替换：程序那几格整体换掉，data\ 与 logs\ 只补不覆盖 ────────────
Say "`n[4/6] 正在替换程序文件…"
$script:replacementStarted = $true
if ($Delta) {
  # 差量：先删掉本次要覆盖/淘汰的旧文件，再把差量包里的文件按相对路径盖进去。
  foreach ($f in @($toRemove)) { if (Test-Path -LiteralPath $f -PathType Leaf) { Remove-Item -LiteralPath $f -Force -EA SilentlyContinue } }
  # 差量树本身就是「相对路径 → 文件」，直接整树合并过去（robocopy 比逐文件 Copy-Item 快得多）
  Invoke-Robocopy $tmp $root
} else {
  foreach ($d in $replaceDirs) {
    $full = Join-Path $root $d
    if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force }
  }
  foreach ($f in ($PROG_ROOT_FILES + $OBSOLETE_ROOT_FILES)) {
    $full = Join-Path $root $f
    if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Force }
  }
  foreach ($d in $replaceDirs) {
    $src = Join-Path $pkgRoot $d
    $dst = Join-Path $root $d
    if (Test-Path -LiteralPath $src) { Invoke-Robocopy $src $dst }
    else { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  }
  foreach ($f in $PROG_ROOT_FILES) {
    $src = Join-Path $pkgRoot $f
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $root $f) -Force }
  }
}
# 用户数据：只在不存在的补空壳，绝不往里写、绝不删
$dataSrc = Join-Path $pkgRoot 'data'
if (-not (Test-Path -LiteralPath (Join-Path $root 'data'))) {
  New-Item -ItemType Directory -Path (Join-Path $root 'data') -Force | Out-Null
  if (Test-Path -LiteralPath (Join-Path $dataSrc 'README.txt')) {
    Copy-Item -LiteralPath (Join-Path $dataSrc 'README.txt') -Destination (Join-Path $root 'data\README.txt') -Force
  }
}
foreach ($d in @('config', 'profile', 'sessions', 'reading', 'runtime', 'toolbox')) {
  $p = Join-Path $root "data\$d"
  if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'logs'))) {
  New-Item -ItemType Directory -Path (Join-Path $root 'logs') -Force | Out-Null
}
Step '程序文件已替换'

# ── 8. 复核：新包里的文件是不是都落地了，版本号对不对 ──────────────────
Say "`n[5/6] 核对安装文件是否与更新包一致…"
if ($Delta) {
  # 差量模式只核对这次真正覆盖/新增的文件（其余没动的文件不再重新哈希 —— 这是 2.0.12 提速的关键）
  $verifyList = New-Object System.Collections.Generic.List[string]
  foreach ($f in @(Get-ChildItem -LiteralPath $tmp -Recurse -File -Force -EA SilentlyContinue)) { $verifyList.Add($f.FullName.Substring($tmp.Length + 1).Replace('\', '/')) }
} else {
  $packageFiles = New-Object System.Collections.Generic.List[string]
  foreach ($d in $PROG_DIRS) {
    $src = Join-Path $pkgRoot $d
    if (-not (Test-Path -LiteralPath $src)) { continue }
    foreach ($f in @(Get-ChildItem -LiteralPath $src -Recurse -File -Force)) {
      $packageFiles.Add($f.FullName.Substring($pkgRoot.Length + 1))
    }
  }
  foreach ($f in $PROG_ROOT_FILES) {
    if (Test-Path -LiteralPath (Join-Path $pkgRoot $f)) { $packageFiles.Add($f) }
  }
  $verifyList = $packageFiles
}
$badFiles = @()
$verifiedCount = 0
foreach ($rel in $verifyList) {
  $relWin = ([string]$rel).Replace('/', '\')
  $dst = Join-Path $root $relWin
  if (-not (Test-Path -LiteralPath $dst -PathType Leaf)) { $badFiles += $rel; continue }
  # 比较文件内容，不能只看文件存在或版本号；同版本覆盖也能明确确认安装结果。
  $want = ''
  if ($targetFiles.ContainsKey($rel)) { $want = ([string]$targetFiles[$rel].sha256).ToLowerInvariant() }
  if ($Delta -or $want) {
    # 有发布清单 files 时只算一次「目标文件」哈希，跟清单里的 sha256 比（不再源+目标各算一遍）
    if (((Get-ContentHash $dst).Replace('-', '').ToLowerInvariant()) -ne $want) {
      $badFiles += $rel
    } else { $verifiedCount++ }
  } else {
    if ((Get-ContentHash (Join-Path $pkgRoot $rel)) -ne (Get-ContentHash $dst)) {
      $badFiles += $rel
    } else { $verifiedCount++ }
  }
  if (($verifiedCount % 100) -eq 0) { Step "已核对 $verifiedCount / $($verifyList.Count) 个程序文件…" }
}
if ($badFiles.Count) {
  $badFiles | Select-Object -First 8 | ForEach-Object { Say "  文件不一致或缺失：$_" }
  Fail "有 $($badFiles.Count) 个程序文件未通过核对，这次更新不算成功。"
}
Step "核对通过：$verifiedCount 个程序文件与更新包内容一致"
$afterVer = Get-PkgVersion $root
if ($afterVer -ne $newVer) {
  Fail "更新后版本号对不上（期望 $newVer，实际 '$afterVer'）。请重新解压一份完整的新包。"
}

# ── 9. 报告 ───────────────────────────────────────────────────────────
Say "`n[6/6] 文件核对通过，正在记录结果并处理重新启动…"

# 根目录里"不是程序的文件"只报告不动：可能是用户自己的笔记、快捷方式、下载的 zip
$known = @($PROG_DIRS + $PROG_ROOT_FILES + $OBSOLETE_ROOT_FILES + @('data', 'logs'))
$others = @(Get-ChildItem -LiteralPath $root -Force -EA SilentlyContinue | Where-Object { $known -notcontains $_.Name })
if ($others.Count) {
  Write-Host ''
  Say '这些不是程序的文件，我没有动它们：'
  $others | Select-Object -First 8 | ForEach-Object { Say "  · $($_.Name)" }
  if ($others.Count -gt 8) { Say "  · …另有 $($others.Count - 8) 项" }
}

Write-Host ''

# 日志（logs\ 是我们的目录，但只追加、不覆盖别的东西）
try {
  $completedAt = Get-Date
  $line = "{0}  update {1} -> {2}  zip={3}  verified={4}" -f ($completedAt.ToString('yyyy-MM-dd HH:mm:ss')), $curVer, $afterVer, (Split-Path $Zip -Leaf), $verifiedCount
  Add-Content -LiteralPath (Join-Path $root 'logs\update.log') -Value $line -Encoding UTF8
} catch {}

# 之前开着的话，把它拉起来（之前没开就不擅自启动）
$restartStatus = '更新前未运行；需要使用时双击 Start-CoRead.vbs。'
if ($wasRunning) {
  $vbs = Join-Path $root 'Start-CoRead.vbs'
  if (Test-Path -LiteralPath $vbs) {
    Say ''
    Say 'CoRead 刚才是开着的，正在重新启动…'
    try {
      Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbs`"" -WindowStyle Hidden | Out-Null
      $restartStatus = '已发出重新启动请求，请查看托盘图标；未出现时双击 Start-CoRead.vbs。'
    } catch { $restartStatus = '文件已更新，但自动启动失败。请双击 Start-CoRead.vbs 启动。' }
  }
}

# 清理临时目录（失败时上面的分支已经 exit，会留着现场便于排查）
try { Remove-Item -LiteralPath $tmp -Recurse -Force -EA SilentlyContinue } catch {}
$completedAt = Get-Date
$elapsedSeconds = [Math]::Round(($completedAt - $startedAt).TotalSeconds)
Set-UpdateTitle "更新完成 $afterVer"
Write-Host "`n========================================" -ForegroundColor Green
if ($curVer -eq $afterVer) {
  Write-Host '  同版本重新安装完成' -ForegroundColor Green
  Say "版本号仍为 $afterVer；程序文件已重新替换并核对，不是跳过了更新。"
} else {
  Write-Host '  更新完成' -ForegroundColor Green
  Say "已更新：$($curVer) → $afterVer"
}
Say "当前已安装版本：$afterVer"
Say "完成时间：$($completedAt.ToString('yyyy-MM-dd HH:mm:ss'))（用时 $elapsedSeconds 秒）"
Say "校验结果：$verifiedCount 个程序文件与所选更新包一致"
Say "安装目录：$root"
Say '个人数据：已保留（阅读记录、聊天、画像与个人模型不参与替换）'
Say "CoRead 启动：$restartStatus"
Write-Host '========================================' -ForegroundColor Green
if ($extensionChanged) {
  Say '随包的浏览器扩展已更新。从商店安装的扩展由商店更新。'
  Say '如果手动加载了本目录里的扩展，请到浏览器的「扩展程序」页点 CoRead 的「重新加载」。'
  Say '然后重新打开阅读器，并刷新原先开着的微信读书等页面。'
} else {
  Say '浏览器扩展未改动，无需重新加载。'
}
Say "`n核对完结果后，可按任意键关闭窗口。"
exit 0
