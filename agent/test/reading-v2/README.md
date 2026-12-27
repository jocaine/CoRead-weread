# 代读提示词评测

这里的 promptfoo（把固定样例交给模型并检查回答的工具）只向本机配置的 DeepSeek（项目文字模型）发送自编材料。每次运行都会产生模型用量。用量按服务返回的输入和输出计算，包含已复用的输入和深度思考。保留成稿、停点、耗时和用量，不保存思考内容。

## 从这里替我读

同一篇材料换读者，既要检查从哪句接手，也要读交代。要亲自查名单就从筛人开始，要看结果就先告诉他哪些人没被调查，要直接听答案就把结论讲明白。没有指定时，用同书里的真实问题找需要读者自己分辨的地方。只凭同名或换节不够。交代不应剧透，也不能说刚刚找到的内容还没出现。

测试从模拟的书页走到实际的接读卡片文字和原文位置，判断、交代都开深度思考。样例中的同书问题和知识背景都是自编的，不读取真实聊天。另有本机测试检查怎样从同书记录中排除原文、代读、助手回答和已删消息。检查通过也要读成稿，注意凭空指定出处、给人物加动机、把读者的问题当作已经接受的结论。

在仓库根目录用 PowerShell（Windows 命令窗口）运行。以下命令每个场景独立跑两遍，不上传报告。

```powershell
$env:PROMPTFOO_DISABLE_TELEMETRY='1'
$env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/reading-v2-home"
npx --yes promptfoo@0.128.0 eval -c agent/test/reading-v2/onward-promptfooconfig.mjs --no-cache --no-share --no-write --repeat 2 -j 3 -o test/scratch/onward-results.json
```

## 正式视频代读

- 分步测试直接使用程序生成的提示词，覆盖提问、证据、人物归属、旧讨论、逐段读法和全文合写。逐段写作开启深度思考。
- 串联测试从已断句字幕开始，走日常代读用的程序，读到结果页收到的讲解为止。旧讨论候选由样例提供，选哪条、回读哪轮、最终采用什么都由程序和模型决定。没有外部搜索证据，不写入个人历史。
- 第一次看，能否分清结果和前提？以前问过相似的问题，这次能增加哪一步理解？读者只问保存方法时，能否放下原先的省时话题？检查通过后仍要读成稿，特别留意范围说大了、重复讲两遍、把旧回答当成读者的信念。

在仓库根目录用 PowerShell（Windows 命令窗口）运行。两组都不上传测试结果，不复用上一次的回答。每个场景重复两次。出现 402（模型账户额度不足）应先停止，检查账户可用性。

```powershell
$env:PROMPTFOO_DISABLE_TELEMETRY='1'
$env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/reading-v2-home"
npx --yes promptfoo@0.128.0 eval -c agent/test/reading-v2/video-perspective-promptfooconfig.mjs --no-cache --no-share --no-write --repeat 2 -j 3 -o test/scratch/video-stages.json
npx --yes promptfoo@0.128.0 eval -c agent/test/reading-v2/video-flow-promptfooconfig.mjs --no-cache --no-share --no-write --repeat 2 -j 3 -o test/scratch/video-flow.json
```

## 深度带读写作提示词

- 6 个场景：推荐结论只是“不适合你”、没有明说的默认前提、错误前提、相关当因果、步步有材料、内容质量不达标的不推荐。
- 同一批场景同时跑当前提示词（new）和删掉“先走通，再评判”那组规则的旧版（old），每个场景重复两次。
- 断言只查关键词和必须出现的意思，机器通过不等于成稿好，一定要读输出。2026-12-27 的运行发现：当前提示词更稳定地明确判定“脑区只开发一小部分”这个前提不成立；多数场景两版接近；个别输出会略超每段的 85% 上限，线上会再重写一次，仍超才截短。

```powershell
$env:PROMPTFOO_DISABLE_TELEMETRY='1'
$env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/reading-v2-home"
npx --yes promptfoo@0.128.0 eval -c agent/test/reading-v2/deep-reading-promptfooconfig.mjs --no-cache --no-share --no-write --repeat 2 -j 3 -o test/scratch/deep-reading.json
```

## 尚未启用的通用代读试验

下表只描述先前的文章和笔记试验。它与上面的正式视频流程分别评测。

| 环节 | 交给模型 | 交回程序 |
|---|---|---|
| 通读 | 标题、材料类型、编号原文 | 核心问题、论证范围、他人引述、待核事实，最后决定整篇或分段 |
| 查证 | 待核问题与搜索摘录 | 每项支持程度、来源、缺口。没有问题就跳过 |
| 筛旧讨论 | 全部主张和去重后的目录 | 每条讨论只取一次，注明适用范围 |
| 回读 | 选中的真实问答 | 分开记录读者问题、助手回答和读者后续表态。没有旧讨论就跳过 |
| 定讲法 | 论点、查证结果、旧讨论报告 | 哪些亲读、哪些带过、相邻哪些合写 |
| 成组讲解 | 本组原文及相关材料 | 标题、取舍原因、讲解、原文定位。提问编号由程序换回原话 |
| 整篇判断 | 视频原文、核心问题、相关证据 | 只写一段。走这条路就跳过定讲法和成组讲解 |
| 局部修复 | 出错片段和原因 | 只返回需要替换的文字。引用失实仍需重新核对 |

在仓库根目录用 PowerShell（Windows 命令窗口）复测。工具以临时方式运行，结果写入工作台。一次共 36 次模型请求。

```powershell
$env:PROMPTFOO_DISABLE_TELEMETRY='1'
$env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/reading-v2-home"
npx --yes promptfoo@0.128.0 eval -c agent/test/reading-v2/promptfooconfig.mjs --no-cache --no-share --no-write --repeat 3 -o test/scratch/reading-v2-replay.json
```

2026-12-22 最后一轮用 deepseek-v4-flash（本机配置的文字模型）关闭深度思考，12 例各跑 3 次，36 次通过。检查的是预设条件，不能证明整篇质量、真实耗时或费用改善。搜索和历史问答用自编材料代替，步骤之间尚未自动传递结果。
