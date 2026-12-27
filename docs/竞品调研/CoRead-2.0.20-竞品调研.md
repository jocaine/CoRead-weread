# CoRead 2.0.20 竞品结论

**建议主打「带着问题读，在关键一句停下来」**

[微信读书](https://apps.apple.com/cn/app/id952059546)已能直接问书。CoRead 值得做的是让读者亲自看见判断依据。\
读者问“调查能代表所有人吗？”就停在“调查只访问了晚间仍在馆的读者。”

## 优先和谁比

| 场景 | 对手已有的能力 | CoRead 该做什么 |
|---|---|---|
| 读到哪停 | [meowmana/coread](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/README.md#L11-L31) 能在页边共读，[WeRead AI Reader](https://github.com/unix2dos/weread-ai-reader/blob/0cc176e1974a448e807605b4c0021ba0de1a61ad/README.md) 建议精读或跳读 | 根据问题选出关键句，让读者就地追问。 |
| 换书后回想 | [Yomitomo](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/packages/core/src/reading-memory/reading-judgment-validation.ts#L14-L59) 能查旧批注，区分读者和助手的观点 | 找回“我问过什么”，别把疑问记成结论。 |
| 读完后保存 | [Obsidian](https://obsidian.md/help/data-storage) 用本机文件存笔记，[Readwise Reader](https://docs.readwise.io/reader/guides/ghostreader/global) 能从全库查原段 | 导出原句和讨论，暂缓做白板。 |

## 现有证据还不足以证明领先

**能否找准？** 预先指定第 3 句，CoRead 停对了。还没测它自己会选哪一句。

**会否误读？** 测试中，我们故意把“不能由在馆者推断所有人”解释成“所有人都受益”。CoRead 和 Yomitomo 的检查程序都放过了这类错误。实际误读频率未知。

## 下一版建议

1. **先防误删。** 目前移除引用可能同时请求删除微信读书原划线。建议默认只移除本机引用，删除原划线需单独确认。
2. **再测是否省时。** 两组读者用同一篇文章回答同一问题，一组用微信读书，一组加用 CoRead。算上等待和核对，找到依据更快、误判不增加，才宣传省时。

依据｜`agent/lib/onward-reading.js:95–142、181–198` · `agent/lib/guided-reading.js:1122–1139` · `extension/sidebar.js:7604–7671`。竞品及测试见调研底稿第 04、06、09–13、16–17 节。

[完整调研底稿](./调研底稿/CoRead-2.0.20-竞品调研-详版.pdf)　·　[证据表](./CoRead-2.0.20-竞品调研-证据表.xlsx)
