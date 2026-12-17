# LangBot CoRead Bridge

这个 LangBot 插件把收到的纯文本消息交给同一台电脑上的 CoRead agent，并将那一轮的回答回到原聊天。消息进入 CoRead 的 `_common` 自由对话，不带书籍或视频上下文。

## 连接方式

LangBot 负责接 QQ 和收发 QQ 消息。此插件通过 CoRead 的本机 HTTP 服务提交问题，再按该问题的编号取回配对回答。`/bridge/result` 只返回指定问题的回答，并且只接受无网页来源标记的本机请求。

## 安装与配置

1. 在插件目录执行 LangBot 插件工具的构建命令 `lbp build`，将生成的包安装到 LangBot。
2. 在 LangBot 的机器人“事件路由 → 插件处理器”里启用 `CoRead 自由对话`。
3. CoRead 与 LangBot 运行在同一台 Windows 电脑时，服务地址保持 `http://127.0.0.1:7239`。若 LangBot 在 Docker 容器内运行，容器的 `127.0.0.1` 指向容器本身，不能访问 Windows 上的 CoRead；需要让 LangBot 改为本机部署，或后续为容器场景配置受控的本机网络通道。
4. 在 QQ 开放平台或 LangBot 的 QQ 适配器中完成机器人配置，然后把消息发给机器人验证往返。

插件只处理纯文本，图片、语音等消息段会被忽略。当前 CoRead receiver 只监听 `127.0.0.1`，因此这个版本限于同机 LangBot 连接。
