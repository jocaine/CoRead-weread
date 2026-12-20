# 发版流程

## 版本号在哪

这里有两个版本号，各管各的，**不要求相同**：

| 文件 | 管什么 | 谁读它 |
|---|---|---|
| `receiver/package.json` 的 `version` | Windows 后台程序版本 | 便携包 zip 名字（`pack-portable-zip.ps1`）、发版 tag 校验（GitHub Actions）、扩展 `/ping` 读到的 `desktopVersion`、自动更新清单 `latest.json` |
| `extension/manifest.json` 的 `version` | 浏览器扩展版本 | Chrome 判断插件要不要更新、扩展的更新说明 |

**推 tag 时，tag 必须等于 `v` + `receiver/package.json` 的 version。** 后台版本最后一段还必须是偶数（`pack-portable-zip.ps1` 的校验）。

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

## 推荐流程：推 tag 自动发版

```powershell
# 1. 改版本号：扩展是 extension/manifest.json 的 version，Windows 后台是 receiver/package.json 的 version（最后一段必须为偶数，且 tag 要等于 v + 后台版本）
# 2. 提交
git commit -am "release: v0.3.1"
# 3. 打 tag 并推送
git tag v0.3.1
git push origin main --tags
# 4. 完事
```

推上去之后 `.github/workflows/release.yml` 会自动：
打包便携包 → 打包浏览器商店扩展包 → 校验 tag 与后台版本一致 → 上传国内下载源（先 ZIP，再 `releases/extensions/<扩展版本>.json`，最后覆盖 `latest.json`）→ 建 Release → 上传 zip。

**一次发版出两个 zip（2026-12 起）**，都在 `installer\build\out\`：

| 文件 | 是什么 | 去向 |
|---|---|---|
| `CoRead-<后台版本>-portable.zip` | 给用户的 Windows 便携包（后端 + 一份 `extension\` 目录）。**zip 里套了一层顶层文件夹 `CoRead-<后台版本>\`**：解到 D:\ 得到的是 D:\CoRead-<后台版本>\ 一个文件夹，不是散落一桌的文件 | 上传 OSS；作为 GitHub Release 附件 |
| `CoRead-<扩展版本>-browser-store.zip` | 给 Chrome / Edge 商店送审的纯扩展包（约 3 MB，`node installer\pack-store-extension.cjs` 生成）。**保持平铺**（manifest.json 必须在 zip 根，套文件夹商店不认），它是直接上传商店用的，不需要解压 | 作为 GitHub Release 附件；不上 OSS、不进自动更新 |

**两个 zip 都直接挂 GitHub Release 附件，不再传 Actions Artifacts（2026-12 起）**：GitHub 下载 artifact 时总会再套一层 zip，用户拿到"压缩包里还有一个压缩包"会懵。Release 页下载下来就是原始 zip。

**本地拿到这两个包**：Actions 是在 GitHub 的机器上打的，产物**不会自动回到本机**的 `installer\build\out\`。两条路：① GitHub Release 页直接下载两个附件（都是原始 zip，不需要登录）；② 本机双击 `installer\Build-Release.cmd`（等价于 `powershell -ExecutionPolicy Bypass -File installer\pack-portable-zip.ps1` 加 `node installer\pack-store-extension.cjs`，可追加 `-NodeDir <目录>` 等参数），产物落在 `installer\build\out\`。扩展版本号只要求三段数字（`x.y.z`）。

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
- 同一个扩展版本以后又配了更新的 Windows 程序时，会覆盖它那份 `extensions/<扩展版本>.json`；别的扩展版本各自的清单不动。
- 上传脚本：`installer/publish/index.mjs`（CI 里先 `npm ci --prefix installer/publish`）。它只在发版时用，不进用户包。
- 本地验证清单生成（不上传）：`node installer/publish/index.mjs --dry-run`。
- 需要的 GitHub Repository Secrets：`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`、`OSS_BUCKET`（`coread-real`）、`OSS_REGION`（`cn-beijing` 或 `oss-cn-beijing`）、`RELEASE_SIGNING_PRIVATE_KEY`（发布签名私钥 PEM）。
- Bucket 必须是**公共读**，否则扩展读到 403。
- 换域名/换存储时，要同步改 `extension/desktop-update.js` 里的下载源和 `extension/manifest.json` 的 `host_permissions`。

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

脚本里三道闸门会在打包**中途失败**（不是打完才发现）：**`.ps1` 的 UTF-8 BOM 检查**、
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
它调 `internal\update.ps1` 干活：停机 → 解压到 %TEMP% 并校验 → 预检占用 → 替换 → 复核 → 报告。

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
