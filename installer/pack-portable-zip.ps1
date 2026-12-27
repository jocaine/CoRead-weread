# 生成免安装的便携包（zip）——**当前唯一的分发包形态**
#
# 曾经还有一个走 Inno Setup 的 .exe 安装包（pack-portable.ps1 + co-read.iss + build-installer.bat），
# 2026-10-06 连同那几个脚本一起删掉了：未数字签名被火绒 HIPS 拦，且它省下的只是
# "解压 + 双击"两步（装插件无论如何都得用户手动做）。原因与当年的踩坑记录见
# distribution-design.md §6.5；需要恢复就从 git 历史取（删前最后提交 498d8f5）。
#
# 这个脚本产出一个"解压即用"的 zip：用户自己解压，程序不碰 %TEMP%、不写注册表，
# 被安全软件拦的概率低得多。
#
# 用法（在仓库根目录）：
#   powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1
#
# 产物：installer\build\out\CoRead-<版本>-portable.zip
#
# 测试包（不升版本号、不发版，扩展取当前工作区，可包含未提交改动）：
#   powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1 -Test
# 产物：installer\build\test\CoRead-<版本>-test-<YYYYMMDD-HHmmss>.zip（按打包时间自动命名）

param(
  [string]$StageDir = (Join-Path $PSScriptRoot 'build\portable'),
  [string]$OutDir   = (Join-Path $PSScriptRoot 'build\out'),
  [string]$NodeVersion = 'v24.15.0',
  [string]$NodeDir = '',
  # 是否生成 desktop.ini 中文显示名。
  # 默认关闭：实测 zip 解压会丢掉文件夹属性，desktop.ini 因此不被读取，
  # 显示名不生效；更糟的是属性丢失后它会从"隐藏"变成"可见"，用户解压完
  # 会看到一堆莫名其妙的 desktop.ini，比不加更乱。
  # 只有换成自解压包（能跑"解压后脚本"补属性）时才该打开这个开关。
  # 打测试包：不升版本号、不产出商店包、不改任何发行记录；扩展直接取当前工作区的 extension\，
  # 产物单独放在 installer\build\test\ 下，名字带 -test，正式更新器不会把它当成官方更新包。
  [switch]$Test,
  [switch]$WriteFolderLabels
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

# 测试包默认用单独的暂存目录和输出目录，避免覆盖正式包（也可以显式传 -StageDir / -OutDir 覆盖）。
if ($Test) {
  if (-not $PSBoundParameters.ContainsKey('StageDir')) { $StageDir = Join-Path $PSScriptRoot 'build\portable-test' }
  if (-not $PSBoundParameters.ContainsKey('OutDir'))   { $OutDir   = Join-Path $PSScriptRoot 'build\test' }
}

function Write-Step($m) { Write-Host "  $m" }
function Fail($m) { Write-Host "[错误] $m" -ForegroundColor Red; exit 1 }

if ($Test) { Write-Host "`n=== CoRead 测试包（不升版本号、不发版）===" -ForegroundColor Yellow }
else { Write-Host "`n=== CoRead 便携包 ===" -ForegroundColor Cyan }
Write-Host "仓库: $repo"
Write-Host "输出: $OutDir`n"

# ── 0. 仓库里的 .ps1 必须带 UTF-8 BOM（先查，别等打包到一半才炸）──────
# 为什么：Windows PowerShell 5.1 把无 BOM 的 UTF-8 当系统 ANSI（中文 Windows 是 GBK）解析，
# 脚本里的中文会整体乱码、语法直接崩，而且报错位置完全是错的（实测把中文注释当成了
# 字符串没闭合）。编辑器"保存"经常把 BOM 吞掉——本项目已经因此踩过三次。
# 这里只**检查并中止**，不自动补：自动补会掩盖"某个编辑器正在吃掉 BOM"这个事实。
#
# 2026-10-07 起排除 test\：那一格是非正式/过程性文件的落点（AGENTS.md 第 7 条），
# 打包白名单根本不碰它，里面的 .ps1 永远不会进包；拿"进包文件"的编码规矩去要求
# 本机临时实验脚本，只会让打包被一堆与发行无关的文件卡住（实测被 motw-*.ps1 卡过）。
# 排除它的前提是**打包路径上不会出现 test\** —— 由白名单（逐个文件点名拷贝）保证，
# 不是推测。真正的 .ps1（tray.ps1）仍由本闸门与后面"扫暂存目录"那步双重把关。
$noBom = @()
foreach ($ps1 in Get-ChildItem $repo -Recurse -File -Filter '*.ps1' -EA SilentlyContinue |
                  Where-Object { $_.FullName -notmatch '\\installer\\build\\|\\node_modules\\|\\\.git\\|\\test\\' }) {
  $b = [System.IO.File]::ReadAllBytes($ps1.FullName)
  $hasBom = ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
  if (-not $hasBom) { $noBom += $ps1.FullName }
}
if ($noBom.Count) {
  Write-Host '❌ 下列 .ps1 缺少 UTF-8 BOM，打包中止：' -ForegroundColor Red
  $noBom | ForEach-Object { Write-Host "   $($_.Replace($repo + '\', ''))" }
  Write-Host ''
  Write-Host '   原因：无 BOM 的 UTF-8 会被 PowerShell 5.1 当 GBK 读，中文注释会让脚本语法崩。'
  Write-Host '   修法：用支持 UTF-8 BOM 的编辑器另存，或跑：'
  Write-Host '     $b=[IO.File]::ReadAllBytes($f); [IO.File]::WriteAllBytes($f, ([byte[]](0xEF,0xBB,0xBF)+$b))'
  exit 1
}
Write-Host '✅ 仓库内 .ps1 均带 UTF-8 BOM'

# ── 0b. 仓库里的 .bat / .vbs 必须纯 ASCII（同样先查，别等打包到一半）──────
# 为什么：cmd.exe 与 Windows Script Host 按系统 ANSI（中文 Windows 是 GBK）读文件，
# 非 ASCII 会变乱码；cmd 还是边读边执行，乱码行会被当成命令去跑
# （实测：中文注释被拆成 'is' / 'step' / 'emory' 之类的命令，满屏报错）。
# 中文说明一律放 .txt / .md。
# 另注：**UTF-8 BOM 也算非 ASCII 字节**（EF BB BF），所以这些文件必须既无 BOM 又纯 ASCII。
# 2026-11 起把 .cmd 一并纳入：Update-CoRead.cmd 是升级入口，cmd.exe 读它的方式与
# .bat 完全一样（同样的乱码 + 边读边执行风险），漏掉它就等于少一道闸门。
# 2026-10-07 起排除 $StageDir（构建产物）：Start-CoRead.vbs 现在落在包根，
# 于是它会出现在 installer\build\portable\ 下，扫仓库时被顺带扫到 —— 而那个副本的
# ASCII 性由第 5b 步（直接扫 $StageDir）保证，比这里更严，不会漏。
# 2026-12 起再排除 data\、logs\、test\：这三格不进包（打包白名单逐个点名，data\ 只补空目录壳），
# 里面是运行期数据 / 临时文件 —— 比如 NapCat 运行数据 data\qq\napcat 自带的 .bat 带中文注释，
# 拿进包文件的编码规矩去卡它，会让打包被与发行无关的运行期文件拦下。
# 真正会进包的那几份仍由本闸门（tray/stop/update/Start 等都在 installer\ 与仓库根）和后面扫 $StageDir 双重把关。
$nonAscii = @()
foreach ($bf in Get-ChildItem $repo -Recurse -File -Include '*.bat', '*.cmd', '*.vbs' -EA SilentlyContinue |
                   Where-Object { $_.FullName -notmatch '\\installer\\build\\|\\node_modules\\|\\\.git\\|\\data\\|\\logs\\|\\test\\' }) {
  $bytes = [System.IO.File]::ReadAllBytes($bf.FullName)
  $bad = 0
  foreach ($b in $bytes) { if ($b -gt 127) { $bad++ } }
  if ($bad -gt 0) { $nonAscii += "$($bf.FullName.Replace($repo + '\', ''))（$bad 个非 ASCII 字节）" }
}
if ($nonAscii.Count) {
  Write-Host '❌ 下列 .bat / .cmd / .vbs 含非 ASCII 字节，打包中止：' -ForegroundColor Red
  $nonAscii | ForEach-Object { Write-Host "   $_" }
  Write-Host ''
  Write-Host '   原因：cmd / WSH 按系统 ANSI 读取，中文会变乱码并被当作命令执行。'
  Write-Host '   修法：把这些文件里的中文改成英文，中文说明写到 .txt / .md 里。'
  exit 1
}
Write-Host '✅ 仓库内 .bat / .cmd / .vbs 均为纯 ASCII'

# ── Windows 后台版本 ───────────────────────────────────────────────
$desktopPackage = Join-Path $repo 'receiver\package.json'
if (-not (Test-Path $desktopPackage)) { Fail '找不到 receiver\package.json' }
# Windows PowerShell 5.1 会按系统 ANSI 读取无 BOM 的 UTF-8 文件，必须显式按 UTF-8 读。
$ver = ([System.IO.File]::ReadAllText($desktopPackage, [System.Text.Encoding]::UTF8) | ConvertFrom-Json).version
if ($ver -notmatch '^\d+\.\d+\.\d*[02468]$') { Fail 'Windows 后台版本必须是三段数字，最后一段为偶数' }
Write-Host "Windows 后台版本: $ver`n"

$testId = ''
if ($Test) {
  $baseId = Get-Date -Format 'yyyyMMdd-HHmmss'
  $testId = $baseId
  $n = 2
  while (Test-Path -LiteralPath (Join-Path $OutDir "CoRead-$ver-test-$testId.zip")) {
    $testId = "$baseId-$n"
    $n++
  }
}

# ── 1. 干净暂存目录 ─────────────────────────────────────────────────
# 先检查有没有正在运行的 CoRead 占着这些目录。
# 为什么要查：如果用户正从暂存目录/输出目录跑 CoRead，它会把
# receiver\inbox\chat.db 和 logs\*.log 锁住，Remove-Item 会**静默失败**
# （-Force 不报错），于是删不干净、旧文件留在包里，而构建看起来"成功"。
# 实测踩过：一次构建后图省事直接从 build\out 启动，下次打包就删不掉了。
function Find-RunningFromSubdir {
  # 只认真正在跑的 CoRead，两类，判据都要够严：
  #   1) node.exe，且**可执行文件本身**就在构建目录里（用 ExecutablePath 精确判断）
  #   2) powershell 跑的托盘：命令行里有 -File 和 tray.ps1
  # 之前判据写得太宽（命令行里出现 "node.exe" 字样就算），结果把临时进程、
  # 甚至调用本脚本的 PowerShell 自己都算成了占用 —— 误报过一次，白等一轮。
  $hits = @()
  foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name='node.exe'" -EA SilentlyContinue)) {
    $exe = $proc.ExecutablePath
    if ($exe -and ($exe -like "$StageDir*" -or $exe -like "$OutDir*")) {
      $hits += "PID $($proc.ProcessId) (node.exe $exe)"
    }
  }
  foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -EA SilentlyContinue)) {
    $cl = $proc.CommandLine
    if (-not $cl) { continue }
    if ($cl -like '*-File*tray.ps1*' -and ($cl -like "*$StageDir*" -or $cl -like "*$OutDir*")) {
      $hits += "PID $($proc.ProcessId) (托盘)"
    }
  }
  return $hits
}

$running = Find-RunningFromSubdir
if ($running.Count -gt 0) {
  Write-Host '❌ 检测到 CoRead 正在暂存目录/输出目录里运行，无法安全重建：' -ForegroundColor Red
  $running | ForEach-Object { Write-Host "   $_" -ForegroundColor Red }
  Write-Host ''
  Write-Host '   请先退出 CoRead（右键托盘图标 → 退出 CoRead），或运行 stop.bat，然后重试。' -ForegroundColor Yellow
  Write-Host '   另：建议把便携包解压到别处（如 D:\CoRead）再运行，' -ForegroundColor Yellow
  Write-Host '       不要直接从 build 目录启动——那个目录每次构建都会被清掉。' -ForegroundColor Yellow
  exit 1
}

if (Test-Path $StageDir) {
  Remove-Item $StageDir -Recurse -Force -EA SilentlyContinue
  # 确认真的删干净了（-Force 对占用文件是静默失败）
  if (Test-Path $StageDir) {
    $left = @(Get-ChildItem $StageDir -Recurse -Force -EA SilentlyContinue).Count
    Write-Host "❌ 暂存目录删不干净（还剩 $left 项），可能有进程占用。" -ForegroundColor Red
    Write-Host "   $StageDir" -ForegroundColor Red
    Write-Host '   请退出 CoRead 后重试。' -ForegroundColor Yellow
    exit 1
  }
}
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

# ── 2. 建立两层结构 ─────────────────────────────────────────────────
# 为什么这么分：用户打开文件夹时应该一眼看出"我只需要碰哪几个"。
# 最外层放这些：
#     Start-CoRead.vbs   ★双击这个启动（2026-10-07 从 internal\ 挪出来：它是用户唯一
#                          要双击的东西，而 internal\ 的定位是"程序，别动"，放里面自相矛盾。
#                          它自己会找 internal\tray.ps1，两种布局都认，所以放这儿不影响程序）
#     README-FIRST.txt   ← 先看这个（一分钟上手）
#     data\              ← 你的全部数据（备份就复制这一个文件夹）
#     extension\         ← 浏览器插件（装插件时必须选它）
#     internal\          ← 程序本体（Node 运行环境、引擎、接收端、说明书、排障脚本）
# 另有 builtin\（内置教程 PDF，2026-10-21 起）与 logs\（日志），两者都不是用户数据。
# 数据能从 internal\ 里拿出来，靠的是 agent/lib/paths.js 这一处路径真源：
# 它按"agent 是不是装在 internal\ 下"判断包根在哪，进而定位包根下的 data\。
$internal = Join-Path $StageDir 'internal'
New-Item -ItemType Directory -Path $internal -Force | Out-Null

# ── 2b. 数据目录与内置数据目录（2026-10 目录重构）────────────────────
# 新布局（依据 agent/lib/paths.js）：
#   <包根>\data\      用户数据，按类型分格。**备份 = 复制这一个文件夹。**
#   <包根>\builtin\   内置教程 PDF（2026-10-21 起）。不属于用户，不参与备份。
#   <包根>\logs\      日志（托盘输出、侧栏调试上报）。可随时清空。
# 为什么数据放在包根、不再藏在 internal\ 里：internal\ 的定位是"程序，用户别动"
# （README-FIRST.txt 原话），数据关在里面就违背这个定位。旧布局的实际代价见
# distribution-design.md 的记录与 agent/lib/paths.js 头部注释。
$dataRoot = Join-Path $StageDir 'data'
$builtinRoot = Join-Path $StageDir 'builtin'
$logsRoot = Join-Path $StageDir 'logs'
# 各格都建出来（空目录随包分发）：用户第一次打开就能看懂数据分了几类，
# 而不是等程序自己按需创建、看起来像"哪一格是空的出问题了"。
foreach ($d in @('config', 'profile', 'sessions', 'reading', 'runtime', 'toolbox')) {
  New-Item -ItemType Directory -Path (Join-Path $dataRoot $d) -Force | Out-Null
}
New-Item -ItemType Directory -Path $builtinRoot -Force | Out-Null
New-Item -ItemType Directory -Path $logsRoot -Force | Out-Null
# data\ 的中文说明书（源文件在 installer\portable\DATA-README.txt，纯 ASCII 文件名 + UTF-8 内容）
Copy-Item (Join-Path $PSScriptRoot 'portable\DATA-README.txt') (Join-Path $dataRoot 'README.txt')

# ── 3. Node 运行时（只带 node.exe）──────────────────────────────────
Write-Host '--- Node 运行时 ---'
# 取 Node 的方式，优先级从高到低：
#   1) -NodeDir       指定一个已含 node.exe 的目录（CI 里指向 runner 自带的 Node，最快且不联网）
#   2) 本机已安装     仅复用版本和 x64 架构都匹配的 node.exe，避免重复联网下载
#   3) 本地缓存         %TEMP%\node-official\node-<版本>-win-x64（上次下载解压留下的）
#   4) 下载官方 zip    可用环境变量 COREAD_NODE_MIRROR 换镜像前缀
#                      （官方站在 GitHub 上，国内偶尔慢；换镜像时设成如
#                       https://registry.npmmirror.com/-/binary/node 即可）
$nodeSrc = $NodeDir
if (-not $nodeSrc) {
  $localNode = Get-Command -Name 'node.exe' -CommandType Application -EA SilentlyContinue | Select-Object -First 1
  if ($localNode) {
    try {
      $localIdentity = & $localNode.Source -p "process.version + ' ' + process.arch"
      if ($LASTEXITCODE -eq 0 -and $localIdentity -eq "$NodeVersion x64") {
        $nodeSrc = Split-Path -Path $localNode.Source -Parent
        Write-Step "使用本机 Node：$($localNode.Source)（$localIdentity，无需下载）"
      }
    } catch { Write-Step '本机 Node 无法读取，继续检查缓存。' }
  }
}
if (-not $nodeSrc) {
  $nodeSrc = Join-Path $env:TEMP ("node-official\node-{0}-win-x64" -f $NodeVersion)
  if (-not (Test-Path (Join-Path $nodeSrc 'node.exe'))) {
    $mirror = $env:COREAD_NODE_MIRROR
    if ($mirror) {
      $url = ($mirror.TrimEnd('/')) + "/$NodeVersion/node-$NodeVersion-win-x64.zip"
    } else {
      $url = "https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-win-x64.zip"
    }
    $zipFile = Join-Path $env:TEMP "node-$NodeVersion-win-x64.zip"
    Write-Step "下载 Node：$url"
    if (-not (Test-Path $zipFile)) {
      node -e "const fs=require('fs');fetch(process.argv[1]).then(async r=>{if(!r.ok)throw new Error('HTTP '+r.status);const f=fs.createWriteStream(process.argv[2]);for await(const c of r.body)f.write(c);await new Promise(x=>f.end(x))}).catch(e=>{console.error(e.message);process.exit(1)})" $url $zipFile
      if ($LASTEXITCODE -ne 0) {
        Fail "Node 下载失败。三个办法：`n  1) 用 -NodeDir 指定一个已含 node.exe 的目录（CI 推荐）`n  2) 设环境变量 COREAD_NODE_MIRROR 指向镜像（如 https://registry.npmmirror.com/-/binary/node）`n  3) 手动下载解压到 $nodeSrc"
      }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $exDir = Join-Path $env:TEMP 'node-official'
    New-Item -ItemType Directory -Path $exDir -Force | Out-Null
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipFile, $exDir)
  }
}
Copy-Item (Join-Path $nodeSrc 'node.exe') $internal
# Node 自己的许可证：随包分发要带上（Apache-2.0 等要求保留声明）。
# 官方 zip 里有 LICENSE；而 CI 里 runner 自带的 Node 目录通常没有，
# 所以仓库里存了一份兜底（installer\launcher\LICENSE.node.txt）。
$lic = Join-Path $nodeSrc 'LICENSE'
if (Test-Path $lic) {
  Copy-Item $lic (Join-Path $internal 'LICENSE.node.txt')
} else {
  $repoLic = Join-Path $PSScriptRoot 'launcher\LICENSE.node.txt'
  if (Test-Path $repoLic) { Copy-Item $repoLic (Join-Path $internal 'LICENSE.node.txt') }
  else { Write-Host '  [警告] 没有 Node 的 LICENSE 文件，随包分发前请补上' -ForegroundColor Yellow }
}
Write-Step ("node.exe  " + [math]::Round((Get-Item (Join-Path $nodeSrc 'node.exe')).Length / 1MB, 1) + ' MB')

# ── 4. 程序文件（白名单，绝不整目录拷）──────────────────────────────
Write-Host "`n--- 程序文件 ---"
$agentOut = Join-Path $internal 'agent'
New-Item -ItemType Directory -Path $agentOut -Force | Out-Null
Copy-Item (Join-Path $repo 'agent\index.js')     $agentOut
Copy-Item (Join-Path $repo 'agent\package.json') $agentOut
Copy-Item (Join-Path $repo 'agent\package-lock.json') $agentOut
Copy-Item (Join-Path $repo 'agent\lib')          $agentOut -Recurse
# 命题递归的 LangGraph 编排（2026-12-20）：依赖只装进包内 agent\node_modules，不依赖用户全局 npm。
# 锁文件保证构建可复现；缺依赖时 agent 启动即 ERR_MODULE_NOT_FOUND，所以由下面 $need 兜底。
& npm.cmd ci --prefix $agentOut --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Fail 'agent 编排依赖准备失败（@langchain/langgraph / @langchain/core）' }
if (-not (Test-Path (Join-Path $agentOut 'node_modules\@langchain\langgraph\package.json'))) { Fail 'agent 依赖缺少 @langchain/langgraph' }
if (Test-Path (Join-Path $repo 'agent\.env.example')) { Copy-Item (Join-Path $repo 'agent\.env.example') $agentOut }

$embeddingSetup = Join-Path $repo 'agent\scripts\prepare-local-embedding.mjs'
$embeddingOut = Join-Path $agentOut 'models\local-embedding'
& (Join-Path $internal 'node.exe') $embeddingSetup --stage $embeddingOut
if ($LASTEXITCODE -ne 0) { Fail '本地会意检索模型准备失败' }

$speechOut = Join-Path $agentOut 'speech-runtime'
New-Item -ItemType Directory -Path $speechOut -Force | Out-Null
Copy-Item (Join-Path $repo 'agent\speech-runtime\package.json') $speechOut
Copy-Item (Join-Path $repo 'agent\speech-runtime\package-lock.json') $speechOut
& npm.cmd ci --prefix $speechOut --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { Fail '本地语音运行组件准备失败' }
if (-not (Test-Path (Join-Path $speechOut 'node_modules\sherpa-onnx-win-x64\sherpa-onnx.node'))) { Fail '语音运行组件缺少 Windows x64 版本' }

$trainingSetup = Join-Path $repo 'agent\scripts\prepare-local-training.mjs'
$trainingOut = Join-Path $agentOut 'models\local-training'
& (Join-Path $internal 'node.exe') $trainingSetup --stage $trainingOut
if ($LASTEXITCODE -ne 0) { Fail '便携 CPU 训练组件准备失败，请先运行 prepare-local-training.mjs --source <组件目录>' }

# ⚠️ agent\AGENT.md 必须进包（2026-11 补漏）。它是共读 agent 的**人格与对话规则**，
# agent\index.js 的 buildSystemInstruction() 直接读 <agent 目录>\AGENT.md 拼进 system。
# 漏掉它**不会报错**：readIfExists() 读不到就当空字符串，于是用户那边的 agent 人格规则
# 整段是空的 —— 同一个版本号，开发机与用户机器上行为不一样，而且没有任何日志能看出来
# （这是最坏的一类缺口：静默）。实测：2026-10 之前构建的 4 个包
# （pkg032 / pkg100 / oldpkg / migfix）里都没有这个文件，$need 清单里也没有它，
# 所以打包闸门全程放行。这里补上拷贝，并在下面的 $need 里补一条校验。
$agentMd = Join-Path $repo 'agent\AGENT.md'
if (-not (Test-Path $agentMd)) { Fail '缺少 agent\AGENT.md —— 它是 agent 的人格规则文件，不能少' }
Copy-Item $agentMd $agentOut
Write-Step 'internal\agent\AGENT.md'

# ── builtin\：2026-10 起**不再随包分发任何图谱文件** ────────────────────
#
# 这一段以前会把 agent\scripts\data\ 下的两个图谱拷进 builtin\，注释还写着它们是
# "通用文件"。**但那个位置上的文件其实是作者的私人图谱**（55 节点/27 边，讲
# 《静静的顿河》《学做工》，4.4 MB 那一堆里的一个，被 .gitignore 排除、只在作者本机）：
#   · 本地打包 → 文件在 → 拷进包 → **每个用户打开图视图看到的是作者读过的书**
#   · CI 打包  → 文件不在 git 里 → 静默跳过 → 包里没有内置图
# 两道本该拦住它的闸门都失效了：
#   ① "与仓库源文件比 SHA256" —— 副本就是从那个源拷来的，永远相同，**数学上不可能失败**；
#   ② 按文件名拦"真实阅读数据"时，又用"上面已单独校验过"当理由把它放行了。
#
# 现在改成：**一个图谱文件都不发**。私人语料整体搬到了仓库根的 test\（打包白名单
# 永远不碰的目录），所以这里不再有"拷不拷"的判断。
#
# 用户那边会怎样（读代码确认过，不是推测）：缺这两个文件时**优雅降级**，不会报错 ——
#   · agent：index.js 的 readResultsGraph() 整段包在 try/catch 里，返回 null 后
#     loadGraph() 走 graph = createGraph()，即"空图"。对全新用户这本就是正确状态
#     （他还没有任何知识点，引用解析本来就该零命中）。
#   · receiver：graph-data.js 的 readResultsGraph() / buildDemoGraph() 同样 try/catch → null，
#     图视图回退到空状态。
# 代价（明确接受，记在这里免得以后当 bug 查）：*升级上来的老用户*如果正式图还没落盘，
# 就少了"离线固化图"这层回退。要恢复这个能力，得**提交一份真正通用的图谱**再放行，
# 不能再用作者本机那份。
Write-Step 'builtin\（不随包分发图谱文件）'

# ── builtin\ 里现在唯一的东西：内置教程书（2026-10-21）─────────────────────
# 用户报的问题："打出来的包没有自带 coread 教程。"
# 教程 PDF 三个位置都不合适，各有一条硬理由：
#   · data\       —— 打包闸门会拦（data\ 必须只有空壳）。那道闸门是对的：升级最自然的做法
#                    是"解压新包覆盖旧文件夹"，包里多带任何一个数据文件，都会在那一刻
#                    盖掉用户自己的记录（2026-10 用 api-config.json 踩过一次）。
#   · extension\  —— PDF 不是插件资源，白白给插件目录加 1.2 MB。
#   · builtin\    —— 对的：这一格的定义就是"分发用内置资源：不属于用户、不参与备份"。
# 投放由 receiver 在**第一次启动**时做（receiver\guide-book.js：拷进书库 + 写标记，
# 用户从书库删掉后不会再冒出来）。所以包里**只放这一份 PDF**，不预置 data\。
# 源文件是入库的 installer\portable\coread-tutorial.pdf —— 不是仓库根那个用户原件，
# 那样 CI 或别人 clone 下来打包会**静默少一本教程**（本地过、CI 挂，正是本仓库最忌讳的一类）。
$guideSrc = Join-Path $PSScriptRoot 'portable\coread-tutorial.pdf'
if (-not (Test-Path $guideSrc)) {
  Fail '缺少 installer\portable\coread-tutorial.pdf —— 它是内置教程书，从 git 恢复：git checkout HEAD -- installer/portable'
}
$guideBytes = (Get-Item $guideSrc).Length
if ($guideBytes -lt 100KB) { Fail ("内置教程 PDF 只有 " + [math]::Round($guideBytes / 1KB) + " KB，像是坏文件或占位文件") }
Copy-Item $guideSrc (Join-Path $builtinRoot 'coread-tutorial.pdf')
Write-Step ("builtin\coread-tutorial.pdf (" + [math]::Round($guideBytes / 1KB) + " KB)")

# 两个冒烟夹具（judge-smoke-cases.json / smoke-stack-sequences.json）**不进包**（2026-10 改）。
#
# 以前它们会进包，理由是"已提交进 git、体积小、是通用夹具"。但两点站不住：
#   ① 没有任何消费者 —— 它们是 smoke-topicize.mjs / smoke-stack.mjs 的输入，而那两个
#      脚本本身不在包里（包里只带三个面向用户的维护脚本，见下一段）。等于把测试数据
#      发给了用户，却没发用它的测试。
#   ② smoke-stack-sequences.json 里装的是**作者真实的提问与划线原文**（《静静的顿河》的
#      段落、他自己问的问题、AI 的回复）。它虽早已提交进 git（公开仓库里本来就看得到），
#      但"随每个用户的安装包一起发出去"是另一回事，也和 README 里"你的标注是私密的"
#      这个姿态不一致。
# 现在一律不发：夹具留在 git 里给开发用，用户拿到的包里没有它们。
# 若哪天真要把冒烟能力随包分发，先把夹具**改写成合成的示例数据**再放行，别用真实语料。

# ── 面向用户的维护脚本（2026-10 加入）────────────────────────────────
# 为什么必须进包：说明书明确让用户跑数据迁移（从旧版本升上来的记录还在旧位置），
# 而在此之前整个 agent\scripts\ 目录都不在白名单里 —— 用户照说明抄的命令必然失败：
#   ① 脚本不在包里（Cannot find module）
#   ② node 不在 PATH（自带的是 internal\node.exe）
# 只带这三个，因为它们都直接服务于用户会遇到的事：
#   migrate-data-layout.mjs  老版本数据搬家（说明书里点名的那条命令）
#   backup-chat.mjs          把聊天库安全备份一份（chat.db 有 -wal，不能只拷主库）
#   chat.db.diag-wal.mjs     诊断"主库与暂存本谁新"，备份可疑时先跑它
# ⚠️ 只能逐个点名，**绝不能整目录拷**：同目录下的 data\ 与 _l3_sample.txt 里是
#    作者自己的真实语料（2026-10 的教训：本地打包会把它带出去，CI 反而躲过了）。
$userScripts = @('migrate-data-layout.mjs', 'backup-chat.mjs', 'chat.db.diag-wal.mjs', 'build-reader-vectors.mjs')
$scriptsOut = Join-Path $agentOut 'scripts'
New-Item -ItemType Directory -Path $scriptsOut -Force | Out-Null
foreach ($f in $userScripts) {
  $p = Join-Path $repo "agent\scripts\$f"
  if (-not (Test-Path $p)) { Fail "缺少 agent\scripts\$f —— 说明书写着让用户跑它，不能少" }
  Copy-Item $p $scriptsOut
  Write-Step "internal\agent\scripts\$f"
}

# receiver 的程序文件放 internal\receiver（与 agent 同级：lib/paths.js 靠这个同级关系定位包根）
$recvOut = Join-Path $internal 'receiver'
New-Item -ItemType Directory -Path $recvOut -Force | Out-Null
foreach ($f in @('index.js', 'package.json', 'graph-data.js', 'guide-book.js', 'qq-bridge.js', 'qq-voice.js', 'qq-napcat.js', 'qq-host.js', 'qq-host-env.js', 'qq-host-state.js', 'online-mode-status.js', 'reading-export.js', 'reading-snapshot-viewer.js', 'qq-autoshare.js', 'qq-conversation-guard.js')) {
  $p = Join-Path $repo "receiver\$f"
  if (Test-Path $p) { Copy-Item $p $recvOut }
}
# 漏拷的代价（2026-10-21 真踩到，且是"包能打出来、用户一启动就崩"那种）：
# receiver\index.js 开头 import './guide-book.js'，那个文件没进包时，Node 直接
# ERR_MODULE_NOT_FOUND —— 用户看到的是"双击没反应"，而打包脚本一路绿灯（$need 里没它）。
# 所以这里不靠人记：receiver\ 下**每个** .js 都必须在上面这份名单里。
$recvList = @('index.js', 'graph-data.js', 'guide-book.js', 'qq-bridge.js', 'qq-voice.js', 'qq-napcat.js', 'qq-host.js', 'qq-host-env.js', 'qq-host-state.js', 'online-mode-status.js', 'reading-export.js', 'reading-snapshot-viewer.js', 'qq-autoshare.js', 'qq-conversation-guard.js')
# 第三方纯 JS 运行库（Markdown 解析）随 receiver 一起进包；不靠系统有 node_modules。
if (Test-Path (Join-Path $repo 'receiver\vendor')) { Copy-Item (Join-Path $repo 'receiver\vendor') $recvOut -Recurse -Force }
$recvStray = @(Get-ChildItem (Join-Path $repo 'receiver') -Filter *.js -File -EA SilentlyContinue |
  Where-Object { $recvList -notcontains $_.Name })
if ($recvStray.Count) {
  Fail ("receiver\ 下有程序文件没进包：" + (($recvStray | Select-Object -ExpandProperty Name) -join ', ') +
    "`n   漏一个，包里的 receiver 会因为 import 找不到文件而起不来（双击无反应）。" +
    "`n   补进本段的 \$recvList 与拷贝名单，并把文件名加进 zip 校验清单。")
}

# 未升扩展版本时保留已发行的扩展，供本地加载和更新器查版本。
$browserExt = Join-Path $StageDir 'extension'
$extArgs = @('installer\extension-source.cjs')
if ($Test) { $extArgs += '--test' }
$extArgs += $browserExt
& (Join-Path $internal 'node.exe') @extArgs
if ($LASTEXITCODE -ne 0) { Fail $(if ($Test) { '准备测试扩展失败' } else { '准备扩展失败，请核对 installer\extension-release.json 指向的提交和扩展版本' }) }
# 后台共用模块只有一份，在 extension\shared\（前端直接用，后台在仓库里也直接引用它）。
# 打包时复制进 internal\extension\shared\，与包内后台的相对引用对上。
$sharedOut = Join-Path $internal 'extension\shared'
New-Item -ItemType Directory -Path $sharedOut -Force | Out-Null
Copy-Item (Join-Path $repo 'extension\shared\*.js') $sharedOut
# 校验：包内后台所有相对的 extension\ 引用必须真的存在，且只能落在 extension\shared\ 下。
$badRefs = @()
$scanDirs = @($agentOut, (Join-Path $agentOut 'lib'), (Join-Path $agentOut 'scripts'), $recvOut)
foreach ($f in @($scanDirs | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Get-ChildItem -LiteralPath $_ -Filter *.js -File -EA SilentlyContinue })) {
  $text = [IO.File]::ReadAllText($f.FullName)
  foreach ($m in [regex]::Matches($text, '[''"]([^''"]*extension/[^''"]+\.js)[''"]')) {
    $rel = $m.Groups[1].Value
    if ($rel -notmatch 'extension/shared/' -or -not (Test-Path -LiteralPath (Join-Path $f.DirectoryName $rel))) {
      $badRefs += ($f.FullName.Substring($internal.Length + 1) + ' -> ' + $rel)
    }
  }
}
if ($badRefs.Count) {
  Fail ('包内后台的 extension 引用有问题：' + [Environment]::NewLine + '   ' + (($badRefs | Sort-Object -Unique) -join ([Environment]::NewLine + '   ')) + [Environment]::NewLine + '   后台只允许引用 extension\shared\ 下存在的那一份共用模块。')
}
# 用包里的程序跑旧侧栏请求和结果页回读，不能让开发目录的新扩展替旧版通过检查。
Write-Step '检查扩展与后台能否一起完成代读...'
$previousStage = $env:COREAD_STAGE_DIR
$previousTestBuild = $env:COREAD_TEST_BUILD
try {
  $env:COREAD_STAGE_DIR = (Resolve-Path -LiteralPath $StageDir).Path
  if ($Test) { $env:COREAD_TEST_BUILD = '1' } else { Remove-Item Env:\COREAD_TEST_BUILD -EA SilentlyContinue }
  & (Join-Path $internal 'node.exe') --test (Join-Path $repo 'agent\test\desktop-extension-compat.test.js')
  if ($LASTEXITCODE -ne 0) { Fail '随包扩展与后台的代读检查未通过' }
} finally {
  $env:COREAD_STAGE_DIR = $previousStage
  if ($null -ne $previousTestBuild) { $env:COREAD_TEST_BUILD = $previousTestBuild } else { Remove-Item Env:\COREAD_TEST_BUILD -EA SilentlyContinue }
}
# 教程（2026-10-20 起）不再是一套内置的虚拟书，改成一本真 PDF 由用户放进书库，
# 所以 extension\tutorial\ 那一整套已经删除——这里不再有关于它的任何校验。

# 图标：托盘用的 coread.ico 放包根 assets\icons\（托盘就按这个相对路径找它）；
# 浏览器插件图标在 extension\icons\ 里，随 extension 一起走。
# 生成脚本 tools\make-icons.ps1 已于 2026-10-07 删除（要改图标就从 git 历史取回它）；
$assetsSrc = Join-Path $repo 'assets\icons'
if (-not (Test-Path (Join-Path $assetsSrc 'coread.ico'))) {
  Fail '缺少 assets\icons\coread.ico —— 它是入库文件，从 git 恢复：git checkout HEAD -- assets/icons'
}
New-Item -ItemType Directory -Path (Join-Path $StageDir 'assets\icons') -Force | Out-Null
Copy-Item (Join-Path $assetsSrc 'coread.ico') (Join-Path $StageDir 'assets\icons')
Write-Step 'assets\icons\coread.ico'

# ⚠️ 这里**故意不放** data\config\api-config.json（2026-10 改）。
# 以前会拷一份 launcher\api-config.template.json 的空模板进去，理由是"程序起不来就没法
# 让用户填 Key"。但它是**用户数据**：用户升级时最自然的做法就是把新 zip 解压到旧文件夹上
# 覆盖，那样一覆盖，他填好的 API 地址/密钥/模型名就被这个空模板**清空**了 ——
# 而 files（升级只覆盖程序文件、data\ 归用户）本来是打包脚本自己定的规矩。
# 去掉它的安全性已核实（agent\lib\api-config.js）：
#   · readApiConfigFile() 打不开文件就返回 {}，不会报错；
#   · writeApiConfig() 会先 mkdirSync 再写，用户第一次在侧栏保存时自动创建；
#   · 缺失时 resolveApiConfig() 照常回退到 data\config\env 与默认模型。
# 于是"解压新包覆盖旧文件夹"变成**安全且正确**的升级方式，不再需要额外说明。
# 结果是 data\config\ 变成空目录 —— 空目录在 zip 里有条目，所以校验清单里写
# 'data\config\' 而不是具体文件名（见文件末尾的 $need）。
Write-Step 'data\config\（空目录，不随包分发任何配置文件）'

# ── 5. 启动器与说明文件 ─────────────────────────────────────────────
Write-Host "`n--- 启动器与说明 ---"
# 分两处放，判据是"用户会不会去碰它"：
#
#   Start-CoRead.vbs → **包根**（2026-10-07 挪出来的）
#     它是用户唯一要双击的东西，就该跟 README-FIRST.txt 并排放在最外层。
#     原先放在 internal\ 下自相矛盾：说明书把 internal\ 说成"程序本体、不放你的数据"，
#     却让用户进去双击启动——同一条道理本脚本第 304 行已经用在 extension\ 上了
#     （"藏进'不要动'的文件夹里说不通"），这里当时没照做。
#     为什么不放 internal\ 也不影响程序：本文件自己会找 tray.ps1（先看 internal\，
#     再看 installer\launcher\，最后看自己这格），两种布局都认。实测过。
#
#   tray.ps1 / stop.bat / instructions-zh.txt → internal\
#     tray.ps1 必须与 node.exe 同格：托盘用它判断"便携包还是开发目录"。
#     另两个是排障用的，跟程序放一起，由说明书指路。
#     为什么不是 .bat 做入口见 Start-CoRead.vbs 头部注释（.bat 必被 cmd.exe 拉出黑框；
#     .vbs 由 GUI 的 wscript.exe 执行，一点窗口都不出现）。
#
#   ⚠️ unblock.bat 已于 2026-10-07 删除，不再随包分发。原委由三条事实拼成：
#     ① 它只在一种情况下有用：用户从网上下载 zip，Windows 给文件打上"网络来源标记"
#        （Mark of the Web），首次双击时弹「无法验证发布者」；它递归清掉那个标记。
#     ② 它自己的指引一直是错的——末行写着 "double-click start-portable.bat"，而
#        start-portable.bat 在 git 全历史里**从未存在过**（真实入口叫过
#        01-START-CoRead.bat，2026-10 已删）。作者本人也从不点它。
#     ③ 它并非必需：instructions-zh.txt 一直并列给了 Windows 原生做法
#        「右键 Start-CoRead.vbs →「属性」→ 勾「解除锁定」」，只清用户实际要运行的那一个
#        文件就够启动。留着它等于在排查路径上摆一个没人用、还指错路的脚本。
foreach ($f in @('tray.ps1', 'stop.bat', 'update.ps1', 'self-update.ps1', 'coread-protocol.vbs', 'release-public-key.xml')) {
  $p = Join-Path $PSScriptRoot "launcher\$f"
  if (-not (Test-Path $p)) { Fail "缺少 launcher\$f" }
  Copy-Item $p $internal
  Write-Step "internal\$f"
}
$starter = Join-Path $PSScriptRoot 'portable\Start-CoRead.vbs'
if (-not (Test-Path $starter)) { Fail '缺少 portable\Start-CoRead.vbs' }
Copy-Item $starter $StageDir
Write-Step 'Start-CoRead.vbs（包根）'
# 升级入口（2026-11）：把新版本的 zip 拖到它上面即可升级。它会把「自己 + internal\update.ps1」
# 复制到 %TEMP% 再干活 —— 因为它要替换的目录里就包含它自己（cmd 边读边执行，
# 替换正在运行的 .cmd 会读到乱码，详见该文件头部注释）。
$updater = Join-Path $PSScriptRoot 'portable\Update-CoRead.cmd'
if (-not (Test-Path $updater)) { Fail '缺少 portable\Update-CoRead.cmd' }
Copy-Item $updater $StageDir
Write-Step 'Update-CoRead.cmd（包根，升级时才用）'
# 详细排查手册（面向用户，说明书多处点名它）
$diagDoc = Join-Path $PSScriptRoot 'portable\instructions-zh.txt'
if (-not (Test-Path $diagDoc)) { Fail '缺少 portable\instructions-zh.txt' }
Copy-Item $diagDoc $internal
Write-Step 'internal\instructions-zh.txt'
# 外层一页纸说明（详细手册在 internal\instructions-zh.txt）
Copy-Item (Join-Path $PSScriptRoot 'portable\README-FIRST.txt') $StageDir
Write-Step 'README-FIRST.txt'

# 测试包在包根放一张说明，避免和正式包混淆，也记录这次打包的提交与未提交改动。
if ($Test) {
  $gitHead = ''
  try { $gitHead = [string](& git -C $repo rev-parse --short HEAD 2>$null | Select-Object -First 1) } catch { }
  $gitLines = @()
  try { $gitLines = @(& git -C $repo status --short 2>$null | Select-Object -First 30) } catch { }
  $stamp = @(
    'CoRead 测试包（不是正式发布包）',
    '',
    '此包由 installer\pack-portable-zip.ps1 -Test 生成，仅供本机或内部测试。',
    '版本号沿用仓库当前值，没有升版；不要把此包上传到发布源，也不要当正式包发给用户。',
    '扩展来自生成时的当前工作区 extension\（包含未提交改动，可能与已上架版本不同）。',
    '',
    ('测试包标识: ' + $testId),
    ('打包时间: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')),
    ('后台版本: ' + $ver),
    ('Git 提交: ' + $(if ($gitHead) { $gitHead } else { '（读取失败）' })),
    ''
  )
  if ($gitLines.Count) {
    $stamp += '打包时工作区未提交改动（git status --short，最多 30 行）:'
    $stamp += $gitLines
  } else {
    $stamp += '打包时工作区没有未提交改动。'
  }
  [IO.File]::WriteAllText((Join-Path $StageDir 'TEST-BUILD.txt'), (($stamp -join "`r`n") + "`r`n"), [Text.Encoding]::UTF8)
  Write-Step ('TEST-BUILD.txt（测试包标记，标识 ' + $testId + '）')
}


# ── 6. 给文件夹加"中文显示名" ───────────────────────────────────────
# 做法：desktop.ini + LocalizedResourceName / LocalizedFileNames，只改**显示名**，
#       磁盘上的真实文件夹名（data、internal）不动——代码里的路径是写死的。
# 生效条件（都实测过）：
#   · desktop.ini 必须是 UTF-16LE（带 FF FE BOM）
#   · 所在文件夹要带 ReadOnly 或 System 属性
#   · desktop.ini 自身要 Hidden + System
#   · 只影响它所在的那一层，不会递归到子文件夹
#
# ⚠️ 重要限制（实测确认）：**zip 解压会丢掉文件夹属性**。
#    资源管理器的"全部解压缩"、PowerShell 的 Expand-Archive、Shell COM 的
#    CopyHere —— 三种方式都试过，解压后属性一律变成普通 Directory，
#    于是 desktop.ini 不被读取、中文显示名不生效。
#    所以下面这些标签**当前对 zip 分发没有实际效果**，保留它们的目的是：
#      · 换成自解压包（可带"解压后执行"脚本补属性）时可直接生效
#      · 直接拷目录分发（U 盘、网盘同步）时生效
#    走 zip 时它们无害（只是不生效），不会影响任何功能。
if (-not $WriteFolderLabels) {
  Write-Host "`n--- 文件夹显示名：已跳过 ---"
  Write-Host "  原因：zip 解压会丢掉文件夹属性，desktop.ini 不会被读取，显示名不生效，"
  Write-Host "  而且属性丢失后这些 desktop.ini 会变成可见文件、给用户添乱。"
  Write-Host "  想启用请加 -WriteFolderLabels（仅对自解压包等能补属性的分发方式有意义）。"
} else {
Write-Host "`n--- 文件夹显示名 ---"
$labels = @(
  @{ dir = $dataRoot;                       name = '你的数据（备份就复制这个文件夹）';        tip = 'CoRead 的全部个人数据：配置、画像、聊天记录、书与标注、翻译记录。删掉等于清空所有记录。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'config');  name = '设置（含密钥，别外发）';                  tip = '模型 API 地址与密钥。把数据发给别人排查问题前，先删掉这一格。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'profile'); name = '画像与知识图谱';                          tip = 'AI 对你的长期理解：用户画像、相处规则、会意图谱。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'sessions'); name = '聊天记录与讨论';                          tip = '聊天库、会话流水账、正在进行的讨论栈。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'reading'); name = '书与标注';                                tip = '划线标注、书库缓存（读过的章节原文）。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'runtime'); name = '运行状态（可删）';                        tip = '处理进度之类的临时状态。删掉只会让程序重新扫一遍，不丢记录。'; files = $null }
  @{ dir = (Join-Path $dataRoot 'toolbox'); name = '翻译记录';                                tip = '工具箱的翻译历史。'; files = $null }
  @{ dir = $internal;                       name = '程序文件（不要动）';                      tip = '程序自己用的文件：运行环境、代码、说明书。正常使用不需要打开这里（启动入口在旁边，不在里面）。'; files = $null }
  @{ dir = (Join-Path $StageDir 'extension'); name = '浏览器插件（装插件时选这个）';             tip = '在浏览器扩展页点「加载已解压的扩展程序」后，选中这个目录。'; files = $null }
  # 外层：文件夹本身不改名（保持解压出来的样子），但把说明文件显示成中文
  @{ dir = $StageDir; name = $null; tip = $null; files = @{ 'README-FIRST.txt' = '先看我，一分钟'; 'README-FIRST' = '先看我，一分钟' } }
)
function Set-FolderLabel($dir, $displayName, $tipText, $fileNames) {
  if (-not (Test-Path $dir)) { return $false }
  $iniPath = Join-Path $dir 'desktop.ini'
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.AppendLine('[.ShellClassInfo]')
  if ($displayName) { [void]$sb.AppendLine("LocalizedResourceName=$displayName") }
  if ($tipText)     { [void]$sb.AppendLine("InfoTip=$tipText") }
  if ($fileNames) {
    # 改"文件名"要用另一节。实测有效（`@文件名` 那种引用 DLL 资源的写法无效）。
    [void]$sb.AppendLine('[LocalizedFileNames]')
    foreach ($k in $fileNames.Keys) { [void]$sb.AppendLine("$k=$($fileNames[$k])") }
  }
  [System.IO.File]::WriteAllText($iniPath, $sb.ToString(), [System.Text.Encoding]::Unicode)
  & attrib.exe +h +s $iniPath | Out-Null
  & attrib.exe +r +s $dir      | Out-Null     # +s 让外层文件夹也带上 System 属性
  return $true
}
foreach ($l in $labels) {
  if (Set-FolderLabel $l.dir $l.name $l.tip $l.files) {
    $rel = ($l.dir -replace [regex]::Escape($StageDir + '\'), '')
    if (-not $rel) { $rel = '(包根)' }
    $shown = if ($l.name) { $l.name } else { ($l.files.Values | Select-Object -First 1) }
    Write-Step ("{0}  →  「{1}」" -f $rel, $shown)
  }
}
}   # end if (-not $WriteFolderLabels)

# 检查所有脚本类文件的编码兼容性。两条规则都是实测踩坑换来的：
#
#  .bat（cmd.exe 按系统 ANSI 代码页读取，中文 Windows 是 GBK）
#     → 执行部分必须纯 ASCII。UTF-8 中文会变乱码；而且 cmd 是边读边执行，
#       文中途 chcp 65001 会让解析错位，乱码碎片被当成命令执行，
#       报一堆"不是内部或外部命令"。
#  .vbs（Windows Script Host 同样按系统 ANSI 读取）
#     → 必须纯 ASCII。UTF-8 中文会破坏字符串字面量，直接编译失败
#       （"Microsoft VBScript 编译器错误: 语句未结束"）。
#  .ps1（Windows PowerShell 5.1 按 ANSI 读取无 BOM 的 UTF-8）
#     → 必须带 UTF-8 BOM，下面单独处理。
#
# 中文面向用户的内容统一放 instructions-zh.txt，那些脚本文件只留英文。
$scriptProblems = @()
foreach ($f in (Get-ChildItem $StageDir -Recurse -File -Include '*.bat', '*.cmd', '*.vbs' -EA SilentlyContinue)) {
  $isBat = $f.Extension -eq '.bat' -or $f.Extension -eq '.cmd'
  $lines = [System.IO.File]::ReadAllLines($f.FullName, [System.Text.Encoding]::UTF8)
  foreach ($l in $lines) {
    # 跳过注释行
    if ($isBat -and ($l -match '^\s*rem\b' -or $l -match '^\s*::')) { continue }
    if (-not $isBat -and $l -match "^\s*'") { continue }
    if ($l -match '[^\x00-\x7F]') { $scriptProblems += "$($f.Name) [非ASCII]: $l" }
    if ($isBat -and $l -match 'chcp\s+65001') { $scriptProblems += "$($f.Name) [chcp65001]: $l" }
  }
}
if ($scriptProblems.Count) {
  Write-Host '❌ 脚本文件的执行部分含非 ASCII 或 chcp 65001，会在中文 Windows 上报错：' -ForegroundColor Red
  $scriptProblems | Select-Object -First 10 | ForEach-Object { Write-Host "   $_" }
  Write-Host '   （中文说明请放到 instructions-zh.txt）' -ForegroundColor Red
  exit 1
}
Write-Step '✅ .bat / .vbs 执行部分为纯 ASCII（cmd 与 WSH 兼容）'

# 保证 .ps1 带 UTF-8 BOM（PowerShell 5.1 必需，否则中文乱码且语法崩）
foreach ($ps1 in Get-ChildItem $StageDir -Recurse -File -Filter '*.ps1' -EA SilentlyContinue) {
  $bytes = [System.IO.File]::ReadAllBytes($ps1.FullName)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  if (-not $hasBom) {
    [System.IO.File]::WriteAllBytes($ps1.FullName, ([byte[]](0xEF, 0xBB, 0xBF) + $bytes))
    Write-Step "为 $($ps1.Name) 补 UTF-8 BOM"
  }
}

# ── 7. 敏感数据闸门 ─────────────────────────────────────────────────
Write-Host "`n--- 敏感数据检查 ---"
$bad = @()
foreach ($pat in @('*.db', '*.db-wal', '*.db-shm', '*.jsonl', 'topic_stack.json', 'hist_cursors.json', '*.bak', '*.out', 'profile.md', 'soul.md', 'portrait.md', 'values-portrait.md', 'agreement.md')) {
  Get-ChildItem $StageDir -Recurse -File -Force -Filter $pat -EA SilentlyContinue | ForEach-Object { $bad += $_.FullName }
}
Get-ChildItem $StageDir -Recurse -File -Force -Filter '*.env' -EA SilentlyContinue |
  Where-Object { $_.Name -ne '.env.example' } | ForEach-Object { $bad += $_.FullName }
# 数据目录必须**只有空壳**。data\ 是用户的地盘，而升级时用户最自然的做法就是把新 zip
# 解压到旧文件夹上覆盖 —— 所以包里多带任何一个数据文件，都会在升级那一刻盖掉他自己的东西。
# 2026-10 就是这么出事的：包里带了 config\api-config.json 的空模板，一覆盖就把用户填好的
# API 地址/密钥/模型名清空（而"升级只覆盖程序文件、data\ 归用户"本来是打包脚本自己定的规矩）。
# 现在这里**没有任何例外**：data\ 各格除 desktop.ini 与 README.txt（我们放的说明）之外，
# 出现任何文件都直接中止打包。比原来更严 —— 宁可打包失败，也不让用户的数据被覆盖。
foreach ($d in @('data\config', 'data\profile', 'data\sessions', 'data\reading', 'data\runtime', 'data\toolbox')) {
  $full = Join-Path $StageDir $d
  if (Test-Path $full) {
    Get-ChildItem $full -Recurse -File -Force -EA SilentlyContinue |
      Where-Object { $_.Name -ne 'desktop.ini' -and $_.Name -ne 'README.txt' } |
      ForEach-Object { $bad += "$($_.FullName) （data\ 下只允许空目录与说明文件）" }
  }
}
# ── builtin\ 里只允许内置教程这一本 PDF（2026-10-21 起）────────────────────
# 2026-10 之前这里写的是"builtin\ 必须完全为空"，原因是那个位置曾经放着**作者的私人图谱**
# （本地打包带出去、CI 打包反而躲过）。那条教训的实质是"不许有来历不明的文件"，
# 所以现在改成**按文件名白名单**：只认我们刚刚拷进去的那一本教程，别的一律中止。
# 白名单之外不再有任何例外；"跟源文件比 SHA256"这种校验不要加回来 ——
# 副本就是从源文件拷来的，跟自己比永远通过，等于没比（2026-10 已经踩过）。
$builtinFull = Join-Path $StageDir 'builtin'
if (Test-Path $builtinFull) {
  $stray = @(Get-ChildItem $builtinFull -Recurse -File -Force -EA SilentlyContinue |
    Where-Object { $_.Name -ne 'coread-tutorial.pdf' })
  if ($stray.Count) {
    $stray | Select-Object -First 5 | ForEach-Object { $bad += "$($_.FullName) （builtin 里只允许内置教程 PDF）" }
  }
  if (-not (Test-Path (Join-Path $builtinFull 'coread-tutorial.pdf'))) {
    $bad += "$builtinFull （内置教程 PDF 不在包里）"
  }
}

# 按**文件名**再挡一道：这些是"真实阅读数据"性质的产物，任何位置都不许出现。
# 为什么按名字挡而不是靠扩展名：它们是 .json，跟随包分发的正常产物没法区分。
# 为什么需要这道锁：它们被 .gitignore 排除，本地存在、CI 不存在 ——
# 一旦有人（包括未来的我）手滑把 test\ 加回某个白名单，本地打包就会把作者的
# 读书笔记发出去，而 CI 打包看不出来，两边行为不一致、极难察觉。
# 2026-10 起这些文件整体搬到了 test\（不在打包路径上），所以这里**取消所有例外**：
# 出现即中止，不再有"某处合法"的说法。
foreach ($name in @('knowledge-graph-results.json', 'knowledge-graph-demo.json',
                    'judge-real-cases.json', 'judge-real-results.json',
                    'judge-real-results.with-xuezuogong.json',
                    'xuezuogong-rebuilt-discussions.json',
                    '_l3_sample.txt',
                    # 这两个虽是 git 里的正式夹具，但内容含作者真实提问与划线，且它们在包里
                    # 没有消费者 —— 一旦有人把拷贝那段加回来，这里就拦住。
                    'smoke-stack-sequences.json', 'judge-smoke-cases.json',
                    'derive-knowledge-graph-inject.json')) {
  Get-ChildItem $StageDir -Recurse -File -Force -Filter $name -EA SilentlyContinue |
    ForEach-Object { $bad += "$($_.FullName) （真实阅读数据，不应随包分发）" }
}

if ($bad.Count) {
  Write-Host '❌ 发现不该打包的内容，已中止：' -ForegroundColor Red
  $bad | Select-Object -First 15 | ForEach-Object { Write-Host "   $_" }
  exit 1
}
Write-Step '✅ 无个人数据、无密钥、无备份残留'

# ── 6. 压成 zip（用 .NET，确保条目路径是正斜杠）──────────────────────
Write-Host "`n--- 压缩 ---"
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
if ($Test) { $zipPath = Join-Path $OutDir "CoRead-$ver-test-$testId.zip" }
else { $zipPath = Join-Path $OutDir "CoRead-$ver-portable.zip" }
Remove-Item $zipPath -Force -EA SilentlyContinue

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
# 2026-12 起：zip 里统一套一层顶层文件夹 CoRead-<版本>\。
# 为什么：用户把 zip 解到 D:\ 时得到的应该是 D:\CoRead-<版本>\ 一个文件夹，
# 而不是 Start-CoRead.vbs / internal\ / extension\ 等一堆文件直接散在 D:\ 根上。
# 用 ZipArchive 手写前缀（不换 StageDir：后面的明细校验与说明还要用这个暂存目录）。
if ($Test) { $zipRoot = "CoRead-$ver-test-$testId" } else { $zipRoot = "CoRead-$ver" }
$archive = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $null = $archive.CreateEntry("$zipRoot/")
  foreach ($d in @(Get-ChildItem -LiteralPath $StageDir -Recurse -Directory -Force)) {
    $rel = $d.FullName.Substring($StageDir.Length + 1).Replace('\', '/')
    $null = $archive.CreateEntry("$zipRoot/$rel/")
  }
  foreach ($f in @(Get-ChildItem -LiteralPath $StageDir -Recurse -File -Force)) {
    $rel = $f.FullName.Substring($StageDir.Length + 1).Replace('\', '/')
    $null = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $f.FullName, "$zipRoot/$rel", [System.IO.Compression.CompressionLevel]::Optimal)
  }
} finally { $archive.Dispose() }

$rawSize = (Get-ChildItem $StageDir -Recurse -File | Measure-Object Length -Sum).Sum
$zipSize = (Get-Item $zipPath).Length
Write-Step ("解压后 " + [math]::Round($rawSize / 1MB, 1) + " MB  →  zip " + [math]::Round($zipSize / 1MB, 1) + " MB")

# 校验 zip 内容
#
# ⚠️ 这里有个跨 PowerShell 版本的坑，CI 上踩过一次：
#   $_.FullName 返回的分隔符方向**随 PS 版本而变**。
#   同一个 zip，用 PowerShell 5.1（本地）读出来是 'internal/node.exe'，
#   用 PowerShell 7（GitHub Actions 用的）读出来是 'internal\node.exe'。
#   而下面 $need 清单里写的是 Windows 反斜杠，于是 5.1 下全对、7 下全 MISS，
#   报"zip 里缺 13 个关键文件"——实际包是好的，只是字符串没对上。
#   修法：比较前把两边都归一化成反斜杠，与 PS 版本无关。
$zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
$names = @($zip.Entries | ForEach-Object { $_.FullName.Replace('/', '\') })
# 顶层只允许有 CoRead-<版本>\ 这一个文件夹（用户解压出来得到的是一个文件夹，不是散在目标目录里的一堆文件）
$outside = @($names | Where-Object { $_ -ne ($zipRoot + '\') -and -not $_.StartsWith($zipRoot + '\') })
if ($outside.Count -gt 0) { $zip.Dispose(); Fail ("zip 顶层出现了包根之外的东西：" + (($outside | Select-Object -First 3) -join '、')) }
$names = @($names | ForEach-Object { if ($_.StartsWith($zipRoot + '\')) { $_.Substring($zipRoot.Length + 1) } else { $_ } })
Write-Host "`n--- zip 校验 ---"
$need = @(
  # 用户直接面对的（入口现在是 .vbs，在 internal 下；包根只有说明文件）
  'README-FIRST.txt',
  # internal 里的程序与说明
  'internal\node.exe',
  'Start-CoRead.vbs',
  'internal\tray.ps1',
  'internal\stop.bat',
  # 升级通道：包根的入口 + 它调用的脚本。缺任何一个，用户就只能回到"解压覆盖"的老办法，
  # 而那个办法会攒下旧版本残留（这正是 2026-11 加更新脚本要治的病）。
  'Update-CoRead.cmd',
  'internal\update.ps1',
  # 托盘「检查更新」的独立进程脚本：缺了菜单项只会弹一句"无法自动更新"。
  'internal\self-update.ps1',
  # coread:// 链接协议的处理脚本（连接页的「启动 CoRead」「打开程序文件夹」用它）。
  'internal\coread-protocol.vbs',
  # 更新包的验签公钥：缺了 update.ps1 会拒绝更新（它必须随更新器一起被拷到临时目录）。
  'internal\release-public-key.xml',
  'internal\instructions-zh.txt',
  'internal\agent\index.js',
  'internal\agent\AGENT.md',
  'internal\agent\lib\paths.js',
  'internal\agent\lib\l3-tasks-graph.js',
  'internal\agent\lib\main-turn-graph.js',
  'internal\agent\lib\guided-reading-graph.js',
  'internal\agent\lib\onward-reading-graph.js',
  'internal\agent\lib\onward-reading-prompts.js',
  'internal\agent\lib\langsmith-trace.js',
  'internal\agent\lib\usage-funnels.js',
  'internal\agent\node_modules\langsmith\package.json',
  'internal\agent\node_modules\@langchain\langgraph\package.json',
  'internal\agent\node_modules\@langchain\core\package.json',
  'internal\extension\shared\onward-handoff-model.js',
  'internal\extension\shared\guided-reading-model.js',
  'internal\extension\shared\source-popover-position.js',
  'internal\extension\shared\reading-source-preview.js',
  'internal\extension\shared\reader-format.js',
  'internal\extension\shared\translate-protocol.js',
  'extension\manifest.json',
  'extension\reader-appearance.js',
  'extension\reader-ebook.js',
  'extension\vendor\foliate\epub.js',
  'extension\vendor\foliate\epubcfi.js',
  'extension\vendor\foliate\mobi.js',
  'extension\vendor\foliate\LICENSE',
  'internal\agent\models\local-embedding\bge-small-zh-v1.5\onnx\model_quantized.onnx',
  'internal\agent\models\local-training\python\python.exe',
  'internal\agent\models\local-training\model\model.safetensors',
  'internal\agent\lib\embedding-train.py',
  'internal\agent\lib\embedding-train-loss.py',
  'internal\agent\lib\embedding-training-recipe.json',
  'internal\agent\lib\embedding-training-recipe.js',
  'internal\agent\models\local-embedding\node_modules\onnxruntime-node\bin\napi-v3\win32\x64\onnxruntime_binding.node',
  # 面向用户的维护脚本：说明书写着让用户跑迁移，缺一个用户就卡死在那一步。
  # 写进校验清单是为了让"脚本没进包"这种静默缺失在打包时就炸出来，而不是等用户撞上。
  'internal\agent\scripts\migrate-data-layout.mjs',
  'internal\agent\scripts\backup-chat.mjs',
  'internal\agent\scripts\chat.db.diag-wal.mjs',
  # 读者向量补建：agent\lib\reader-vector-sync.js 在启动时 import 它，缺了 agent 与 receiver 都起不来。
  'internal\agent\scripts\build-reader-vectors.mjs',
  'internal\receiver\index.js',
  # 内置教程的投放模块：receiver\index.js 在启动时就 import 它，缺了 = 本机服务起不来
  #（2026-10-21 真漏过一次：包能打出来，一启动就 ERR_MODULE_NOT_FOUND）。
  'internal\receiver\guide-book.js',
  # QQ 接入（NapCat 直连）：receiver\index.js 启动时 import 它；缺了 receiver 起不来。
  'internal\receiver\qq-bridge.js',
  # QQ 语音收发：bridge 启动时 import 它；缺了 receiver 起不来。
  'internal\receiver\qq-voice.js',
  'internal\receiver\qq-napcat.js',
  'internal\receiver\qq-host.js',
  'internal\receiver\qq-host-env.js',
  'internal\receiver\qq-host-state.js',
  'internal\receiver\online-mode-status.js',
  'internal\receiver\reading-export.js',
  'internal\receiver\reading-snapshot-viewer.js',
  'internal\receiver\qq-autoshare.js',
  'internal\receiver\qq-conversation-guard.js',
  'internal\receiver\vendor\marked.umd.cjs',
  # 数据目录（程序运行时往这里写；空壳随包分发，2026-10 重构后数据在包根 data\）
  # 注意：**只有空目录才会在 zip 里有条目**。有内容的目录不会单独出现，
  # 要校验就直接写里面的文件名（写成 'data\config\' 会假报 MISS —— 实测踩过）。
  # 反过来：data\config\ 是空的，所以它**有**目录条目；builtin\ 里现在有教程 PDF，
  # 所以它下面按文件名校验（见清单里 builtin\coread-tutorial.pdf 那条）。
  'data\README.txt',
  # data\config\ 现在是**空目录**（包里不再带 api-config.json，见第 3 步的注释）——
  # 只有空目录才会在 zip 里有条目，所以要写成目录名本身。
  'data\config\',
  'data\profile\',
  'data\sessions\',
  'data\reading\',
  'data\runtime\',
  'data\toolbox\',
  # builtin\ 里有内置教程 PDF（2026-10-21 起；它不是空目录了，所以校验的是文件本身）。
  # 少了它，用户装完看不到教程 —— 而这一点在界面上看不出来（书库里就是没有那一本）。
  'builtin\coread-tutorial.pdf',
  # 图标（托盘用）
  'assets\icons\coread.ico',
  # 插件图标
  'extension\icons\icon128.png',
  # 自检页（2026-11）：Chrome 137 起自动化浏览器装不进未打包扩展，AI 助手没法自己验，
  # 于是让扩展在用户真实环境里自己跑一遍、把报告写给助手读。**它必须进包**——
  # 少了它，出问题时又回到"用户口述现象、助手猜"的老路（上一轮就是这么踩的）。
  'extension\selfcheck.html',
  'extension\selfcheck.js'
)
if ($Test) { $need += 'TEST-BUILD.txt' }
$missing = 0
foreach ($n in $need) {
  if ($names -contains $n) { Write-Step "OK   $n" } else { Write-Step "MISS $n"; $missing++ }
}
# reader-format.js 的落点随扩展布局而变：2.0.8 及之前是 extension 根，拆分后在 extension\shared\.
if (-not (($names -contains 'extension\reader-format.js') -or ($names -contains 'extension\shared\reader-format.js'))) {
  Write-Step 'MISS extension\reader-format.js（或 extension\shared\reader-format.js）'; $missing++
}
$zipCount = $zip.Entries.Count      # 必须**先**取，下面 Dispose 之后 Entries 就空了
$zip.Dispose()
if ($missing) { Fail "zip 里缺 $missing 个关键文件" }

Write-Host "`n=== 完成 ===" -ForegroundColor Green
Write-Host "  $zipPath"
Write-Host ("  " + $zipCount + " 个条目" )
if ($Test) { Write-Host '  测试包：没有修改任何版本号，扩展来自当前工作区；仅用于测试，不要上传发布源。' -ForegroundColor Yellow }
