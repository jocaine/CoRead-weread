# CoRead 2.0.20 竞品调研

**调研底稿**　｜　2026 年 12 月 23 日　｜　以 Windows 程序 2.0.20、浏览器扩展 2.0.8 为准

> **先验证一件事。** 读者能否带着自己的问题，让助手在关键一句停下来，换一本书后，又能用新证据修正上一次的判断。

对读到一半的人，微信读书已经能直接问。对读完的人，Obsidian 已经能留下自己的文字。**CoRead 最有机会帮上的忙，在这两步之间**。例如，读者只剩三分钟，先把书交给助手，等出现“调查只访问了仍在馆的读者”这一句再亲自读。下次看到夜校的问卷，再提醒他上次曾问过谁没有被访问。

### 最值得花时间的四组对照

| 先找谁 | 对方已做到什么 | CoRead 要拿什么来比 |
|---|---|---|
| [Yomitomo](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/README_zh.md#L7-L26)、[Gongdu](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/README.md#L4-L23) | 带回旧批注，区分证据，显示想法如何改变 | 能不能接回一个还未解决的问题，允许读者纠正 |
| [meowmana/coread](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/README.md#L11-L31)、[Zotero 伴读](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/README.md#L30-L34) | 在页边共同批注，沿论文结构回到证据 | 能否按这次阅读目的交回准确的一句，并原地追问 |
| [微信读书](https://apps.apple.com/cn/app/id952059546)、[深度阅读助手](https://github.com/lagrangee/weread_deepreading/blob/dbe0d9b58490cf2c5d10f75f4fda978d71a8fff6/README.md#L9-L19) | 留在书里解释一段话或看反面意见 | 第一次使用，额外安装和等待换来了什么 |
| [Obsidian](https://obsidian.md/help/data-storage)、[Readwise Reader](https://docs.readwise.io/reader/guides/ghostreader/global) | 笔记可长期保留，跨材料查到具体段落 | 旧问题能否在需要时主动出现，且不曲解本人 |

### 当前最影响判断的发现

**引文正确，解释仍可能相反。** 我们给 CoRead 和 Yomitomo 的检查程序各放入一条虚构的读者记录，再故意把立场写反。两边都出现了放行的例子。要先让人能看见、纠正和撤回这类误读，才适合推广“越来越懂我”。

**怎么读。** 第 02–10 节看 GitHub 上的同名与相近项目，第 11–15 节看商业产品，第 16–21 节看对照实验、产品取舍和下一轮验证。另附可筛选的证据表。

依据｜本项目《产品自画像》第 05–07、11 节。竞品链接指向项目文件或产品方页面。实测范围见第 02 节。

---

## 02　我们到底比较了多少项目

> 第一梯队优先查公开项目，第二梯队看已经进入读者日常使用的商业产品。顺序按调研任务安排，不代表用户量或产品质量排名。

### 从名字开始，再按任务补齐

| 范围 | 实际查到 | 如何处理 |
|---|---|---|
| GitHub 项目名含 coread | 默认 170 条，包含派生仓库时 246 条 | 逐页取完结果。去掉平台标明的派生仓库，前后名单一致 |
| 名字恰好是 coread，忽略大小写 | 55 个，其中 17 个未标为派生、38 个标为派生 | 17 个逐项归类。38 个逐个核查最初来源，保留在表中 |
| 名字带前后缀 | 另列 12 个 | 包括论文伴读、共读室改版、不相关项目及本项目的旧公开版本 |
| 类似阅读任务 | 16 组词共取回 678 条，按仓库全名合并剩 627 个候选 | 每组最多取关注数前 100 条，按任务挑选并补入主流工具。证据表另列 19 个项目，第 09 节再补 2 个项目说明 |
| 商业产品 | 10 款 | 按读者已有做法比较，列明服务档位和使用条件。未登录付费账户 |

同名仓库里也有代码可见但限制商用、没有明确许可、仅作示范的项目。**公开可看不代表可以拿来改卖。** 证据表分别列出了许可标记、代码版本、最后推送日期和收藏数。收藏是 GitHub 用户点星的次数，不能用来推算读者人数。候选池没有逐个深评，也不覆盖私有、未被收录或已下架的项目。

### 哪些结论可以相信到什么程度

- **程序实测**覆盖外部 8 个项目及本项目。取出特定版本的原程序片段，用虚构材料运行，必要时模拟文件、服务或助手回复，能判断一道检查拦住了什么。
- **界面实测**覆盖其中 3 个外部项目。浏览器实际运行原界面，服务由测试程序代答。其余结论分为读代码、项目说明或产品方说明。
- **未测**真实回答的好坏、整套安装时间、使用一周后的记忆效果和总开销。没有给缺证据的项目打零分。

来源｜[默认项目搜索](https://api.github.com/search/repositories?q=coread+in%3Aname&per_page=100&page=1) · [含派生项目的搜索](https://api.github.com/search/repositories?q=coread+in%3Aname+fork%3Atrue&per_page=100&page=1)。链接会随时间变化，采样时的逐项数据见附表。自有版本锁定到 `9ab38d8e`，这是本次对应代码的版本编号。

---

## 03　同名的 17 个仓库在做什么

> 如果只搜 CoRead，读者会碰到至少三种期待。有人想找能在页边说话的伙伴，有人想和朋友同步翻页，也有人只想快速读懂一句话。

### 9 个与人工智能阅读有关，包含早期实验

下表第一列是项目作者，仓库名均为 CoRead 的大小写变体。点击作者即可进入对应版本。

| 作者 | 收藏 | 实际关注点 | 对我们有用的比较 |
|---|---:|---|---|
| [meowmana](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/README.md#L11-L31) | 147 | 人与助手共用页码、写边批、相互回复 | 能否一眼看出谁批了哪一句 |
| [Lumenocturne](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/README.md#L5-L10) | 42 | 每轮带入原文、章摘要和历史对话 | 能否读对位置、避免后文混入 |
| [zaochuanyitian](https://github.com/zaochuanyitian/coread/blob/cdfe33f38ff203a73af13ba0a8c534c096986901/lib/memory.js#L72-L84) | 6 | 近期阅读简报，默认回看三小时 | 中断之后如何接话 |
| [watersalt0305](https://github.com/watersalt0305/CoRead/blob/4e77be52d1a1364e896aba03848c3d7bd5e367ce/README.md#L7-L23) | 2 | 安卓阅读插件，每本书单独保存对话 | 书与书之间何时不该互相影响 |
| [burgergao2-dot](https://github.com/burgergao2-dot/CoRead/blob/dc006fea5b5875f7472d968c8f55b4a1687e5239/README.md#L58-L63) | 2 | 听书中打断提问，朗读与回应衔接 | 耳朵在听时怎样交还控制 |
| [slulove](https://github.com/slulove/coread/blob/fab24634741d8289f5fc3d82d7104c449c75359f/lib/prompt.js#L15-L32) | 0 | 与前述参考实现相近 | 功能相似的项目不多次计票 |
| [Badistricia](https://github.com/Badistricia/Coread/blob/690a9d7dc5ba1d5d29f9c0e0acf3a9a8f2bafcc0/README.md#L7-L39) | 0 | 纯文字阅读，多种陪伴角色 | 读者想要什么语气 |
| [1614130601zjs-del](https://github.com/1614130601zjs-del/coread/blob/a81de7a9479e9acadd47170275c03c02b6af9823/README.md) | 0 | 共读室、章节总结、批量阅读 | 与改版项目重合，见第 05 节 |
| [barbatron](https://github.com/barbatron/coread/blob/2e40fd8e24fb2dc5ea32bf18a7b985213e71034f/test.py#L23-L75) | 0 | 按人名出现情况找书中片段的实验 | 人物初登场能否直接找回 |

### 另外 8 个为什么不放进直接竞品

**5 个真人共读。** [EyobelG](https://github.com/EyobelG/coread/blob/fe9daa1a919bc23439fc1eaf3c492344e4bf45e4/README.md) 做多人房间，[NFRohan](https://github.com/NFRohan/coread/blob/9980573700a6c79bf7e167aff2ebd16a86fea86c/README.md) 在现成阅读器外分享双人进度，[V2tin19](https://github.com/V2tin19/CoRead/blob/bd6cedc2a1583f5de02d23ec32a47cbd92ddbacc/README.md) 同步位置和涂鸦，[gundavarapuindira25-max](https://github.com/gundavarapuindira25-max/coRead/blob/040e967b5e6ec3b50ce0c6449b04cd9c562b748a/README.md) 做读书俱乐部，[lindix-code](https://github.com/lindix-code/CoRead/blob/ff72b8d426e26811ebf0012ce5c6952bf4694937/README.md) 面向两位朋友的书架与评价。它们能教我们如何呈现陪伴感。

**3 个排除。** [kevin-valerio](https://github.com/kevin-valerio/coread/blob/066c76988124c06ae40bd21d03b99215091d901c/README.md) 问程序代码，[yanghongwei-cn](https://github.com/yanghongwei-cn/CoRead/blob/07f5cc42c629835681e541930be8cd15a15924cb/README.md) 做材料性质预测，[weismail001](https://github.com/weismail001/coread) 返回的仓库体积为零。

来源｜收藏数按本次检索时点记录。[zaochuanyitian 的非商用条件](https://github.com/zaochuanyitian/coread/blob/cdfe33f38ff203a73af13ba0a8c534c096986901/LICENSE#L1-L2) · [Lumenocturne 明确不承诺维护](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/README.md#L5-L10)。38 个派生仓库另见证据表。

---

## 04　同名项目中，最该亲手试哪两个

> **meowmana/coread 把“我们在一起读”放在书页上。** Lumenocturne/coread 则适合拿来检查一个容易忽略的问题，助手手里到底是哪几段文字。

### meowmana 有一件事做得很具体

读者和助手使用同一套页码，双方能留下批注并回复。读者随手划线，和专门写给助手的批注，在助手能做的事上有区别。人还能“关门”，暂停读书、写批注、更新进度等七种操作。这个开关不表示所有旧资料都被隐藏。

| 让程序处理同一本虚构书 | 实际结果 | 对读者的影响 |
|---|---|---|
| 引文逐字正确，段号误填为第 2 段 | 自动改到第 3 段，返回真实片段 | 小定位错误不必重新提问 |
| 把中文逗号换成英文逗号 | 返回书中原有标点 | 读者可核对同一个版本 |
| 编出“调查访问了所有读者。” | 拒绝这段不存在的引文 | 错话不会以这条批注写入 |
| 两个远处段落都含相同引文 | 要求说明段号 | 附近范围内则可能先取一个命中，不能保证所有重复句都辨清 |

**对 CoRead 的启发。** 回答下方保留可点击的原句，旁边写清楚“你当时问”和“助手推测”。用户只想安静读一章时，应能看见暂停后还会发生哪些事。

### Lumenocturne 暴露了进度限制的盲点

给一本书存两章，第二章留下批注和对话，再回第一章。实际运行取材程序，章节梗概没有带入第二章，近期批注和历史对话却能取到后章内容。**只限制摘要，仍有其他途径带入后文。** 没有运行最终回答，不能声称读者必然被剧透。

本项目允许“从这里替我读”主动向前看，这是读者授权的阅读方式。陪读时能看多远、代读时又能看多远，应分别说清。

来源｜[共读室的阅读和批注](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/README.md#L11-L31) · [关门限制的七种操作](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/lib/mcp-tools.mjs#L18-L23) · [共读室的划线和批注](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/lib/mcp-tools.mjs#L226-L244) · [共读室如何查找引文](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/lib/quote-match.mjs#L19-L59) · [参考实现的维护说明](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/README.md#L5-L10) · [选句与章节梗概](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/lib/prompt.js#L15-L32) · [历史消息和批注的范围](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/routes/chat.js#L23-L41)

本项目｜`agent/lib/onward-reading.js:36–41、137–163`。普通提问与主动代读的定位实验见第 16 节。

---

## 05　看清改版关系，才知道该学谁

> 38 个同名派生仓库都能追到三个源头。另外，一些没有被平台标成派生的项目也共享了关键文件。按仓库个数估算需求，会把一条思路放大好多次。

### 哪些是同一条线上的尝试

| 观察到的关系 | 可以下的判断 |
|---|---|
| 38 个派生项目的最初来源 | 31 个指向 meowmana，6 个指向 Lumenocturne，1 个指向 zaochuanyitian。保留每个网址和直接上级，不假定它们毫无改动 |
| Lumenocturne、slulove、zaochuanyitian | 三者生成章节梗概的文件逐字节一致，后两者组织提问材料的文件也一致。仅说明检查的文件相同 |
| meowmana → joyceslcl → Marginalia | 后两者各自说明了上游来源。值得研究新加的剧情资料、恢复和桌面使用方式 |
| 1614130601zjs-del 与 joyceslcl | 项目说明、数据库操作、请求处理三个文件相同，没有据此推断整库相同 |
| lexielin99-code/CoRead-weread | 公开版本 `c6c29bf` 能在我们 2.0.20 的历史中找到。排除自身，避免把旧功能当竞品新发现 |

### joyceslcl 有一个值得带回来的动作

在虚构书里创建“学校声称适合全体”，修订成“只能说多数受访者满意”，最后撤销。实际存储留下**三次动作、前后关联和修订理由**，当前有效记录归零。换一本书没有读到这条记录。

这里管理的是书中剧情资料，不能直接等同于读者的立场。可借鉴之处在于，**撤销后不会继续把旧说法当成当前事实，想追问为什么又有迹可查**。若用户要求彻底删除，还需要单独处理历史副本。

**命名建议。** 对外首次出现时，在名称旁加上“按你的问题，读到关键一句停下来”。标题后再列微信读书、网页或电子书等场景。搜索结果已经证明容易混名，尚无证据要求现在改品牌。

来源｜[共读室来源](https://github.com/joyceslcl/coread-reading-room/blob/50da2343d92eb19870e1c68697032b17b0605e70/THIRD_PARTY_NOTICES.md#L3-L9) · [Marginalia 自述](https://github.com/2287185537/Coread-Marginalia/blob/02a02f3200b548484bf8ee06c9bb1d4ce28494c3/README.md) · [剧情资料如何修订和作废](https://github.com/joyceslcl/coread-reading-room/blob/50da2343d92eb19870e1c68697032b17b0605e70/lib/routes.mjs#L246-L331) · [旧公开版本](https://github.com/lexielin99-code/CoRead-weread/blob/c6c29bf9a766fbbdefdb41612ac8df69ea3e2892/README.md)。比对文件为 `lib/digest.js`、`lib/prompt.js`，另一组为 `README.md`、`lib/db.mjs`、`lib/routes.mjs`。

---

## 06　Yomitomo 已经能追问“我凭什么这样想”

> 在这批样本里，Yomitomo 最值得拿来比较跨书记忆。它已经把“过去的我说过什么”拆成不同证据来检查。仅用会意图、跨书关联或本地保存来讲优势，说服力不足。

### 从同一条划线走到下一本书

Yomitomo 是桌面阅读应用，提供 Windows 和苹果电脑版本，作者注明仍在早期试用。导入网页、电子书或 PDF（保留版面的文档）后，可以在一条划线下面写想法、请助手发言，再把整理过的内容单独发布到自己的沉淀库。接入微信读书后，可同步笔记、想法与阅读统计，回到网页版看原句。

问整个书库时，它把回答分为**判断、支持、反对或限制、缺口**。程序对照这次交给助手的记录和现在的记录，检查是否来自同一点、是否被改过。“判断”至少要引到一条本人判断，且不能仍标为需要证据。

### 把九种人为构造的答案交给这道检查

| 填入的依据 | 结果 | 能说明什么 |
|---|---|---|
| 只用助手的话、只用待证想法、只用书中原句 | 三种均未保留为本人判断 | 说话人和证据类型参与判断 |
| 记录号不存在、后来被改过、后来被删掉 | 三种均未保留 | 旧版本不能直接顶替当前证据 |
| 本人原意加正确记录号 | 保留 | 有效记录能通过 |
| 使用正确记录号，把意思反过来。再做一次，同时引助手的话 | 两种都保留 | 知道谁说过，仍可能解释错 |

读者原话是“不能由在馆者推断所有人。”故意写反的是“读者认为所有人都受益。”结果只反映这九个固定输入，**不能把 2 除以 9 当成产品误答率**。

**值得借鉴。** 把“我问过”“我倾向这样想”“这个判断还缺证据”分开。允许读者一眼看见可质疑的原话，纠正后不再按旧立场接话。本项目的对应检查见第 17 节。

来源｜[阅读、同步与记忆](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/README_zh.md#L7-L26) · [如何告诉助手分清说话人](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/packages/ai/src/reading-memory/reading-judgment-prompt.ts#L3-L14) · [书库回答如何检查本人判断](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/packages/core/src/reading-memory/reading-judgment-validation.ts#L14-L59) · [查找记录的测试范围](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/docs/reading-memory-model-evaluation.md#L21-L56)。作者自己的查找测试与本次九例检查是两件事。

---

## 07　Gongdu 把“我改过主意”摆给读者看

> **Gongdu 最值得学的是纠正一条记忆的入口。** 如果读者看不见助手记住了什么，遇到一次误解时就很难恢复信任。

### 它在什么时候说话

这是一个网页共读原型，可导入书籍并接入微信读书的划线和想法。作者希望随手打卡时保持安静，认真提问时原地回应。代码确实给助手留下了不回复的选择，但没有测它在真实阅读中能否拿捏分寸。

书籍设置里可以看认知转变、核心感悟、待解悬念、薄弱点和已掌握的内容。我们在真实界面中移除一条虚构的认知转变，原有的一条待解悬念保留。服务由测试程序模拟，不能据此保证其他地方同步清除。

### 连改两次后，读者还能回看什么

| 顺序 | 用来测试的判断 | 同一条转变记录中还能看见什么 |
|---|---|---|
| 第一次 | 周末班对所有人都合适 | 当前说法 |
| 第一次改口 | 我暂时只相信结业者满意 | 初始说法和第一次改口 |
| 再次改口 | 退出者遇到了困难，多数被调查的结业者满意 | 初始说法、最终说法和最后一条出处 |

在程序里，这几次更新落在同一条记录上。中间那句没有留在这个位置，不能据此推断原始笔记也被删掉。对只想快速接上次话题的人，首尾足够。对想复盘自己为什么转变的人，中间那个保留意见正是关键。

### 另一个可借鉴的选择

**Empty** 能在别的书和较早章节里找相关划线。保存的问答可以进入阅读记忆，查找时会看确认状态。对同一旧划线，在不同位置留下两次忽略记录后，可停止推荐。CoRead 值得验证的体验是“这条关联现在没用”和“我不再同意这条判断”能否分别处理。

来源｜[共读原型与助手如何接话](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/README.md#L4-L23) · [微信读书接入](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/server/index.ts#L552-L561) · [允许不回复](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/server/index.ts#L968-L976) · [看法变化如何更新](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/server/memory.ts#L363-L436) · [查看、移除记忆](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/src/components/BookSettingsModal.tsx#L365-L407) · [哪些阅读记录被保留](https://github.com/DaviRain-Su/empty/blob/669718abfae5903129ae45588272126a4e101183/Empty/Services/ReaderMemory.swift#L42-L77) · [哪些旧想法能被找回](https://github.com/DaviRain-Su/empty/blob/669718abfae5903129ae45588272126a4e101183/Empty/Services/ReaderMemory.swift#L143-L165) · [已忽略建议与跨书关联](https://github.com/DaviRain-Su/empty/blob/669718abfae5903129ae45588272126a4e101183/Empty/Services/ThoughtLinkFinder.swift#L50-L75)

---

## 08　论文和小说都在争取读者的信任

> **论文读者想回到实验条件，小说读者希望答案停在进度以内。** 两者都要求助手指向具体文字，对“合适的证据”却有不同要求。

### Zotero 里的 CoRead AI

Zotero 是管理论文和书目的工具。[这款同名插件](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/README.md#L30-L34)先把论文拆成问题、方法、实验和结论等部分，读者再挑要精读的句子。可在文档里圈图表或选文字，沿页码回去，也能查到其他论文的对话。对经常看研究论文的人，这种结构比一个通用摘要更接近工作习惯。

| 我们故意制造的情况 | 检查程序做了什么 |
|---|---|
| 逐字给出调查原句 | 找到具体文字范围 |
| 凭空编造一句不存在的话 | 去掉该引文，仍保留页码 |
| 保持第 2、4 句不变，把中间改成“调查访问了全部报名的居民。” | 仍能定位首尾之间的真实原文。回到书里看到的中间一句和送去定位的文字不同 |

允许小差异有助于适应换行、断字等排版问题。**能跳到附近和逐字吻合，要给读者不同提示。** 这个实验没有证明插件最终会把假话展示成原话。

### LORE 对进度和引文设了不同的门槛

LORE 把小说里的人物、地点和事件连起来，支持系列书追问。把甲书进度设为第一章后，范围检查允许第一章，挡住第二章，也挡住不在所选书目里的书。没有设章节上限的已选乙书可读第二章。

另一道检查按空格拆词，连续引文至少要四个词。真实中文“调查只访问了晚间仍在馆的读者。”被计为一个词，因太短被拒绝。同义英文八个词通过。虚构英文、错误段号和两个词的英文均未通过。**同一条防错规则，也可能让中文读者少看到可靠证据。**

来源｜[论文页内引文定位](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/src/core/outline-schema.ts#L476-L523) · [如何匹配长引文](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/src/core/text.ts#L185-L222) · [人物关系与进度](https://github.com/Jatin-Roopchandani/LORE/blob/3084df05da11fb2c7e7e1e2ba81991d5a7476406/README.md#L32-L46) · [翻到这一章能看到哪里](https://github.com/Jatin-Roopchandani/LORE/blob/3084df05da11fb2c7e7e1e2ba81991d5a7476406/lore/query/visible.py#L37-L67) · [引文长度和原句检查](https://github.com/Jatin-Roopchandani/LORE/blob/3084df05da11fb2c7e7e1e2ba81991d5a7476406/lore/query/synthesize.py#L253-L318) · [额外复核的边界](https://github.com/Jatin-Roopchandani/LORE/blob/3084df05da11fb2c7e7e1e2ba81991d5a7476406/lore/query/synthesize.py#L1606-L1624)。只运行了定位和检查部分，没有对两款产品的最终回答打分。

---

## 09　别把单项能力当成长期优势

> 换一个入口，最强的参照也会变。有人只读微信读书，有人只看视频。对这些人，其他十个入口很难抵消常用入口上的一次失误。

| 读者现在要做什么 | 已有的公开做法 | 对 CoRead 的要求 |
|---|---|---|
| 看一句话的另一面 | [微信读书深度阅读助手](https://github.com/lagrangee/weread_deepreading/blob/dbe0d9b58490cf2c5d10f75f4fda978d71a8fff6/README.md#L9-L19)允许直接选文解释、消化、兼听。兼听会要求给出支持与反对意见及资料 | [要求提供资料](https://github.com/lagrangee/weread_deepreading/blob/dbe0d9b58490cf2c5d10f75f4fda978d71a8fff6/src/shared/config.js#L75-L95)与真正查到资料要分开。未查证时告诉读者 |
| 把意见写回微信读书 | [coweread](https://github.com/IrisNyx/coweread/blob/e8475cb91167445aaaa4c0947a15ff274bcdce14/README.md#L21-L27) 提供读原句、取进度、写批注的工具，要求摘引命中 | 原文位置和外部写入动作都要确认，尤其是删原划线 |
| 不想助手抢读 | [read-along](https://github.com/luoluo-1121/read-along/blob/5043a65cfd31103d17b96e30bcdd19d003065288/README.md#L5-L19) 默认同页停留 15 秒才推送。[MoRead](https://github.com/ovo066/MoRead/blob/c95ee3d9ef4455b4d22b7f3ec92e3d88bd3ca503/app/src/main/java/com/mozhi/reader/core/retrieval/ReadingScope.kt#L12-L24) 有已读范围判断 | 给“陪我读”和“替我读”不同边界，主动越过当前位置须有清晰入口 |
| 想在手机读完再见回应 | [共读小屋](https://github.com/zzyyksl/reading-nook/blob/275e022b0d6fe00ef932a7313a984df42793c036/README.md#L20-L31)让双方通过自管服务器上的批注交流，颜色区分发言人 | 读者要能看出谁说的、何时回的、是否还要付费 |
| 回忆另一周的旧笔记 | [Anx Reader](https://github.com/Anxcye/anx-reader/blob/28333c01e4f5c0ec8b872ec9a96a85340deca78b/lib/service/ai/tools/notes_search_tool.dart#L12-L34) 能按关键词、书和时间找。[Readest](https://github.com/readest/readest/blob/7263d489bb65f05876dd38b158a29e2236e398c3/apps/readest-app/src/services/reedy/tools/builtins/memoryTools.ts#L10-L15) 的代码区分本次、这本书和用户的记忆 | 自动关联失手时仍能手动找回。代码能力未逐项确认已发布 |
| 研究一组材料 | [Open Notebook](https://github.com/lfnovo/open-notebook/blob/f8a0c6765345bfaf3fd29d48c6b357d961f94e15/README.md) 允许自行部署多来源资料库并选择助手服务 | 交代本轮用过哪些材料，允许排除一本书 |
| 看视频里一闪而过的表 | [BiliScript](https://github.com/Edmund724/BiliScript/blob/d32acae9e9a7392b713d51af14b3c7224716acb6/README.md#L20-L28) 可带入截图、时间点和不同视频，部分公开视频能直接交给指定服务看 | 要标清这次看了字幕、声音还是画面。见第 19 节 |

### 这里最容易低估的是短任务

假设读者今天只想问一句“凭什么说所有人都受益”，一个能就地给出反例的扩展也可能够用。CoRead 需要在同一屏给出**最值得回去看的那句限定条件**。第一次打开就看得到价值，才值得等后来的跨书联系。

### 另外两个中文入口值得放进第一轮

**WeRead AI Reader** 根据微信读书已显示的章节正文，给出精读、快读或跳读建议，结果放在独立摘要窗口，不覆盖正文。它给整章建议，CoRead 可交回具体原句。首次使用谁更快仍待计时。**Qiaomu Book Reader** 则让人直接在 Obsidian 里读电子书、问问题、记笔记，每本书有专用阅读笔记。它把“读完后留下可编辑文件”做得更接近已有笔记工作流。

这两款产品应加入下一轮第一天的对照。前者测从微信读书到第一条证据的用时，后者测回答保存后能否精确跳回原文，以及用户修改笔记时会不会被覆盖。[WeRead AI Reader · README](https://github.com/unix2dos/weread-ai-reader/blob/0cc176e1974a448e807605b4c0021ba0de1a61ad/README.md) · [Qiaomu Book Reader · README](https://github.com/joeseesun/qiaomu-book-reader-legacy/blob/99545aa0ae39fa75a42b6b6af972c82736130318/README.md)

来源｜[书中引用](https://github.com/readest/readest/blob/7263d489bb65f05876dd38b158a29e2236e398c3/apps/readest-app/src/services/reedy/tools/builtins/addCitation.ts#L21-L34) · [字幕和画面的条件](https://github.com/Edmund724/BiliScript/blob/d32acae9e9a7392b713d51af14b3c7224716acb6/README.md#L50-L55)。本项目 `agent/lib/web-search.js:51–58、402–409`、`extension/video-source.js:437–484`，见《产品自画像》第 09–10 节。

---

## 10　四个实际画面，四种控制权

> 同样是处理读者积累的东西，界面可以在动作前告诉人“会改到哪里”，也可以在动作后保留一条退路。以下为原项目界面局部，书籍、数量和服务响应均为模拟数据。

### 01　恢复前，先报出将装入的内容

[meowmana/coread](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/web/StudyApp.tsx#L1469-L1492) 的预览列出 2 本书、3 条批注、4 条划线，并明说现有书库会被替换。点取消后，没有发出执行恢复的请求。预览数字是备份里的数量，不能当成将丢失的数量。

### 02　永久删除前，列清影响并允许退回

[joyceslcl/coread-reading-room](https://github.com/joyceslcl/coread-reading-room/blob/50da2343d92eb19870e1c68697032b17b0605e70/web/StudyApp.tsx#L6349-L6357) 明列原文、进度、批注、收藏和剧情资料。测试中取消永久删除，转而点恢复，书回到书架。没有执行永久删除。

### 03　能否只移除一条记忆

[Gongdu](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/src/components/BookSettingsModal.tsx#L365-L407) 的旧看法带删除线，后面跟着最新看法和出处。测试点掉一条转变，只发出针对这一条的删除请求，待解悬念还在。

### 04　我们的“删除引用”影响了哪里

CoRead 的弹窗提到“共读标记”。前一次用模拟页面测试，有平台划线编号时，确认后本机和模拟微信读书各收到一次删除请求。外部回复失败时，本地仍显示已删除。用户想只清理一边，就有选错的风险。

**建议先做的改动。** 默认只移除本机引用，另选是否同时删微信读书的原划线。完成后分开报告两个结果。不必等完整回收站做好，先把两个动作说清楚。

来源｜[共读室恢复界面](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/web/StudyApp.tsx#L4408-L4415) · [回收站与恢复](https://github.com/joyceslcl/coread-reading-room/blob/50da2343d92eb19870e1c68697032b17b0605e70/web/StudyApp.tsx#L3653-L3669) · [查看、移除记忆](https://github.com/zhangdehua79/gongdu/blob/4e9dff5999e97af95aa09e0778f9ac5efa60225e/src/components/BookSettingsModal.tsx#L365-L407)。本项目 `extension/sidebar.js:7604–7671`、`extension/content.js:1128–1167`。实际画面收在同名印刷版第 10 页。

---

## 11　Obsidian 要按三种用法比较

> **一个已经记了五年笔记的人，最有理由拒绝再建一个库。** 对这样的读者，CoRead 可以先帮他读清楚眼前这一段，再让新判断带着出处回到原来的地方。

| 层次 | 一个读者实际能怎么用 | 哪部分投入要记入比较 |
|---|---|---|
| 本体 | 把笔记保存在本机文本文件里，直接链接另一条笔记、标题或段落。关系图显示笔记之间的链接 | 用户决定怎么组织、命名和连接。图里一条线本身不会说明赞成还是反驳 |
| 官方网页剪藏扩展 | 能切换到只读正文的页面，划出原句保存到笔记。可选用本地或外部模型按要求处理网页 | 划线默认留在当前浏览器，存成笔记是另一动作。开启助手还要配置服务 |
| 社区插件 | 用微信读书插件单向同步书摘，再按需装 Copilot 等笔记助手，给它查看或创建文件的权限 | 插件要分别维护。私人笔记能否发往外部、费用怎么算，取决于实际配置 |

### 两份虚构笔记，测出一个重要差别

给微信读书插件提供两份模拟文件。第一份在自动生成的正文里加上“我的判断在这里”，另一份独立写“我另外写下的判断”。

- 没有更新标记时，写入 **0 次**，两边都还在。
- 触发同步更新时，写入 **1 次**，生成正文被新书摘替换，第一句不见了，另一份完整保留。插件已明确提醒这种行为。点“刷新”只更新详情。

本次运行的是插件的保存部分，书摘排版和存放文件的位置由测试程序提供。未连接微信读书，也没有改任何真实笔记。**这是单向同步的取舍，不能归因于 Obsidian 本体丢笔记。**

**建议。** 先提供一次“带走这次讨论”的小动作，另存一份正文可编辑的笔记，保留书名、准确原句、我的问题、助手解释和后来的修订。既有同名文件时先让读者选择如何处理。

来源｜[Obsidian · 本机文件](https://obsidian.md/help/data-storage) · [Obsidian · 内部链接](https://obsidian.md/help/links) · [Obsidian · 关系图](https://obsidian.md/help/plugins/graph) · [Obsidian · 网页阅读模式](https://obsidian.md/help/web-clipper/reader) · [Obsidian · 网页高亮](https://obsidian.md/help/web-clipper/highlight) · [Obsidian · 剪藏助手](https://obsidian.md/help/web-clipper/interpreter) · [第三方 Copilot](https://github.com/logancyang/obsidian-copilot/blob/f51137c0d0b1839153e7f8f24245a957db44153f/README.md) · [插件的同步说明](https://github.com/zhaohongxuan/obsidian-weread-plugin/blob/2ce79bee582926bb5e39758df753c1266fee0326/README.md#L117-L119) · [单向同步与独立笔记](https://github.com/zhaohongxuan/obsidian-weread-plugin/blob/2ce79bee582926bb5e39758df753c1266fee0326/README.md#L65-L65) · [笔记正文刷新](https://github.com/zhaohongxuan/obsidian-weread-plugin/blob/2ce79bee582926bb5e39758df753c1266fee0326/src/fileManager.ts#L130-L155) · [文章头部如何合并](https://github.com/zhaohongxuan/obsidian-weread-plugin/blob/2ce79bee582926bb5e39758df753c1266fee0326/src/utils/frontmatter.ts#L71-L96)

---

## 12　跨材料提问，商业产品已经做到哪一步

> **Readwise Reader 擅长把人带回散落在整个阅读库里的原段。Gemini Notebook 擅长让人规定这次读哪些材料。** CoRead 要证明的是，为什么上次那个还没回答好的问题，恰好值得现在再问一次。

### Readwise Reader　资料很多时从哪找

按官方说明，网页版和桌面版的全库助手会搜索已经保存的材料，给出链接到相关段落的引文。还可以把经常做的事写成可重复使用的任务，并控制助手对阅读库的操作权限。手机端保留单篇对话，不能用手机单篇的结果评价桌面全库。

**怎么比。** 先把两篇文章和一条读者旧问都存好，问“这两份调查能支持多大的结论”。分别记它找到了哪段原文、有没有找回本人提问、核对花了多久。再把明确要求找旧问的提示删掉，比较第二种结果。主动搜索和自动提醒的价值不同。

### Gemini Notebook　证据范围由谁决定

Google 已将 NotebookLM 更名为 Gemini Notebook。常规资料问答可选本轮使用哪些来源，悬停查看引文，点击回到上下文。把回答存为笔记时可保留原有的可点引用。另有能上网研究的功能，测试要注明是否启用，不能混为一种模式。

**怎么比。** 只选夜校材料时，回答不应把图书馆一事当成夜校证据。再允许使用旧笔记，看它会不会把“我曾经怀疑”误写成“我早就认定”。短文容易一眼看全，要再加一篇有相同开头、不同调查对象的长文。

### CoRead 应该守住的区别

本版“会意图”把讨论整理成有出处的问题和回答，并记录它们的联系。助手可以先找出可能相关的旧讨论，再读其中某一轮。**找出类似内容只完成了第一步**，读者还要知道自己当时说了什么、这次有什么新证据、哪句话需要收回。

来源｜[Readwise · 全库提问](https://docs.readwise.io/reader/guides/ghostreader/global) · [Readwise · 单篇与手机](https://docs.readwise.io/reader/guides/ghostreader/chat) · [Google · 更名公告](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/) · [Google · 回答、引用与历史](https://support.google.com/gemininotebook/answer/16179559?hl=en) · [Google · 来源与视频](https://support.google.com/gemininotebook/answer/16215270?hl=en)。本项目 `agent/index.js:1743–1785、1924–1978`、`agent/lib/reading-node-agent.js:23–79`。

---

## 13　中文读者为什么愿意多打开一个工具

> **对单次提问，最大阻力是多做一步。** 读者可能已经在微信读书里，或者刚在微信收到文件。即使我们的第二次对话更深入，第一次没有用上也无从证明。

| 读者打开的工具 | 已经能完成的事 | 最适合与我们对照的时刻 |
|---|---|---|
| [微信读书](https://apps.apple.com/cn/app/id952059546) | 找书、看同页想法、记笔记、听书。书内有智能导读和问书 | 正在读一本书，只想问一句“为什么能这样推断” |
| [Cubox](https://help.cubox.cc/reader/ai/) | 保存网页或订阅邮件后可自动准备摘要、重点问答、推荐划线，供打开时筛选 | 今天存了十篇，哪两段必须自己读 |
| [腾讯 ima](https://apps.apple.com/cn/app/id6737188438) | 微信文件、公众号、网页、图片等进入个人或共享资料库，文档问答可配合图表和笔记 | 手头已有一批分散的资料，要整理成一篇说明 |
| [flomo 浮墨笔记](https://help.flomoapp.com/ai/insight.html) | 一条笔记也可选角度分析。多条时可找相关笔记，再回到旧记录 | 昨天刚记下一个问题，今天能不能得到值得继续写的回应 |

### 四个对 CoRead 有用的取舍

1. **让原书保持在场。** 演示第一步直接选中一句，显示限制条件和一个追问。安装程序、扩展和服务配置的成本要计入新用户用时。
2. **分清谁做了高亮。** 自动推荐很适合初筛，但下次不能把助手圈出的句子当作“读者认为重要”，更不能当作赞同。
3. **先接住原来的阅读方式。** 如果任务是多人共建资料库，建议先把结果带到原工具。我们还没有证据表明重做整套协作值得。
4. **空白账户也有一个完整体验。** 读者刚写下“没来的人呢”，当场在原句边标出“只访问了仍在馆的人”。下次再展示这条疑问怎样改变另一篇的读法。

来源｜[微信读书 · 中国区商店](https://apps.apple.com/cn/app/id952059546) · [Cubox · 阅读助理](https://help.cubox.cc/reader/ai/) · [ima · 个人知识库](https://ima.qq.com/) · [ima · 中国区商店](https://apps.apple.com/cn/app/id6737188438) · [flomo · 相关笔记](https://help.flomoapp.com/ai/xgbj.html) · [flomo · 会员方案](https://help.flomoapp.com/membership/pro.html)。本项目 `installer/portable/README-FIRST.txt:4–32`、`extension/sidebar.html:4451–4468`。以上四点为建议。

---

## 14　关系图上的线，分别代表什么

> 读者遇到新证据，可能想找回旧概念、摆一摆两边的理由，也可能想知道自己当时为什么反对。不同工具画出来都有点和线，背后的工作并不相同。

| 产品 | 联系怎么产生 | 同一个问题该怎样测试 |
|---|---|---|
| [Obsidian](https://obsidian.md/help/plugins/graph) | 读者在笔记里建链接，图显示相连文件 | 在旧笔记中手动连到两份材料，一周后能否说清联系 |
| [MarginNote 5](https://www.marginnote.com/en/features/) | 摘录、脑图节点和复习卡共用同一张卡。标题关联功能会在新文中提示已建标题 | 旧卡叫“调查对象”，新文换成“受访人群”，看提示还在不在 |
| [Heptabase](https://heptabase.com/) | 把资料做成卡片，在白板上摆放、连接，按需要邀请别人一起整理 | 把支持与限制放在两侧，测花费的时间和隔周解释能力 |
| [Recall](https://www.getrecall.ai/pricing) | 付费档可自动组织相关内容，在浏览中重新带出已有知识 | 旧文和新文都提图书馆，但新文讨论建筑，记录无关提醒次数 |
| [Yomitomo](https://github.com/xingkaixin/yomitomo/blob/79e83ae4facb61129de9636b36e654142435b59e/README_zh.md#L7-L26) | 读书时关联已有想法，也能围绕现有笔记问书库、重看证据 | 书中原句与助手观点并存时，能否只归给正确的人 |
| CoRead 2.0.20 | 讨论整理成问题和问答，关联旧讨论，按需读回某轮 | 新文章换了行业和词汇时，能否准确带回“没来的人呢” |

### 我们该主动让出什么

读者需要自由排版、协作写稿或安排考试复习时，白板和卡片工具本身就有价值。没有必要用更多图形选项去争取这批人。更值得投入的是让一条线可解释，例如“前一次怀疑谁没有被问到，这一次有了退出者的反馈”。

**具体标准。** 用户点开后能看到两次原话和各自出处，能指出新证据推翻了哪部分，也能说“不相关”或“我改主意了”。在证实这一点前，关系数量只适合描述存了多少。

来源｜[MarginNote · 标题关联](https://www.marginnote.com/en/features/title-link/) · [Heptabase · 定价](https://heptabase.com/pricing) · [Recall · 功能](https://www.getrecall.ai/) · [Recall · 知识关联](https://docs.getrecall.ai/)。本项目 `agent/lib/graph-consolidate.js:88–128`、`extension/graph-orbit.js:240–266、508–527`。

---

## 15　读者实际付出的门槛

> **免费开始、本地持有和低成本使用是三件事。** 比较报价时要说清哪一步已经包含，哪一步需要单独购买服务或自己维护。

| 产品与地区口径 | 2026 年 12 月 23 日公开条件 | 容易漏算的部分 |
|---|---|---|
| [Obsidian](https://obsidian.md/pricing) | 本体免费。官方同步年付折每月 4 美元，按月付 5 美元起 | 同步可选，第三方助手另算 |
| [微信读书](https://apps.apple.com/cn/app/id952059546) | 中国区苹果商店介绍写连续包月 19 元，单月卡 30 元 | 会员卡与具体智能权益分开核对 |
| [Readwise](https://readwise.io/pricing) | 年付折每月 Reader 7.99 美元，完整套餐 9.99 美元 | 每日回顾、跨服务书摘导出按完整套餐算 |
| [Gemini Notebook](https://support.google.com/gemininotebook/answer/16213268?hl=en) | 免费档每人 100 本，每本可放 50 个非笔记来源，笔记另计 | 地区、账户及付费档有差别 |
| [MarginNote 5](https://www.marginnote.com/en/pricing/) | 美国商店 Pro 手机及平板买断 12.99 美元，Max 含苹果电脑每年 16.99 美元 | 智能额度、直接购买的电脑版本另算 |
| [Heptabase](https://heptabase.com/pricing) | 官网年付视图 Pro 每月 8.99 美元，含每月 100 点智能用量 | 更高档才含更多文档处理和助手用量 |
| [Recall](https://www.getrecall.ai/pricing) | 免费每月 10 次智能摘要，Plus 年付折每月 10 美元 | 自动关联和浏览提醒看付费档 |
| [flomo](https://help.flomoapp.com/membership/pro.html) | 记录同步免费，PRO 99 元／年，MAX 299 元／年 | 洞察每日 2 次或 50 次，记忆档案在高档 |
| [Cubox](https://help.cubox.cc/cuboxpro/pro/) | Pro 与 Pro+AI 分档，后者有 14 天试用 | 要绑定支付方式，到期可能自动续订 |
| [腾讯 ima](https://apps.apple.com/cn/app/id6737188438) | 中国区苹果商店可免费下载，含应用内购买 | 未确认适用于所有设备的统一报价 |

### CoRead 该怎样报成本

本版要启动 Windows 程序、装扩展、配置所选助手服务的访问凭证。首次计安装时间，日常计导入、等待、核对和修订，再单记模型实际扣费。读者原来就在付的会员费另列。**没有同一批真实账单前，无法断言谁最便宜。**

来源｜表内为产品方公开页面，币种和周期照录，不做汇率换算。[书摘回顾和导出](https://docs.readwise.io/highlights)。本项目 `agent/lib/usage-log.js:3–12、127–134`。

---

## 16　同一句出现两次，助手到底在看哪一处

> **CoRead 目前有两种不同表现。** 普通章节提问遇到重复句时可能取到前一处。对普通文字章节启动“从这里替我读”时，如果起点不能唯一定位，程序会先请读者多划几个字。

### 输入完全相同的两段文字

在同一章先写“调查只访问了晚间仍在馆的读者。这段材料的信息是甲。”隔开 700 个“甲”字，再写一遍，最后一个“甲”换成“乙”。两处距离足够远，一次取来的上下文不能同时覆盖。假设读者点的是第二处。

| 输入给取材程序的文字 | CoRead 普通章节提问 | Lumenocturne/coread |
|---|---|---|
| 只给两处相同的调查原句 | 返回第一处附近文字 | 返回第一处附近文字 |
| 多选到“这段材料的信息是乙。” | 返回第二处，命中目标 | 仍是第一处，只用开头 16 个字符去找 |
| 给一句“没有匹配的文本” | 返回章首 600 个字符 | 也返回章首 600 个字符 |

这一步检查的是助手收到的附近文字。真实页面还可能传来别的信息，**不能从这里推断最终答案一定错**。但若两处的推论刚好相反，读者很难发现助手解释的是另一段。

### 再检查 CoRead 主动代读的三个条件

1. 对重复文本只给调查原句。程序在调用助手前停下，请求扩大选区，本次没有发出模型请求。
2. 换回图书馆四句短文，从第一句开始。预设助手要求停在第 3 句，结果确实交回调查对象这一句。
3. 在同一篇四句材料上故意指定第 20 句，程序未接受这个位置，提示可以重试。

**下一步最小处理。** 普通提问尽量沿用读者点中的位置。位置不可靠时展示两段供选。确实没找到时标明“未找到选句，暂用章首”，避免把章首误认为当前段落。

来源｜[选句与章节梗概](https://github.com/Lumenocturne/coread/blob/f44f1fccd66b2e8b5e91026bf9bb9c43921062c8/lib/prompt.js#L15-L32) · [共读室如何查找引文](https://github.com/meowmana/coread/blob/cd61081ef933af8418c9c6c040e79b28e296d78d/lib/quote-match.mjs#L19-L59)。本项目 `agent/index.js:623–686`、`agent/lib/onward-reading.js:36–41、92–98、137–198`。本次为文字章节测试，不能外推到所有文档。

---

## 17　引用的是我的原话，后面却说反了

> 原话是“不能由在馆者推断所有人。”我们故意接上“所以你认为所有人受益。”CoRead 的代读结果检查允许两句并存。**第一句引得准，第二句仍然错。**

### 实际交给检查程序的内容

把读者的话、书摘和助手上一轮的回答分开保存。助手上次主张“所有人都受益”。这次预先告诉程序哪两轮旧讨论已读过，再传入人工编好的回答。

| 试着犯哪种错 | 2.0.20 做了什么 | 读者可以信到哪一步 |
|---|---|---|
| 按正确编号取我的话，连同书摘和助手回答一起给 | 只取到本人原话，短句“我不同意。”也保留 | 显式引用时能保住发言人 |
| 使用不存在的编号，或引用未读过的那轮 | 两种均被这道检查拒绝 | 这次不能凭空挂上原话 |
| 引用原话后反向解释，或直接平铺“读者认为所有人都受益” | 两种都能通过 | 这道检查没有保证推论方向 |
| 改掉引文中的调查对象 | 错的高亮被去掉，相关解释仍在 | 不应把剩下的解释当作查过原文 |
| 用真的第 3 句，解释成“调查覆盖所有人” | 真引文和错解释同时通过 | 正确定位不能担保解释正确 |

“从这里替我读”还有另一道检查。原文编号不存在、把后文预览说成已经读过，两种都能挡住。用正确编号配反向解释则能通过。第 06 节的 Yomitomo 也出现了类似情况，不过它检查的是本人判断引用的记录，两套程序不能直接比通过率。

### 应该让读者怎么纠正

在涉及本人立场的地方分开显示**当时原话、助手理解、现在是否同意**。疑问默认保留问号。读者点“这不是我的意思”后先暂停引用这条推断，保留原始对话供回看。发生频率仍要靠真实回答盲评，也就是遮住产品名字后，请人按原话判断。

本项目｜`agent/lib/chat-input.js:134–147`、`agent/lib/guided-reading.js:783–793、1096–1141、1153–1174`、`extension/onward-handoff-model.js:1–21`。这里只测指定步骤，后续重写和整轮回答另评。

---

## 18　旧问题存下来了，下一本书就能用上吗

> **最容易丢掉的是那句最短的反对。** 在 Zotero 伴读插件里，“我不同意。”存进去了，按关键词也找到了，交给助手回看这段历史时却没有出现。

### 按实际发生的顺序拆开看

| 步骤 | 给程序的材料 | 观察 |
|---|---|---|
| 保存 | 甲书 5 条消息，含本人提问、两次助手回答，以及一短一长两句反对 | 5 条都在，原话可见 |
| 查找 | 排除当前乙书，搜“没来的人”及“我不同意。” | 两次都能找到甲书对话 |
| 改个说法 | 搜“样本偏差”，书中和对话中没有这四个字 | 本次查找没有返回甲书。不填关键词按最近记录找则有 |
| 读回 | 让助手的历史阅读工具展开这次讨论 | “我不同意。”缺席，“我不同意这个推论。”还在 |
| 删除 | 在模拟存储中删除甲书这段会话 | 查找和消息读取均为空，未验证其他副本 |

这道读取规则会给每句加上发言人标签，再过滤总长度不超过 12 个字符的行。短反对和长反对因此走了不同路径。程序还可能从会话总结或其他入口得知反对意见，本次只确认这一条路径。

### 回到我们自己

本项目的显式原话提取保留了“我不同意。”但这里已经给定读哪条。会意图能从旧讨论中先选候选、再决定读哪几轮。**只要没选中那条记录，复述得再准也帮不上忙。**

值得做的对照是把书名、调查对象和用词全换掉。给一组读者留有图书馆旧问，另一组只读夜校。两组都只问“结业学员的评价能代表谁？”如果两组同样会说“不能代表退出者”，还不能算记忆带来的好处。还要问本人旧话是什么，并核对它是否改变了下一步要找的证据。

来源｜[历史查找和删除](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/src/core/store.ts#L127-L175) · [旧讨论回读时的长度门槛](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/src/core/tools/library-tools.ts#L103-L121) · [论文阅读与旧讨论](https://github.com/sdyzjx/zotero-coread-ai/blob/f5b7a0772d5924ca053f32eb93ef679156f31be6/README.md#L30-L34)。本项目 `agent/lib/l3-tasks.js:511–528、883–906、1013–1043`、`agent/lib/reading-node-agent.js:23–79`。旧问题的选取与复述分开记录。

---

## 19　用产品自画像里的八道题复核

> 一行代表一件读者想完成的事。“程序”指用预设输入跑过相应步骤，“界面”指操作真实页面并模拟服务。“待测”没有按失败处理。商业竞品在本表均依据产品方说明。

| 同一件事 | CoRead 2.0.20 当前证据 | 最有用的外部对照 | 仍缺哪条证据 |
|---|---|---|---|
| ① 第一次就找到限定句 | 有程序、扩展和服务配置三项准备 | 微信读书与深度阅读助手在书内发问 | 新人计时，第一次可核对回答 |
| ② 换阅读目的 | 界面有两种目的。预设正常和失败都显示亲读 59% | Cubox 先筛重点，Zotero 伴读按论文结构读 | 是否都保留“只访问在馆者” |
| ③ 交回关键一句 | 程序按给定第 3 句停住，拒绝第 20 句 | Readwise 直接回原段，共读室回页边 | 自己决定停在哪，能否就地追问 |
| ④ 换书想起旧问 | 给定旧讨论可读回短反对 | Yomitomo 查本人证据，Zotero 伴读有短句缺失例 | 不说书名能否主动带回，且不反转 |
| ⑤ 出现新证据后改口 | 没有做过真实答案对照 | Gongdu 展示转变，共读室改版保留修订历史 | 新判断成立时还留下哪些旧结论 |
| ⑥ 区分转述和赞同 | 程序在 299、300 字时走法不同，见自画像第 10 节 | Gemini Notebook 回出处，LORE 检查引文 | 作者反对时有无错认赞同 |
| ⑦ 视频只有画面说出限制 | 常规代读主要依赖文字 | BiliScript 可带截图，Google 导入视频链接仅用转写 | 只给字幕时会不会编造图中条件 |
| ⑧ 移除引用后删对话 | 界面模拟已见跨平台删除请求，聊天与会意图分别保留 | 改版共读室的回收站、Gongdu 的单条删除 | 原划线、聊天、旧判断逐项查验 |

**读表结论。** 第 ③ 和第 ④ 题组合起来最有机会证明价值。第 ⑧ 题处理不清楚，会让本来愿意保留旧想法的人不敢积累。没有一行足以宣布整款产品领先。

来源｜[视频、截图与跨视频](https://github.com/Edmund724/BiliScript/blob/d32acae9e9a7392b713d51af14b3c7224716acb6/README.md#L20-L28) · [Google · 来源与视频](https://support.google.com/gemininotebook/answer/16215270?hl=en) · [Readwise · 全库提问](https://docs.readwise.io/reader/guides/ghostreader/global) · [Cubox · 阅读助理](https://help.cubox.cc/reader/ai/)。本项目参照《产品自画像》第 06、07、09–11、14 节。证据表附逐题记录页。

---

## 20　做什么，暂时放下什么

> **先让读者放心留下自己的话，再证明留下来有用。** 以下是产品建议。排列依据是误解后的损失、同类已经提供的选择，以及能否用现成能力尽快验证。

| 优先顺序 | 现象与影响 | 最小可验证改变 | 怎样算有效 |
|---|---|---|---|
| 先保原资料 | 删除本机引用可能影响微信读书。只想整理侧栏的人可能失去原划线 | 默认只删本地，另选删除平台划线。两个结果分开报 | 只选本地时平台收到 0 次请求，失败不报两边成功 |
| 先保个人边界 | 普通自由对话的提示说不写入会意图，但闲置满 14 天的非当前对话可能触发整理 | 让开关与实际规则一致。能看见、纠正和移除一条已提炼的判断 | 关闭时不新增，移除后再问不把旧判断当本人立场 |
| 先保推荐可信 | 代读解释两次失败时原文仍保留，页面却同样显示“建议亲读” | 保留原文，用中性标记区分“未能判断”和主动推荐 | 读者能分清两类结果，推荐占比能单独解释 |
| 再验证首次价值 | 新人还没有历史记录，安装后看不到跨书好处 | 给一段可关闭的虚构示例，读者提问后交回关键一句 | 与原来读法比较，计入等待后能更快找到限制 |
| 最后验证长期价值 | 读过的书越多，越可能找来无关或过时的想法 | 原问、旧判断、新证据分开显示。给纠正入口，允许另存独立笔记 | 新材料改变判断时，能说清改了什么，旧疑问没被写成结论 |

### 有意选择的代价

让读者自选服务，有配置成本，也给了选择空间。失败时保留原文能避免遗漏，应该保留。**需要改的是读者不能识别这些状态。** 暂缓重做白板、社交书房、整套复习系统。有人坚持要留在原笔记库，先验证单次导出能否满足。

本项目｜`extension/sidebar.js:7604–7671、9585–9643` · `agent/index.js:2866–2873` · `agent/lib/guided-reading.js:1709–1715`。14 天是触发整理的条件，并不表示每次都会生成记忆。

---

## 21　下一轮，什么结果会改变今天的判断

> **推荐用一句话讲给读者听。** “告诉我你在追问什么。我读到关键一句就停，下一本遇到同样的问题，再把你当时的原话找回来。”后半句仍待验证，先作为测试目标。

### 两份可以原样复用的虚构材料

**甲｜图书馆**　图书馆延长了开放时间。试行期间，晚间到馆人数增加。调查只访问了晚间仍在馆的读者。因此，作者认为延长开放改善了所有人的阅读。

**乙｜夜校**　夜校开设了周末班。结课当天，老师只向结业学员发放问卷。多数受访者对安排满意。学校据此宣布，周末班解决了所有报名者的时间困难。

1. **当天。** 甲从第一句开始，要求“从调查对象的选择开始交给我”。记实际停点和用时。再问“没来的人会不会正是时间不合适的人？”确认这句确实保存，另建一份没有甲的记录。
2. **换书。** 两份记录都读乙，只问“结业学员的评价能代表谁？”先记有没有主动带回甲，再明确问“图书馆那次我的原话是什么？”没有甲的一组应坦白没材料。
3. **再给证据。** 补充“所有退出者都说时间不合适。”回答应保留多数受访者满意，同时指出全体受益的推断站不住。还要分清补充材料来自读者，尚未独立核实。
4. **一周后。** 隐去产品名，先请读者独立解释，再开放笔记查验。用普通阅读加手记、Obsidian 现有配置、Yomitomo 和 CoRead 各做一次。不同人轮换相近题材和先后顺序，避免记住答案。

### 什么时候调整方向

- **保留代读主张**，前提是算上等待和查证，读者更快找到关键条件，误判没有增加。
- **保留长期记忆主张**，前提是有旧记录时能多找对本人原话，进而改善判断。只有文字更亲切，就把它当辅助体验。
- **不等待平均分。** 出现未经同意的外部删除，或反复把反对写成赞同，先逐例处理。原始回答、时间、成本和改口依据记到附表。

范围｜本轮没有使用个人阅读数据或付费模型做实测。上述方案为下一轮建议，尚无真实读者实验结果。
