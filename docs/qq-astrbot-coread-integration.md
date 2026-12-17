# QQ 接入 CoRead 方案

## 目标与范围

让用户在 QQ 私聊或获准的群聊里向机器人发消息，由本机 CoRead agent（负责处理对话的程序）回答，再发回原会话。第一阶段只接纯文本自由对话，不带书籍或视频上下文。

## 组件分工与消息往返

```text
QQ ↔ NapCat ↔ AstrBot 插件 ↔ CoRead 本机服务 ↔ CoRead agent
       OneBot v11       反向 WebSocket       HTTP（本机请求）
```

- **NapCat**：在本机登录专用 QQ 账号并收发消息。它通过 OneBot v11（机器人程序之间统一的收发消息约定）向 AstrBot 报告收到的消息，并执行发回消息的请求。
- **AstrBot**：接入 QQ 消息、执行权限过滤，并运行 CoRead 插件。AstrBot 开启反向 WebSocket（由 NapCat 主动连到 AstrBot 的 WebSocket 地址）接收消息事件；插件把消息交给 CoRead，再用原消息会话发送答案。
- **CoRead**：继续使用现有 agent 与聊天存储完成回答。插件调用本机 `POST /chat` 写入 `_common` 自由对话，取得问题编号后轮询 `GET /bridge/result?id=…`，只取回该编号对应的回答；回答完成后由 AstrBot 发回 QQ。

按问题编号配对提问和回答，避免多条消息同时处理时把回答发错会话。

## 部署与连接边界

第一阶段让 CoRead 和 AstrBot 在同一台 Windows 电脑运行。CoRead 只监听 `127.0.0.1:7239`（本机地址，只有本机程序能连），插件通过 `http://127.0.0.1:7239` 访问。若 AstrBot 放进 Docker（隔离的运行环境），它自己的 `127.0.0.1` 指向容器，连不到 Windows 上的 CoRead；容器接入留待后续处理。

NapCat 按 AstrBot 的 OneBot v11 适配器配置反向 WebSocket 地址与令牌（验证连接身份的共享字符串）。QQ 登录信息和令牌只保存在部署者本机。

## 权限、模型与失败处理

- 默认只处理私聊；群聊须获准并仅响应 @机器人。只让 CoRead 回答，避免 AstrBot 也自动回答而重复发消息。若由 CoRead 回答，无需给 AstrBot 配 DeepSeek API key（调用 DeepSeek 模型的密钥）。
- 第一阶段只接纯文本；其他消息类型说明暂不支持。CoRead 连接失败或等待超时，就在原会话说明失败，不切换模型作答。
- 消息进入 CoRead 本机对话库并按其模型设置处理；群聊启用前应告知参与者。

## 现状与后续

CoRead 已有 `/chat` 提问入口和按编号读取回答的 `/bridge/result`；现有 LangBot 插件也验证了提交、等待、回原会话的模式，但不能直接安装到 AstrBot。需要新增对应的 AstrBot 插件；本机请求可使用现有接口，无需把 CoRead 暴露到局域网或公网。

验收检查私聊往返、连续提问不串答、未获准的群聊不进入 CoRead。初期供本机自用；对外分发前再确认安装包与各组件许可。
