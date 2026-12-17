# CoRead 浏览器商店送审

**名称** CoRead — AI 共读

**商店介绍** 在阅读时提问、翻译和查上下文。CoRead 在浏览器中提供 PDF 阅读器和共读侧栏，可配合微信读书及支持的网页、视频使用。适用于 Windows。共读和本机书库需要配合 CoRead 本机程序。安装扩展后，按页面指引下载、解压并启动便携包。使用模型功能时，请在 CoRead 中配置你选用的模型服务。

**下载与支持** 安装扩展后，在「连接与更新」页点「下载 Windows 程序」，按页面指引解压并启动便携包 · [问题反馈](https://github.com/jocaine/CoRead-weread/issues)

**审核说明** 请在 Windows 上安装本扩展，并打开「连接 CoRead」。在连接页点「下载 Windows 程序」：页面会从 CoRead 的国内下载源取得便携包，弹出系统“另存为”让审核者选择保存位置；下载完成后解压，双击 `Start-CoRead.vbs`。回到连接页，看到「CoRead 已连接」后，点「打开阅读器」。可打开便携包为初次使用者准备的《CoRead 使用教程》，检查阅读器和侧栏。测试问答和翻译需要可用的模型配置，应通过商店审核备注提供测试方法。便携包内的 `extension` 文件夹用于本地安装，商店审核时无需加载那份扩展。

**权限填写依据**

| 权限 | 使用场景 |
| --- | --- |
| `storage`、`unlimitedStorage` | 保存阅读位置、扩展设置、阅读器文件和缓存。 |
| `sidePanel` | 在阅读页面旁显示共读侧栏。 |
| `tabs`、`activeTab`、`scripting` | 识别当前阅读标签页、定位已打开的阅读器，并在用户触发框选或划词时放置工具。 |
| `alarms` | 调度阅读和翻译相关的后台任务。 |
| `offscreen` | 在后台文档中解码视频声音并交给语音识别（DeepSeek API 或本地模型），不打断当前页面。 |
| `declarativeNetRequestWithHostAccess` | 仅为 CoRead 自己发往抖音、B 站媒体站的下载请求设置来源页，不改动其他页面的请求。 |
| `downloads` | 把用户主动请求的 Windows 便携包下载到用户选择的保存位置，并在下载完成后帮用户打开所在文件夹。 |
| 指定站点访问 | 从用户正在阅读的受支持页面和视频媒体站取得正文、字幕或媒体相关信息，用于共读。 |
| 本机服务访问 | 读取本机书库、提交问题并取得回复。 |
| 国内下载源访问 | 从 `coread.oss-cn-beijing.aliyuncs.com` 读取 CoRead 的公开 Windows 版本清单、下载地址、包大小和校验指纹。 |
| 按需授权的网站访问 | 用户设置自选模型地址时，为该地址单独请求权限，用于翻译等任务。 |

送审包由 `node installer/pack-store-extension.cjs` 生成，两家商店使用同一份。商店说明需配公开的隐私政策网址。提交前核对实际外发内容、使用的服务和用户同意流程，按两家商店的表单填写。使用 Windows 实机截图，至少展示连接指引与已连接后的阅读器。

获配商店扩展编号后，用正式商店版验证连接，并让 Windows 托盘识别这两个编号。旧版托盘仍只识别从本地文件夹加载的插件，商店版先从浏览器里的 CoRead 打开阅读器。验证后再发布新版便携包，补齐托盘入口。

[Chrome 提交流程](https://developer.chrome.com/docs/webstore/publish) · [Edge 提交流程](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension)
