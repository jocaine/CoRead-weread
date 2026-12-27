# 发版流程

## 版本号在哪

这里有两个版本号，各管各的，**不要求相同**：

| 文件 | 管什么 | 谁读它 |
|---|---|---|
| `receiver/package.json` 的 `version` | Windows 后台程序版本 | 便携包 zip 名字（`pack-portable-zip.ps1`）、发版 tag 校验（GitHub Actions）、扩展 `/ping` 读到的 `desktopVersion`、自动更新清单 `latest.json` |
| `extension/manifest.json` 的 `version` | 浏览器扩展版本 | Chrome 判断插件要不要更新、扩展的更新说明 |

**推 tag 时，tag 必须等于 `v` + `receiver/package.json` 的 version。** 版本单双号规则：**前端扩展版本最后一段保持奇数，后台版本最后一段保持偶数**（`extension-source.cjs` 与 `pack-portable-zip.ps1` 各自校验）。例如扩展 `2.1.1`、后台 `2.1.0`。

### 怎么进位

| 改了什么 | 新版本 |
|---|---|
| 修 bug、改文案、微调 | `0.3.0` → `0.3.1` |
| 加了新功能 | `0.3.1` → `0.4.0`（末位归零） |
| 大改、不兼容 | → `1.0.0` |

> **⚠️ 0.3.2 的实际情况（2026-10-06 记录）**：这一版**不是**小修 —— 它带了一个
> **不兼容改动**：用户数据从 `internal\` 下搬到了包根 `data\`，启动入口也从
> `01-START-CoRead.bat` 换成了 `Start-CoRead.vbs`（2026-10-07 起在**包根**，不在 `internal\` 下）。按上面那张表，
> 这类改动本该进次版本号或更高；这一版按发版时的决定出的是 0.3.2（补丁位）。
> 留这条记录是为了让以后翻历史的人知道：**0.3.2 不是"改了几个字"**。
>
> 对老用户的实际影响：升到 0.3.2 后程序按新位置找数据，而他的记录还在
> `internal\` 下 → 界面上表现为"记录全空了"，必须跑一次数据迁移
> （见下面「老用户升级：跑一次迁移」一节）。
>
> **下次再动数据布局时，先想清楚版本号要不要跟着进位**，并把这条记录一起更新。

---

## 默认只更新 Windows 后台

先看已上架的页面能否把请求发出来、把结果显示出来。能做到就只动后台。确实需要界面改动时，同一需求先单独提交能让旧扩展继续工作的后台，再单独提交 `extension/`，两次提交可以留在同一个主分支。准备送审时才提高扩展版本。

本机提交检查只看这次选中的文件。扩展和后台一起选中会停止提交，文件和选择都保留。新下载的仓库如未配置其他提交检查，可在仓库根运行一次 `git config --local core.hooksPath .githooks`，让这个仓库在提交前自动检查。已有检查时把 `.githooks/pre-commit` 接入原有流程，避免覆盖原设置。

改动两端传递的内容后，提交前运行 `node --test agent/test/desktop-extension-compat.test.js`。它按 `installer/extension-release.json` 取出当前上架版和仍接收更新的旧版本，用这些页面提交请求、打开结果和查询更新。打包时还会检查实际随包的页面和程序。旧页面失败就先修兼容问题。

| 这次要交付什么 | 怎么发 | 用户会看到什么 |
|---|---|---|
| 代读提示词、模型调用、检索等后台改动，旧扩展仍能提交和显示结果 | 只提高 `receiver/package.json` 的版本。保持扩展版本与 `installer/extension-release.json` 一致 | 已装扩展的用户只更新 Windows 程序，商店不用重新送审 |
| 新输入框、按钮、浏览器权限或旧页面无法显示的内容 | 决定送审时才提高 `extension/manifest.json` 的版本，同时更新配套后台版本 | 另出商店包。新界面要等用户装上新版扩展才会出现 |

便携包保留 `extension\`，供首次手动安装和桌面更新器读版本。扩展版本未变时，打包只取 `installer/extension-release.json` 记录的那次提交。即使开发目录有新页面也不会混进去。取不到该提交、扩展版本倒退或随包代读检查失败时停止打包。

前后端共用的模块只在 `extension/shared/` 写一份（前端直接用；后台只引用这一目录）。打包时脚本把它复制到包内 `internal/extension/shared/`，后台运行不依赖已上架扩展里的同名文件。后台引用 `extension/` 下其它文件、或引用不存在的共用文件，打包直接中止；`agent/test/backend-extension-decoupling.test.js` 在开发时也拦。

本地双击 `installer\Build-Release.cmd`，产物在 `installer\build\out\`。扩展未升版时跳过商店包，目录里的历史包保留。单独执行 `node installer/pack-store-extension.cjs` 可显式重建同版商店包。

### 统计服务配置随包内置

便携包打包时会把统计服务地址和上传密钥写入 `internal\agent\lib\analytics-defaults.json`，用户首次启动且没关闭过统计时默认开启。密钥只在打包时注入，不提交进仓库：

- **本地打包**：读取本机 `data\config\env` 的 `COREAD_ANALYTICS_ENDPOINT` / `COREAD_ANALYTICS_KEY`，同名环境变量优先。
- **GitHub Actions 发版**：在仓库 Settings → Secrets and variables → Actions 添加 Secret `COREAD_ANALYTICS_KEY`（必填，否则正式包打包中止）；接收地址默认 `https://aipitabox.site/analytics/events`，可用 Variable `COREAD_ANALYTICS_ENDPOINT` 覆盖。
- 测试包缺密钥时只警告、继续打包，包内不含统计配置。

### 打测试包（不升版本号、不发版）

前端、后端可以分开打测试包，都不改任何版本号：

**后端便携测试包**（完整包，测后台改动）

- 双击 `installer\Build-Test.cmd`，或运行 `powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1 -Test`
- 产物：`installer\build\test\CoRead-<后台版本>-test-<YYYYMMDD-HHmmss>.zip`，包内顶层目录同名
- 结构和正式便携包一致（`internal\` + `extension\`）；扩展沿用正式打包规则：扩展版本未变时取已上架快照，扩展升版时才取当前工作区
- 包根 `TEST-BUILD.txt` 写明测试包标识、打包时间、Git 提交与未提交改动；同一秒重复打包会自动加 `-2`、`-3`

**前端扩展测试包**（只有扩展，小包，测界面/扩展改动）

- 双击 `installer\Build-Test-Extension.cmd`，或运行 `node installer\pack-store-extension.cjs --test`
- 产物：`installer\build\test\CoRead-<扩展版本>-extension-test-<YYYYMMDD-HHmmss>.zip`
- 内容是当前工作区 `extension\` 的文件（`manifest.json` 在 zip 根），不改扩展版本、不生成也不覆盖商店包
- 解压到单独文件夹，在 Chrome 扩展页点「加载已解压的扩展程序」选那个文件夹

共同点：

- 不改 `receiver/package.json`、`extension/manifest.json`、`installer/extension-release.json`，不生成商店包、不上传任何发布源
- 文件名和官方更新器规则（`CoRead-<版本>-portable.zip`）不同，拖给 `Update-CoRead.cmd` 会被拒绝；只能手动解压使用。后端测试包需要保留数据时，把旧安装的 `data\` 整个复制进去
- 测试包里的版本号仍是当前仓库版本，所以官方更新检查会把它当成这个版本（不会自动升到正式版；以后正式版出了更高版本，检查更新会提示）
- 也可以在 GitHub Actions 的 `Release` 工作流里手动点 `Run workflow` 打测试包：和正式发版是**同一个工作流、同一套检出和打包步骤**，手动触发时跳过 tag 校验、OSS 上传和建 Release，同时打出上面两个测试包，作为该次运行的附件保留 7 天（外层是 GitHub 打包的 zip，里面才是测试包）。工作流文件推到默认分支后才有手动按钮；手动运行永远不会发版
- 本地 `installer\build\test\` 里的测试包会一直累积，确认不要了就手动删旧 zip；GitHub 附件 7 天后自动清理

### 推送发版标签

先挑选本次要发布的文件加入提交，包括新增的后台文件。下面用后台从 2.0.20 升到 2.0.22 举例，标签要与实际后台版本一致。

```powershell
git diff --cached --stat
git commit -m "release: v2.0.22"
git tag v2.0.22
git push origin main v2.0.22
```

`.github/workflows/release.yml` 自动校验版本、上传国内下载源并把原始压缩包挂到 GitHub 发布页。Windows 包 `CoRead-<后台版本>-portable.zip` 解压后带一层目录。仅扩展升版时另附 `CoRead-<扩展版本>-browser-store.zip`，内含顶层 `manifest.json`，可直接交商店审核。商店包不参与桌面自动更新。

### 确认新版扩展后

只在确认新版扩展已上架时做一次。把实际送审的压缩包解到一个空目录，按当时发版标签记录来源，以下路径和标签仅是示例。

```powershell
node installer/extension-source.cjs --record v2.0.22 test/scratch/approved-extension
```

脚本比对文件清单和内容，记录 Windows 换行差异，把上一版和更早仍受支持的版本保留在 `previous`（继续接收后台更新的旧扩展清单）。核对并单独提交 `installer/extension-release.json`，后续只升后台即可。只有明确停止支持某个版本时才从清单移除。登记本身不会改动页面或上传文件。

**更新器同时认两种 zip 形状**：新包（带顶层 `CoRead-<版本>\` 文件夹）与 2.0.6 及更早的老包（平铺）。但老包里的**旧更新器**只认平铺的 zip——从 2.0.6 及更早版本升到带顶层文件夹的新版时，用户需要手动解压新 zip、得到 `CoRead-<版本>` 文件夹，再把旧目录的 `data\` 整个搬进去（旧程序目录可删）。

### 国内下载源（阿里云 OSS）

用户侧的版本检查和安装包下载都走这里，不再访问 GitHub：

```
https://coread-real.oss-cn-beijing.aliyuncs.com/releases/latest.json
https://coread-real.oss-cn-beijing.aliyuncs.com/releases/extensions/<扩展版本>.json
https://coread-real.oss-cn-beijing.aliyuncs.com/releases/packages/<后台版本>.json
https://coread-real.oss-cn-beijing.aliyuncs.com/releases/CoRead-<后台版本>-portable.zip
```

**发布签名（2026-12 起，发版必须）**：每份清单旁边都有一份同名 `.sig`（base64 的 RSA-4096 / SHA-256 签名，签的是清单原始文本）。扩展内置公钥（`extension/release-public-key.js`），下载前先验证 `extensions/<版本>.json.sig`；`update.ps1` 内置公钥（`release-public-key.xml`），解压前用 `packages/<后台版本>.json.sig` 验签，再核对 zip 的大小与 SHA-256，任何一步不过都拒绝更新。

- 首次配置钥匙：`node installer/publish/signing-keygen.mjs --private-key <仓库外的 pem 路径>`，会写出两个公钥文件（入库），私钥自己离线备份；把私钥全文放进 GitHub Repository Secret `RELEASE_SIGNING_PRIVATE_KEY`。本地发版可传 `--key <pem 路径>`，不要把私钥放进仓库或聊天记录。
- 私钥推出来的公钥必须与扩展内置公钥一致，否则发布脚本直接拒绝；轮换钥匙要重新提交公钥并发新版，旧安装里的更新器只认旧公钥，需要让用户手动装一次新包。
- **每个扩展版本配哪个 Windows 程序**：新版扩展（2.0.2 起）拿自己 `extension/manifest.json` 里的 `version`，去读 `releases/extensions/<该版本>.json`。这份配套清单是 `{ "extensionVersion": "...", "desktop": { version, file, size, sha256 } }`，`desktop.version` 就是这次发版的 Windows 后台版本。扩展据此只下载与自己配套的后台版本，不会因为 `latest.json` 更新而被推着升级到不配套的新后台。旧版扩展只认 `latest.json`，所以 `latest.json` 继续保留为“最新 Windows 程序”清单。两个 JSON 清单都以 `Cache-Control: no-store` 上传；ZIP 按版本命名、长缓存，从不覆盖。
- 同一扩展以后配新版后台时，更新它和上面列出的兼容旧版各自的 `extensions/<扩展版本>.json`。其余版本不动。发布前会核对实际打包目录与仓库里的版本是否一致。
- 上传脚本：`installer/publish/index.mjs`（CI 里先 `npm ci --prefix installer/publish`）。它只在发版时用，不进用户包。
- 本地验证清单生成（不上传）：`node installer/publish/index.mjs --dry-run`。
- 需要的 GitHub Repository Secrets：`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_BUCKET`（`coread-real`）、`OSS_REGION`（`cn-beijing` 或 `oss-cn-beijing`）、`RELEASE_SIGNING_PRIVATE_KEY`（发布签名私钥 PEM）。
- **桶权限（2026-12-27 起）**：Bucket 的读写权限设为**私有**，把 `installer/publish/bucket-policy.json` 粘到 Bucket → 权限控制 → Bucket Policy。策略两条 Allow：
  - `releases/` 下的清单与 `.sig`（`latest.json`、`extensions/*`、`packages/*`）对所有匿名请求可读 —— 体积很小，旧版扩展也要靠它们查版本；
  - `releases/CoRead-*.zip`（完整包与差量包）只对 `User-Agent` 以 `CoRead-` 开头（`CoRead-Client/*` 浏览器扩展、`CoRead-SelfUpdate` 本机自动更新、`CoRead-Updater`、`CoRead-Publisher` 发版脚本）的请求可读。地址栏直接打开、curl、爬虫没有这些 UA，读 zip 返回 403。
- 生效顺序：先把带 `prepareDesktopDownload` 的扩展版本发上商店并等用户更新，再启用 Bucket Policy。旧扩展下载整包时带的是浏览器自己的 UA，会 403；已有 Windows 程序走自动更新（`self-update.ps1` 一直发 `CoRead-SelfUpdate`）不受影响。
- 这条规则**不是强鉴权**：`User-Agent` 是写在客户端里的公开字符串，任何人手动伪造都能过。它挡的是地址栏裸链和顺手抓链的爬虫；要做到“只有我们的插件能读”，需要自建服务端签发预签名 URL。
- 启用后可以这样验证：
  `curl -I -A 'Mozilla/5.0' https://coread-real.oss-cn-beijing.aliyuncs.com/releases/CoRead-<版本>-portable.zip` → 403；
  `curl -I -A 'CoRead-Client/2.0.8' https://coread-real.oss-cn-beijing.aliyuncs.com/releases/CoRead-<版本>-portable.zip` → 200；
  不带自定义 UA 请求 `/releases/extensions/<版本>.json` → 200。
- 换域名/换存储时，要同步改 `extension/desktop-update.js` 里的 `releaseBase`、`releaseHost` 和 `extension/manifest.json` 的 `host_permissions`，并同步 `installer/publish/bucket-policy.json` 里的桶名。

---

## 仓库与远程（fork 工作流）

这个仓库是 **fork**：上游是 `lexielin99-code/CoRead-weread`，
自己的 fork 是 `jocaine/CoRead-weread`。

```
origin    → https://github.com/jocaine/CoRead-weread.git          （自己的 fork，推送目标）
upstream  → https://github.com/lexielin99-code/CoRead-weread.git  （上游，只读）
```

| 想做什么 | 命令 |
|---|---|
| 推自己的改动 | `git push origin main` |
| 拉上游的新提交 | `git fetch upstream && git merge upstream/main` |
| 给上游提改动 | 在 GitHub 上开 Pull Request（fork → upstream） |

CI 与 Release 都跑在**自己的 fork** 上，页面上看：
https://github.com/jocaine/CoRead-weread/actions

### 本仓库的 git 配置里有两条"解药"，别删

这台机器的全局 gitconfig 里有一条加速规则：

```ini
[url "https://gitclone.com/"]
	insteadOf = https://
```

它把所有 `https://` 地址改写成 `gitclone.com`（只读镜像），后果是**推送必然 502**。
（顺带说明：这个镜像只支持读取，不支持推送。）

**实测结论：`insteadOf` 是"最长匹配前缀优先"，所以仓库级的规则能盖住全局的。**
本仓库的 `.git/config` 里因此放了两条针对性配置：

```ini
; 用一条更长的、指向自己的规则盖住全局改写 → 推送才走 GitHub 真身
[url "https://github.com/jocaine/CoRead-weread"]
	insteadOf = https://github.com/jocaine/CoRead-weread

; 这台机器直连 github.com:443 不通（Ping 通但 TLS 被重置），走本地代理
[http "https://github.com"]
	proxy = http://127.0.0.1:7897
```

**换了新机器/新克隆要重新加这两条**，否则会看到 gitclone 的 502 或
`Failed to connect to github.com port 443`。

> 曾考虑过的两个办法都**实测无效**，别再试：
> · 命令行写完整地址（`git push https://github.com/...`）——`insteadOf` 对命令行
>   给的地址**同样生效**，照样被改写到镜像
> · 在仓库里加"把 github 映射成它自己"的更短前缀——`insteadOf` 是前缀替换，
>   全局规则先把 `https://` 换掉了，后面再匹配已经没意义

**去 https://github.com/jocaine/CoRead-weread/actions 看进度**，
失败的话日志里会写清哪一步出错。

> 目前这条链路**尚未实跑验证过**（写好后还没推过 tag）。第一次推 tag 时留意一下
> Actions 页面，如果报错把日志发出来。

---

## 本地手动打包（不开 CI 时）

```powershell
# 在仓库根目录
powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1

# 产出：installer\build\out\CoRead-<版本>-portable.zip
```

然后去 https://github.com/jocaine/CoRead-weread/releases/new
建 Release：填 tag（`v0.3.1`）、标题、说明，把 zip 拖进附件区，发布。

**还必须把同一个 zip 传到国内源**，否则扩展检查不到这个版本（GitHub 只是留档，用户不走这里）：

```powershell
npm ci --prefix installer\publish
$env:OSS_ACCESS_KEY_ID = '<你的 AccessKey ID>'
$env:OSS_ACCESS_KEY_SECRET = '<你的 AccessKey Secret>'
$env:OSS_BUCKET = 'coread'
$env:OSS_REGION = 'cn-beijing'
# 发布签名：用 --key 指向仓库外的私钥，或先设 $env:RELEASE_SIGNING_PRIVATE_KEY = Get-Content -Raw <pem 路径>
node installer\publish\index.mjs --key C:\Users\<你>\.coread\release-signing-key.pem
```

密钥不要写进仓库、不要贴进聊天；跑完把环境变量清掉。

### 打包脚本的可选参数

| 参数 | 用途 |
|---|---|
| `-NodeDir <目录>` | 用一个已含 `node.exe` 的目录，**不联网下载**（CI 用这个） |
| `-NodeVersion v24.15.0` | 指定要下载的 Node 版本 |
| `-OutDir <目录>` | 换输出目录 |
| `-Test` | 打后端便携测试包：不升版本号，扩展沿用正式打包规则，输出到 `installer\build\test\CoRead-<版本>-test-<时间>.zip`（也可直接双击 `Build-Test.cmd`；前端扩展测试包用 `Build-Test-Extension.cmd`） |
| `-WriteFolderLabels` | 生成 desktop.ini 中文显示名（**仅对自解压包有意义**，zip 解压会丢属性，见下） |

### 打出来的包里有什么

```
CoRead-<版本>-portable\
├── README-FIRST.txt         一分钟上手
├── Update-CoRead.cmd        ★升级时用：把新 zip 拖到它上面（2026-11 起）
├── data\                    用户数据（**只有空目录壳 + README.txt**，不含任何配置文件）
├── extension\               浏览器插件
├── Start-CoRead.vbs         ★用户双击这个启动（为什么不是 .bat 见下）
├── internal\                程序本体（入口不在这一格里）
│   ├── node.exe  tray.ps1  stop.bat  update.ps1  self-update.ps1  coread-protocol.vbs
│   ├── release-public-key.xml  instructions-zh.txt
│   └── agent\  receiver\
├── builtin\                 空目录（2026-10 起不再随包分发图谱文件）
└── logs\                    空目录（托盘与子进程的日志）
```

**入口为什么是 `.vbs` 而不是 `.bat`**：`.bat` 必被 cmd.exe 执行，而 cmd 是控制台程序 ——
双击一定闪黑窗口（旧版还会停 8 秒）。`.vbs` 由 `wscript.exe`（GUI 程序）执行，
零窗口，托盘因此能完全隐藏启动。2026-10 起删掉了 `01-START-CoRead.bat` 那层包装
与数字前缀。

打包会检查随包扩展能否完成视频和从这里代读，还会检查 **`.ps1` 的 UTF-8 BOM**、
**`.bat`/`.vbs` 纯 ASCII 检查**，以及**敏感数据闸门**
（`*.db`、`*.jsonl`、`*.env`、含 `sk-` 的配置、`data\` 下任何文件）。
zip 校验清单里现在包含 `Start-CoRead.vbs`（包根）、`data\README.txt` 与 `data\` 各格，
少了会报 MISS。

### 本地怎么跑开发版

**和便携包同一个入口，同一个托盘**（2026-10 统一，理由见 `distribution-design.md` §6.4c）：

```powershell
# 在仓库根
.\Start-CoRead.vbs           # 双击也行：起托盘 + receiver + agent，全程后台、零窗口
# 退出：右键托盘图标 → 退出 CoRead（会先让 agent 保存记忆）
```

差异只有两处，由 `tray.ps1` 自动判断（判定信号：程序目录里有没有 `node.exe`）：

| | 便携包 | 开发目录 |
|---|---|---|
| node | 自带 `internal\node.exe` | PATH 里的 `node` |
| agent 输出 | `logs\agent.out.log` | 同样 `logs\agent.out.log` |

开发时**没有** `> ` 前台提示符（刻意如此：让开发也走生产那条启停路径）。
临时要看前台 REPL 时，先从托盘退出，再单独 `node agent\index.js`。

### 更新脚本（2026-11 起随包分发）

**用户怎么用**：把新下载的 zip 拖到包根 `Update-CoRead.cmd` 上（或双击它、在弹框里选 zip）。
它调用 `internal\update.ps1`，先核对来源和内容、解压，再停机、检查文件占用、替换程序并复核。

完整更新会比较随包扩展的文件列表和每个文件的内容，完全一致就保留原目录，同版本缺失或损坏仍会修复。差量更新只发送变化的文件。只有手动加载目录且目录内容已更新时才需要重新加载。商店安装的扩展由商店更新。首次升到这版时运行的仍是用户电脑里的旧更新器，可能还会显示原来的重载提示。

**侧栏也能一键更新（2026-12 起；2.0.16 之后托盘不再放重复入口）**：浏览器侧栏「连接与更新」→「检查 Windows 更新」→「一键更新」。
扩展先请求本机 receiver 的 `/desktop/self-update`，由它拉起独立进程 `internal\self-update.ps1`：取 `releases/extensions/<本包扩展版本>.json`（与扩展同一份配套清单）与 `.sig` 验签 → 与当前版本比较 →
下载 `CoRead-<版本>-portable.zip` 到 %TEMP%\coread-selfupdate → 核对大小与 SHA-256 →
交给同一个 `Update-CoRead.cmd`。它不改更新规则，只省掉"手动下载 + 拖 zip"。
回归测试：`agent/test/self-update-script.test.js`（本地模拟发布源 + 测试用 RSA 钥匙）。

**连接页的 `coread://` 入口**：扩展不能自己打开任意文件夹或运行本机程序，所以
「启动 CoRead」「打开程序文件夹」两个链接由 Windows 交给本机脚本 `internal\coread-protocol.vbs`。
登记写在 `HKCU\Software\Classes\coread`（当前用户，无需管理员），托盘每次在便携包里启动时比对一遍。

**它治的是什么病**：在这之前升级只能"解压覆盖"，而覆盖**只能加文件、不能减文件**。
后果不是"占点地方"这么轻——`builtin\knowledge-graph-results.json` 就是个活样本：
2026-10 起不再随包分发，但 `agent/index.js` 的回退图**还在读它**，于是"装过老版本的人"
与"全新安装的人"跑同一个版本号，行为不一样。

**几条不能改坏的规矩**（改这个脚本前先读它头部注释）：

| 规矩 | 为什么 |
|---|---|
| `data\`、`logs\` 一个字节都不碰，只补空目录 | 那是用户几年的记录；`update-script.test.js` 会逐字节断言 |
| 先解压校验、后动老文件 | 一个没下完的 zip 不该把用户唯一的程序目录清掉 |
| 删之前先做占用预检，有占用就整体中止 | 否则会留下"internal 删了、extension 没删"的半残状态 |
| 停机复用 `internal\stop.bat` | 停机哨兵路径在 `paths.js` / `tray.ps1` / `stop.bat` 三处有约定，不许出现第四份 |
| 根目录里不认识的文件只报告、不删 | 可能是用户自己的笔记、快捷方式、下载的 zip |

**为什么入口是 `.cmd` 而不是像启动那样用 `.vbs`**：启动要零窗口，升级要看得见进度和错误，
两者诉求正好相反。另外它会先把「自己 + `update.ps1`」复制到 %TEMP% 再干活 ——
它要替换的目录里就包含它自己，而 cmd 是边读边执行的，替换正在运行的 .cmd 会读到乱码。

**回归测试**：`agent/test/update-script.test.js` 造一个"攒了好几个版本残留"的老目录
（含 `builtin\` 旧图谱、老入口、老隐藏启动脚本）跑一遍，断言残留清干净、用户数据一字节未动、
递垃圾 zip 时拒绝且什么都不删。

> **鸡生蛋**：这个脚本得装在包里才有用。所以带它的那一版，用户仍然要手动覆盖一次；
> 从再下一版起才吃得到"拖 zip 升级"。发版说明里要写清这一点。

### 下载不动 node.exe 时

官方分发包在 GitHub 上，国内偶尔慢。设一个镜像前缀即可：

```powershell
$env:COREAD_NODE_MIRROR = 'https://registry.npmmirror.com/-/binary/node'
powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1
```

CI 里则在仓库 Settings → Secrets and variables → Actions → Variables
加一个名为 `COREAD_NODE_MIRROR` 的变量，值同上。

---

## ⚠️ 打包时最容易踩的三件事

1. **不要在 `installer\build\` 里运行 CoRead。**
   那是构建目录，每次打包都会被清空——你从那里跑，程序会被删、聊天记录会留在
   一个"随时会消失"的地方，而且打包时文件被占用会直接失败。
   打包脚本会检测并拦住这种情况，但最好养成习惯：**包只在这里产出，运行请解压到别处**
   （比如 `D:\CoRead`）。

2. **不要把私人数据打进包。**
   `pack-portable-zip.ps1` 用的是白名单（逐个文件指定），并且有一道敏感数据闸门：
   发现 `*.db` / `*.jsonl` / `api-config.json` 里有密钥等情况会**直接中止**。
   如果你新增了需要随包分发的文件，记得加进白名单，否则它不会进包。

3. **`.bat` / `.cmd` 与 `.vbs` 的执行部分必须纯 ASCII。**
   cmd 与 Windows Script Host 都按系统 ANSI（中文 Windows 是 GBK）读取，
   UTF-8 中文会变乱码；cmd 还是边读边执行，文中途 `chcp 65001` 会让解析错位、
   把乱码当命令执行。中文说明一律放 `.txt`。
   打包脚本会自动检查这一条（2026-11 起 `.cmd` 也在检查范围内），违规就中止。

---

## 已知限制

### zip 解压会丢掉文件夹属性

所以 `desktop.ini` 那套"中文显示名"在 zip 分发下**不生效**：资源管理器解压、
`Expand-Archive`、Shell COM 三种方式都会把文件夹属性重置成普通 Directory，
desktop.ini 于是不被读取。

更麻烦的是属性丢失后 desktop.ini 会从"隐藏"变成**可见**，用户解压完看到一堆
莫名其妙的 desktop.ini，比不加更乱。所以默认**不生成**它们
（`-WriteFolderLabels` 开关保留，给将来的自解压包用——那种能跑"解压后脚本"补属性）。

### 数据目录在包根 `data\`（2026-10 重构）

数据路径的**唯一真源是 `agent/lib/paths.js`**——agent、receiver、脚本全部 import 它，
不再各自 `path.join(__dirname, ...)`。落点：

```
<包根>\data\config\     设置：API 地址、模型名、密钥（含密钥明文）
<包根>\data\profile\    用户画像、相处规则、知识图谱（+ 会意图谱）
<包根>\data\sessions\   聊天库 chat.db、会话流水账、游标、讨论栈、停机哨兵
<包根>\data\reading\    划线标注、书库缓存（读过的章节原文）
<包根>\data\runtime\    处理状态（可随时删，启动自动重建）
<包根>\data\toolbox\    翻译记录
<包根>\builtin\         空目录（2026-10 起不再随包分发图谱文件；不属于用户，不参与备份）
<包根>\logs\            日志
```

打包时**建空目录即可**；而且**不许往 data\ 里放任何文件** —— 这条现在有闸门强制
（`pack-portable-zip.ps1` 的敏感数据检查：data\ 各格除 `desktop.ini` 与 `README.txt`
之外出现任何文件，打包直接中止）。为什么这么严：用户升级时最自然的做法就是把新 zip
**解压到旧文件夹上覆盖**，包里每多一个数据文件，都会在那一下盖掉他自己的东西 ——
2026-10 就是因为带了 `config\api-config.json` 的空模板，会把用户填好的 API Key 清空。
所以规矩不是"升级别覆盖"，而是"**让覆盖变安全**"。

`paths.js` 怎么判断包根：看 agent 是不是装在 `internal\` 下——是，则包根 = 上一级
（便携包布局）；不是，则包根 = 仓库根（开发布局）。两种布局共用同一份代码路径，
不需要环境变量、不需要构建期改写。

> 历史（别再照做）：改造前数据散在 `internal\agent\data`、`internal\agent\`（根目录）、
> `internal\receiver\inbox|books|toolbox` 五处，备份方式写的是"拷整个程序文件夹"。
> 实测代价：用户要把数据搬到新版本时得读源码才知道该拷哪些，漏拷 `chat.db` 就是空历史；
> 只补拷主库、留着旧库的 `-wal`，SQLite 会把新库回滚成空库（941 条 → 0 条，实测复现）。
> 完整记录见 `distribution-design.md` §6.4b。

### 老用户升级：跑一次迁移

```powershell
internal\node.exe internal\agent\scripts\migrate-data-layout.mjs           # 演练，只打印计划
internal\node.exe internal\agent\scripts\migrate-data-layout.mjs --apply   # 真搬
```

**为什么写 `internal\node.exe` 而不是 `node`**：便携包用户的机器上没装 Node，
自带的是 `internal\node.exe`，而它从来没被加进 PATH —— 写 `node` 的话用户会看到
「'node' 不是内部或外部命令」，然后卡在"记录是空的"这一步。
（2026-10 之前：脚本本身也不在包里，两个原因叠加，说明书写的那条命令 100% 跑不通。
现在三个面向用户的脚本由 `pack-portable-zip.ps1` 逐个点名进包，并写进了 zip 校验清单。）

规矩：先复制 → 校验字节数 → 通过才删源；关键文件（chat.db、图谱、讨论栈）留
`.pre-migrate` 备份。跑之前必须完全退出 CoRead，否则文件被占用会失败（脚本会报出来）。
迁移完旧位置可能还剩几百 MB 残渣，`--clean-legacy` 会先列清单再删。
agent 启动时会自动体检（`detectUnmigrated()`），发现旧数据没搬会在日志里提示——
**不能指望用户自己发现"记录变空了"**。

### 只发便携包（.exe 安装包路线已删除）

**分发包只有一种形态：`CoRead-<版本>-portable.zip`。** 用户解压后双击包根的 `Start-CoRead.vbs` 即可，
不需要安装、不需要管理员权限。

曾经有过一条 Inno Setup 的 `.exe` 安装包路线，2026-10-06 连同脚本一起删掉了
（`co-read.iss`、`pack-portable.ps1`、`build-installer.bat`、`verify-installer.ps1`）。
原因两条：① 未数字签名，编译出来的安装程序被火绒 HIPS 拦（报
`Setup was unable to create the directory ...\Temp\is-XXXX.tmp`），而代码签名证书要 100–400 美元/年；
② 它省下的只是"解压 + 双击"两步——装插件那步无论如何都得用户手动做（Chrome 不允许静默安装本地后端）。

需要恢复时从 git 历史取，删除前最后一次提交是 `498d8f5`；当年踩过的坑与验证结论
记在 `distribution-design.md` §6.5，恢复前值得先读。
