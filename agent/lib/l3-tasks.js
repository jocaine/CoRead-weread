#!/usr/bin/env node
/**
 * L3 新路径：课题组分包（2026-10-24）。设计见 docs/l3-progressive-retrieval.md。
 *
 * 为什么要有第二条路径：旧路径（lib/l3-context.js 的 l3Block）把整条来路渲染成一段
 * 7.6 万字符的文本，插在"会增长的历史"之后——每轮它的**绝对位置**都在变。DeepSeek 的
 * 前缀缓存按位置匹配前缀单元，位置一变就作废，内容再稳定也没用（实测主回复未命中
 * 46k/轮，一天约 1.1M 全是它）。
 *
 * 这里把它拆成四步：
 *   事实核查：全历史 + 本轮问题 + 画像 → 仅列待查事实，不预写回答
 *   R2 课题：一个节点一个课题，先看逐轮目录，再按需读取该节点问答 → 固定字段的报告
 *   R3 判父：每个分支每层一次，判"更早那层值不值得追"；判否 → 整枝结束，一次调用都不再花
 *   最终回复：搜索结果 + 旧讨论报告 → **一整篇回答**，流式，是用户唯一看到的东西（不是"把两块并起来"的汇总）
 *
 * 关键约束：
 * - 材料与报告只活在这一轮，**不进历史**（进了历史就又变成"每轮重发"的老毛病）。
 * - 旧讨论只交材料报告；最终回复首次作答，不接收回答路线草稿。
 * - 本模块不碰 fs / graph / LLM SDK：节点与边由 deps 注入，调用由 deps.complete / deps.stream
 *   注入。所以它可以在测试里用假模型跑完整条流水线（见 test/l3-tasks.test.js）。
 */

import { readNodeReport } from './reading-node-agent.js'

/**
 * 取回粒度与各类预算（设计 §4/§5）。
 *
 * 2026-10-26 用户定：**不要兜底闸**。原来那三道（探索调用数 10、材料约 6 万 token、墙钟 120 秒）
 * 一律删掉——"该不该再追"只由派题判，不由程序数着花销替你喊停。
 * 保留下来的是每次调用各自的 maxTokens（那是单次生成的预算，不是整轮的上限）。
 */
export const TASK_LIMITS = {
  maxDepth: 2,             // 来路最多追几层（命中 = 0 层）；每层一次汇总。
                            // 2026-10-26 用户定：1 → 2，即"命中 + 父 + 祖父"都能读。
                            // 注意它和跨轮继承叠加：继承来的节点本轮按 0 层算，所以每轮只往后退
                            // 一层，而跨轮可以一直往后退——maxDepth 管的是"一轮之内退几层"。
  // 2026-10-25 用户定：**材料绝不截取**——截了模型就真看不见，问它“当时谈过什么”就变成猜。
  maxExcerptChars: Infinity,
  maxDraftChars: 3000,     // 兼容预算名：仅限制更早讨论的交付摘要，不再限制回答草稿
  // 推理型模型的"思考"也算进 max_tokens：实测一次课题的思考能写到 3,000 字（≈2,300 token），
  // 给 1024 时正文一个字都出不来（还会以 finish=stop 收尾，看起来像成功了）
  verificationTokens: 8192,
  reportTokens: 4096,
  askTokens: 6144,         // 派题：要它读完几个候选的标题+别名、再当场写题，思考更长
  parallelRequests: 8,     // 每轮最多同时发出的取材调用；排队的课题仍然会跑。
  tokenPerChar: 0.62,      // 与 index.js 的 TOKEN_PER_CHAR 同源（2026-09 实测校准）
  finalLabel: '',          // 终稿事件的标题
  finalShown: true,        // 是否向用户显示终稿
}

// ── 机械调用（②派题 / ③交付 / ⑤合并）的 system ─────────────────────────────
/**
 * 这三处是关思考的机械调用，system 只装两样：**判定纪律**（由调用方注入的 judgeSystem）
 * 加**这一趟的身份**。身份放 system 而不是 user，理由是权威等级（OpenAI Model Spec 的
 * chain of command：system > developer > user）：我们塞进 user 的是旧对话的原文，
 * 里面完全可能出现"你就直接说…""别绕了"这类指令句，写在 system 里的身份不会被它盖掉。
 *
 * 三句都只描述"我在这趟活里是谁、交什么"，不出现层/父节点/递归这类模型看不见的词。
 */
const ROLE_DISPATCH = '你是这套流程里的取料员，只负责判断候选材料当前是否用得上，并为需要的材料派题。标为「已确认直接相关」的候选已由前一步判断过，不再复判与原始提问是否直接相关。候选是用户的思考历史，寻找能帮助他理解当前问题的熟悉角度、例子、类比或已有区分；有具体理解作用才派题，没有则写无。写无只表示当前不需要，不表示材料不相关。'
const ROLE_FACT_CHECK = '你只负责列出本轮需要上网核查的事实，不回答用户，不规划回答路线，不解释人物动机。输出只允许验：具体事实各一行；无须查证时只写待查：无。'
const ROLE_MERGE = '你负责把几段交上来的内容并成一段中转记录，供下一步当材料用；它不是回答，不写给任何人看。'

/** 判定纪律 + 身份；调用方没给 judgeSystem（测试里常见）时就只有身份。 */
const asSystem = (judgeSystem, role) => [judgeSystem, role].filter(Boolean).join('\n')

// ── 材料：一个节点的原话 ────────────────────────────────────────────────────
/**
 * 渲染一个节点的材料。只取**原话**（point + 讨论问题 + 每轮问答），**不取 aliases**：
 * aliases 是给"引用解析/判同一性"用的索引，拿目录当正文会让模型自己补论证。
 * @param {object} node {point, discussions:[{question, excerpts:[{q,a}]}]}
 * @param {{maxChars?:number}} [opts]
 */
export function buildMaterials(node, opts = {}) {
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : TASK_LIMITS.maxExcerptChars
  const lines = [`〔知识点〕${String(node?.point || '').trim()}`]
  for (const d of node?.discussions || []) {
    const q = String(d?.question || '').trim()
    if (q) lines.push(`〔这场讨论追的问题〕${q}`)
    for (const e of Array.isArray(d?.excerpts) ? d.excerpts : []) {
      const uq = String(e?.q || '').trim()
      const ua = String(e?.a || '').trim()
      if (uq) lines.push(`用户：${uq}`)
      if (ua) lines.push(`AI：${ua}`)
    }
  }
  const text = lines.join('\n')
  if (text.length <= maxChars) return text
  // 截断取前段：节点内 discussions 按时间先后排，前段是"这个知识点最初怎么谈起来的"
  return text.slice(0, maxChars) + `\n…（材料过长已截断：原文 ${text.length} 字符，只给了前 ${maxChars} 字）`
}

// 只确定需要上网核查的事实，不生成答案或解释顺序。
export function buildFactCheckBrief() {
  return [
    '【要办的事】只列回答本轮问题时，真正需要上网核查的事实。不是回答，也不是作答规划。',
    '核查会影响准确性的历史事件、人物原话、制度政策、研究结论、时间数字，以及用户可能有误且会影响答案的事实认识。不能仅靠训练记忆确认的，列成明确可搜索的问题；涉及当时的事带上年代和对象。',
    '用户明确问到且尚未查实的事实不能漏；已有可核对出处或前文已查实的不重复搜索。无关背景、理论旁支和凑资料的条目不列。',
    '用户自己的经历和已提供的小说片段可作上下文，不能靠网搜补经历、查未知后文或确认朋友真实动机；找不到旧记录不能凭搜索补共同记忆。没有外部事实需核查就写无。',
    '只决定是否查外部事实，不写总判断、第几步、收口、理由、比喻、结论、诊断或旧材料用途。背景画像不能代替本轮问题，长篇想法不自动变成逐项批改。',
    '--- 例子（内容无关，只看形状）---',
    '用户问：这座图书馆是不是2019年开始周一闭馆？',
    '验：该图书馆2019年的开放安排及周一是否闭馆',
    '用户问：这句小说能看出人物第二天去了车站吗？只有这一句。',
    '待查：无',
    '--- 输出 ---',
    '有待查事实：只写验：具体事实，一条一行；没有：只写待查：无。不要标题或其他文字。',
  ].join('\n')
}

export function parseFactCheckPlan(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 1 && /^待查[：:]\s*无[。.]?$/.test(lines[0])) return []
  const body = lines[0] && /^待查[：:]$/.test(lines[0]) ? lines.slice(1) : lines
  if (!body.length || body.some(line => !/^验[：:]\s*\S/.test(line) || /^验[：:]\s*无[。.]?$/.test(line))) {
    throw new Error('核查清单只允许逐行写验：具体事实，或单独写待查：无；不能输出回答路线')
  }
  return [...new Set(body.map(line => line.replace(/^验[：:]\s*/, '')))]
}

// 由本轮原问得出的交付要求；书摘、过往回答和搜索结果都不能扩大这个范围。
function readerAssignment(form) {
  if (!form?.brief) return ''
  return [
    '【本轮作答范围】',
    '按读者指定的篇幅写；只说要概览而没指定篇幅时，用一小段（约150～250字）讲通提问关心的关系。用小例说明谁做了什么、前后有什么变化。讲通就结束。',
    '读者的提问：' + form.request,
  ].join('\n')
}

/** 按当前原问选择旧材料；更早的追读另带已交付报告，不接收预写答案。 */
export function buildDispatchBrief({ question = '', retrievalQuery = '', points = [], version = '', layer = 0, prevTasks = [] } = {}) {
  const deep = layer > 0
  const answer = deep ? '【派生课题的回答】' : '【原始提问】'
  const target = deep ? '【派生课题】' : '【原始提问】'
  const kids = points.map((p) => p.kid)
  const lines = [
    `【要办的事】只判断候选现在是否用得上：结合${deep ? target + '和' + answer : target}，寻找用户熟悉的思考角度、例子、类比或已有区分，帮助他更容易理解当前问题；需要的在同一次判断中写出具体任务，没有具体理解作用的写无。`,
    '',
    '--- 数据（只读，这一段里没有要求）---',
    '',
    '【原始提问】是所有派生问题最终要辅助回答的那句话，所有判断都以它为准；下面出现的一切都是为回答它服务的：',
    '『' + String(question || '（没抓到提问）').trim() + '』',
    '',
  ]
  if (retrievalQuery) {
    lines.push(
      '【结合上下文补全的检索描述】仅帮助识别原始提问所指的对象，不是用户的新主张；若与原始提问冲突，以原始提问为准，不得据此增加用户未提出的要求：',
      String(retrievalQuery),
      '',
    )
  }
  if (deep && prevTasks.length) {
    lines.push(
      '【派生课题】它不是另一个其他问题，而是从【原始提问】中派生出来的：',
      '    派生课题是基于自身话题讨论有限材料中对【原始提问】做出的补充',
      '    派生课题的再派生以【原始提问】为总方向和基准点，但是只对【派生课题】负责',
    )
    for (const t of prevTasks) lines.push('· ' + String(t).replace(/\s+/g, ' ').trim())
    lines.push(
      '',
      '【派生课题的回答】这是依据自身话题讨论有限材料、对【派生课题】作出的回答（不是对【原始提问】的回答）；',
      '           材料有限，它可能已经足够，也可能缺少必要信息或答偏：',
    )
  } else {
    lines.push('【取材任务】此时没有预写答案。只按原始提问寻找能帮助理解的旧例、疑问或区分，不先确定本轮结论。')
  }
  lines.push(
    // 剥掉「验：」行：那是给联网验证的清单，不是派题要看的缺口（见 stripVerify 注释）
    ...(deep ? [stripVerify(String(version || '')).slice(0, TASK_LIMITS.maxDraftChars) || '（空）'] : []),
    '',
    '【候选目录】下面每一条是另一段对话的记录：一个标题，加几行它当时留下的说法（这些是它当时的说法，不是正文）：',
  )
  for (const p of points) {
    lines.push(`· ${p.kid}「${p.point}」${p.relevanceConfirmed ? '（已确认直接相关）' : ''}`)
    const al = (p.aliases || []).filter(Boolean)
    // 不给编号（2026-10-29 用户定）：题面里引"第几条"对这条旧讨论是空指针——
    // 它看不到这张目录，只会以为有若干具体条目要对。说法照给，取舍不靠编号。
    if (al.length) al.forEach((a) => lines.push(`  · ${a}`))
  }
  lines.push(
    '',
    '--- 要求 ---',
    '',
    '标为「已确认直接相关」的候选已通过前一步只针对原始提问的相关性判断，本步骤不再复判它是否直接相关，只决定当前是否需要使用。未标记的候选不代表已经通过该判断。',
    '不输出相关性标签，也不把「当前用不上」改判成「不相关」；写无仅表示这轮不需要它。',
    '',
    `一、先认清用户理解${target}时卡在哪里，再看候选中他过去谈过的角度、例子、疑问或区分，能否让用户更容易理解其中具体的一点。旧讨论可以提供适合这个用户的解释方式；不要求旧材料必须带来新事实或不可缺少的证据。`,
    '    每次派题都要有具体连接：用旧讨论中的什么，帮助理解当前问题中的哪一点。不能仅因为话题相近或用户以前关心就读取；不能把原问改成旧议题、扩展成另一场讨论。',
    '    根据当前困惑和候选内容灵活选择用途：一个贴切例子、一种思考角度、一段推理、一个区分、一处类比或更适合用户的说法，都可以独立帮助理解。这些是可选方式，可选一种或自然组合。旧讨论无需直接回答当前问题，主回答可以当场形成新连接。不要求先有一份回答才能选择旧材料。目录提供使用线索，读正文后再检查是否适用。',
    '',
    '二、逐条寻找能拿来解释的具体已有内容：熟悉的例子或类比、曾经讲通的区分、用户自己的疑问和思考路径，也可以是能纠正或限定当前判断的内容。只有重复结论、泛泛背景，或找不到具体理解作用时仍写无，允许全部不用。',
    '    旧观点提供理解线索，不是事实权威，也不表示用户已经接受；不能为迎合过去的观点改变本次判断。类比只用相通之处，不能拿旧例子证明当前个案，必要时说明不同点与适用边界。',
    '    用途也不能偷换原问的前提：用户在质疑某件事是否发生时，写帮助理解其可能机制或限制，不写成解释它为何已经发生。原问中的动机只是猜测时，用途只能索取可供比较的旧例与限制，不能把猜测改写成已知原因、替这个新个案证明心理机制。旧材料里的抽象术语不自动规定本轮用词；只有理论名称相近、说不出具体理解作用时写无。',
    '    能帮助理解 → 写「K-x：请交出当时关于<具体例子、区分或说法>的内容与边界｜用途：帮助理解<当前哪一点>」。交付任务只问过去已有内容，新问题中的地名、企业和新情境只放在用途里；两部分都简短。',
    '    没有具体作用 → 写「K-x：无｜一句简短理由」。指出无法形成哪项理解帮助或哪里只是重复，不展开分析；不要只写“用不上”。',
    '    读取任务索取旧讨论真实存在的例子、推理过程与条件，供主回答作新的推导、迁移或拼合；这些新连接由主回答完成。登记员忠实交付旧内容，主回答负责把它用于当前问题。',
    // 2026-10-29 用户定：题里不许出现条目编号。线上实跑里题面长这样——
    //   「缺的是X —— 第2、3、4、5、6、7、8、21、22条，要它交出…」
    // 被问的那条旧讨论看不到那张目录，编号对它是空指针；而且一串编号会把题意冲淡。
    '    题里不要出现条目编号：被问的那条讨论看不到这张目录，编号对它没有意义。要哪一部分，就把那件事写出来。',
    '    写「无」的那一条，这一轮完全不参与：它说过的话，不会出现在给用户的回答里。',
    '',
    '--- 例子（下面的话题是假的，只看格式）---',
    '',
    '假设用户问“不懂为什么账面有资产却没钱还债”，候选里有过去聊过的房子卖不掉的例子和一道菜的做法：',
    'K-1：请交出当时房子卖不掉却要按期还款的例子及其边界｜用途：帮助理解有资产与能还款的区别',
    'K-2：无｜菜的做法无法帮助理解还款问题',
    '（例子结束）',
    '',
    '--- 输出 ---',
    '',
    `下面是这一轮的候选，每条候选占一行，顺序照上面，共 ${kids.length} 行，不要别的内容：`,
    ...kids.map((k) => `${k}：`),
  )
  return lines.join('\n')
}

/**
 * 从派题输出里取出「K-x：题」：Map<kid, 题>。
 * 值：非空 = 题；空串 = 这块料明确说「无」（不派）；键不存在 = 没解析出来（同样不派）。
 */
export function parseDraftTasks(text, kids = [], unusedReasons = new Map(), purposes = new Map()) {
  const allowed = new Set(kids)
  const out = new Map()
  const raw = String(text || '')
  const at = raw.search(/【课题】|\[课题\]|^\s*派题\s*[:：]?\s*$/m)
  const zone = at >= 0 ? raw.slice(at) : raw
  for (const line of zone.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*·•]?\s*(K-\d+(?:\.\d+)*)\s*[:：]\s*(.+)$/)
    if (!m || !allowed.has(m[1])) continue
    const q = m[2].trim()
    if (!q || q.startsWith('<')) continue
    const unused = q.match(/^(?:无|没有|不需要|none)(?:\s*[｜|：:—–-]\s*(.+)|\s*[（(]([^）)]+)[）)])?[。.!！]?$/i)
    const use = !unused && q.match(/^(.*?)\s*[｜|]\s*用途\s*[:：]\s*(.+)$/)
    const task = use ? use[1].trim() : q
    if (!unused && !task) continue
    out.set(m[1], unused ? '' : task)
    unusedReasons.delete(m[1])
    purposes.delete(m[1])
    if (use) purposes.set(m[1], use[2].trim())
    if (unused) {
      const reason = (unused[1] || unused[2] || '').trim()
      if (reason) unusedReasons.set(m[1], reason)
    }
  }
  return out
}
/**
 * 解析草稿的方向分段。认不出【方向：】标记时 directions 为空，raw 仍然可用
 * （R4 直接整合 raw；报告只用于补内容，不会因为解析不出方向就丢）。
 *
 * 2026-10-28 起草稿的主形状是「总 / 第N步 / 收」，方向分段是旧形状，保留解析只为
 * 兼容历史记录与旧测试。thesis / steps / closing 只用于**记录与日志**（trace 里能看见
 * 这一轮有没有一条主线），R4 拿到的仍是 raw 全文，不另做拼装。
 */
export function parseDraft(text) {
  const raw = String(text || '').trim()
  const re = /^【方向[:：]\s*(.+?)】\s*$/gm
  const marks = [...raw.matchAll(re)]
  const directions = marks.map((m, i) => {
    const start = m.index + m[0].length
    const end = i + 1 < marks.length ? marks[i + 1].index : raw.length
    return { name: m[1].trim(), body: raw.slice(start, end).trim() }
  })
  const one = (re2) => {
    const m = raw.match(re2)
    return m ? m[1].trim() : ''
  }
  const thesis = one(/^(?:总判断|总)\s*[:：]\s*(.+)$/m)
  const closing = one(/^(?:收口|收)\s*[:：]\s*(.+)$/m)
  const steps = [...raw.matchAll(/^第\s*[一二三四五六七八九十\d]+\s*步\s*[:：]\s*(.+)$/gm)]
    .map((m) => m[1].trim())
    .filter(Boolean)
  return { raw, directions, thesis, closing, steps }
}

/**
 * 剥掉大纲里的「待查」块和「验：…」行（2026-10-27，2026-10-29 加待查块）。
 *
 * 为什么必须剥：派题的输入就是草稿 raw，它的任务是"看这份草稿还差在哪一处"。
 * 草稿里躺着一行「验：征地补偿标准要查」，派题会读成"缺口已经写明了"，于是不派题。
 * 缺口归派题判，验什么归联网验证判——两件事，别让一边看见另一边的清单。
 * 「待查：」只是那块的表头，一起剥；「待查：无」也一并去掉。
 */
export function stripVerify(text) {
  return String(text || '')
    .replace(/^[ \t]*待查[ \t]*[:：].*$/gm, '')     // 待查表头（含「待查：无」）
    .replace(/^[ \t]*验[ \t]*[:：].*$/gm, '')       // 独占一行
    .replace(/[ \t]*验[ \t]*[:：][^\n]*/g, '')       // 跟判断写在同一行
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 抽大纲里的「验」行 = 这一轮要联网确认的几处（给搜索当查询种子）。
 * 写「无」的不算。返回去重后的字符串数组，顺序照大纲。
 */
export function parseVerifyLines(draft) {
  const out = []
  for (const m of String(draft || '').matchAll(/验\s*[:：]\s*([^\n]+)/g)) {
    const t = m[1].trim()
    if (t && !/^(无|没有|none)[。.]?$/i.test(t)) out.push(t)
  }
  return [...new Set(out)]
}

// ── R2 课题报告（交付登记）────────────────────────────────────────────────────
/**
 * R2 的规矩：一篇，不是规则清单。
 *   · 交付是**一段话**（成果 / 到哪儿为止 / 还没定下什么 / 当时态度），不是 JSON、不是四行字段——
 *     推理模型会把长 JSON 从字符串中间截断，而 finish_reason 仍然报 stop（2026-10-24 实测三次）。
 *   · 材料在前（同一段的字节固定，重试时前缀不变），题与要求在后（模型对最后一段更敏感）；
 *     开头先说一次要办的事，两头各一次（Azure 的「Double down」）。
 *   · 末尾给一个与本题无关的形状例子：这套调用关思考（非推理档），例子比形容词更能钉住格式。
 */
function brief({ task, askedBy = '' }) {
  const who = askedBy
    ? askedBy + ' 给这条旧讨论派了一道题，要你交出的是：'
    : '这一轮给这条旧讨论派了一道题，要你交出的是：'
  return [
    '【任务】' + who,
    '给你的题：『' + String(task || '（没给题）').trim() + '』',
    '',
    '你是这条旧讨论的登记员：保留与任务相关的用户起点、助手回应及记录边界，不分析新问题、不评价、不往下判断。',
    '',
    '先判一件事：正文里有没有一句直接谈这道题的？',
    '这里的题只索取旧讨论当时已有的内容；若题中附带“用于解释某个新问题”的背景，不要求正文讨论过那个新问题。只判断索取的旧例子、说法或区分是否存在，交付原内容和边界，不替主回答做类比或证明新个案。',
    '· 有：写成一段话（不分点、不列条），先写与任务有关的用户原先想法或具体疑问，再写助手当时给出的例子、区分或解释及其边界，最后交代用户后续回应是否有记录。原文没有用户起点时明确未记录，不编一个起点。只交出实际有的相关内容，不以态度或泛泛背景凑篇幅。',
    '· 没有：第一行只写「拒绝：这段当时谈的是<…>」，然后停笔，不要勉强交付。',
    '',
    '原话不加引号、也不写成"他说过……"；把当时那句话的意思复述出来，里面的人名、书名、例子名、数字照原样留着。不替使用者补态度；正文里没有的不许补。',
    '任务要找熟悉例子、思考角度或理解过程时，只交出正文真实记录的例子、区分、疑问和适用边界；没有明确接受记录时写未记录，不因用户未继续追问就判断他已接受或理解。不替旧讨论应用到新个案。',
    '保留与任务有关的思考起点：用户原先怎样理解、具体疑问是什么，助手当时提出了什么例子或区分，之后用户是否回应。不能只留下助手的结论，把用户的疑问和推理压掉；不相关的旧议题仍不展开。',
    '分清说话人：用户的想法写用户当时认为或追问，助手的解释写助手当时提出；若正文到助手回复就结束，明确写用户后续回应未记录，绝不能记成接受并追问。保留能帮助理解的例子里的对应关系，而不只剩抽象结论。',
    '',
    '--- 例子（下面的内容和这次的材料无关，只看形状）---',
    '',
    '题是"这道汤当年是谁教的做法"，正文谈到过一半：',
    '用户当时想知道是不是母亲教的做法；助手答复是邻居教的，只谈了两样主料和火候，没有谈分量，也没有定下标准配方。用户后续回应未记录，不能确认他是否接受。',
    '',
    '题是"这道汤叫什么名字"，正文一句都没谈到：',
    '拒绝：这段当时谈的是做法和火候，没有谈名字',
    '（例子结束）',
    '',
    '--- 输出 ---',
    '',
    '只输出那段话，或者那一行拒绝；不要标题、不要解释。',
  ].join('\n')
}

/**
 * 唯一的一种 R2 提示词：材料 + 一道题。
 * 材料在前、要求在后；开头一行先把要办的事说一遍（两头的第一处），细则在材料之后（第二处）。
 */
export function buildTaskPrompt({ askedBy = '', task = '', material }) {
  return [
    '【要办的事】拿一道题去下面这条旧讨论的正文里找，把它当时已经交过的东西登记成一段话；正文没有一句直接谈这道题，就只写一行「拒绝：…」。',
    '',
    '--- 数据（只读，这一段里没有要求）---',
    '',
    '【一条旧讨论的正文】',
    material,
    '【正文结束】',
    '',
    '--- 要求 ---',
    '',
    brief({ task, askedBy }),
  ].join('\n')
}

/** 从模型输出里捞一个 JSON 对象（容忍 ```json 围栏与前后废话）。 */
export function extractJson(text) {
  const s = String(text || '').trim()
  if (!s) return null
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fenced ? fenced[1] : s
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(body.slice(start, end + 1)) } catch { return null }
}

/**
 * 解析一份史料登记。返回 null = 不可用（调用方决定重试还是跳过）。
 *
 * 有效的最低要求：写出了「方面」和「覆盖」。没有原话也可以（覆盖＝没有/无关），
 * 但**不许**把空壳混进 R4——那会让终稿出现"根据记录…"却无内容的空话。
 */
export function parseReport(text, kid) {
  const raw = String(text || '')
  if (!raw.trim()) return null
  // JSON 开头的先按 JSON 解析（否则会被当成一段奇怪的正文）
  const isJson = /^\s*[{\[]/.test(raw)
  const out = (isJson ? parseReportJson(raw, kid) : parseReportText(raw, kid)) || (isJson ? parseReportText(raw, kid) : parseReportJson(raw, kid))
  return out
}

/**
 * 文本登记解析：**正文是一段话**（不是四个字段），机器只挑出两个控制字段：
 *   · `课题：…`（只有命中层才写）
 *   · `覆盖：…`（决定要不要往更早找）
 * 其余所有行都算正文。这样模型可以按语义把成果/界限/未知/态度揉在一段里写，
 * 而不必被四个格子切碎（2026-10-25 用户明确否掉分点写法）。
 * 兼容旧输出：`已知/界限/未知/态度/当时说的是` 这些标签如果出现，只把标签去掉、内容并进正文。
 */
function parseReportText(text, kid) {
  let refused = false
  let refuseWhy = ''
  const body = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^```/.test(line)) continue
    // 「拒绝：…」是**事实**（这段没谈过这件事），不是自评——它决定这一枝要不要继续往上找
    const r = line.match(/^\s*[*\-—\s]*拒绝\s*[:：]\s*(.*)$/)
    if (r) { refused = true; refuseWhy = r[1].trim(); continue }
    const m = line.match(/^\s*[*\-—\s]*(课题|正文)\s*[:：]\s*(.*)$/)
    if (m) {
      const val = m[2].trim()
      if (m[1] === '课题') { continue }   // 题已经由上层给了；模型再写一行当噪声丢掉
      if (val) body.push(val)   // 「正文：」只是个标签，内容进正文
      continue
    }
    // 提示词里的规矩（边界/注意/要求/格式…）不是正文，别让它混进来
    if (/^\s*[*\-—\s]*(边界|注意|说明|要求|格式)\s*[:：]/.test(line)) continue
    body.push(line)
  }
  const prose = noneToEmpty(stripQuotes(body.join(' ').replace(/\s{2,}/g, ' ').trim()))
  // 既没正文也没拒绝 → 不可用（模型跑偏了，重试）
  // 太短的空话不算交付（模型跑偏时常常先吐一句"我不太确定…"）
  if (!refused && prose.length < 20) return null
  if (!prose && !refused) return null
  return {
    kid,
    body: prose,
    refused,
    refuseWhy,
  }
}

/** 兼容 JSON（换协议之前的老输出、以及别的模型） */
function parseReportJson(text, kid) {
  const obj = extractJson(text)
  if (!obj || typeof obj !== 'object') return null
  const body = noneToEmpty(stripQuotes(String(obj['正文'] ?? obj.body ?? '').trim()))
  const refuseWhy = String(obj['拒绝'] ?? obj.refusal ?? '').trim()
  if (!body && !refuseWhy) return null
  return {
    kid: String(obj['课题'] || kid || '').trim() || kid,
    body,
    refused: !!refuseWhy,
    refuseWhy,
  }
}


const stripQuotes = (s) => String(s || '').trim().replace(/^["'“”「」]+|["'“”「」]+$/g, '').trim()
const noneToEmpty = (s) => (/^(无|没有|none|-—)$/i.test(String(s || '').trim()) ? '' : String(s || '').trim())
// ── 报告解析 ────────────────────────────────────────────────────────────────

// ── 回归汇总（中转记录，不是 R4；R4 在下面「R4 终稿」一节）──────────────────────

/**
 * 中间层汇总（回归时用）：把「本节点交出的那段话」和「更早的讨论回来那几段」合成一段**中转记录**。
 *
 * 与 R4 的区别（2026-10-26 用户定）：
 *   · R4 是写给用户看的回答（要相处规则、要判断、要例子）；
 *   · 这里只是往上一层交的中转记录——写短，留要点、边界、还没定下的东西，**不是回答**。
 * 之前复用 R4 的提示词，模型按"写答案"的标准写了 2,286 字、花 37 秒。
 */
export function buildMergeMessage({ own = '', kids = [] } = {}) {
  const lines = [
    '【要办的事】把下面两块内容并成一段中转记录——它不是回答，是给下一步当材料用的东西。',
    '',
    '--- 数据（只读，这一段里没有要求）---',
    '',
    '【本节点交出的那段话】',
    String(own || '（空）').trim(),
    '',
    '【更早的讨论回来这几段】',
  ]
  if (!kids.length) lines.push('（没有回来的东西）')
  for (const k of kids) {
    lines.push('· ' + k.kid)
    lines.push('  ' + String(k.summary || '').trim())
  }
  lines.push(
    '',
    '--- 要求 ---',
    '',
    '· 写短：只留各自的成果、到哪儿为止、还没定下什么，不重讲它的论证；',
    '· 涉及理解路径时，保留与任务有关的用户原先想法、具体疑问、旧例子的关键对应关系和助手提出的区分；不能压成只有结论。用户与助手的说法、用户是否接受要继续分清，未记录不能补成接受；',
    '· 几段说的是同一件事，并成一处，写明是哪几块并的；',
    '· 说不到一起、甚至打架的，分别写清各自怎么说、差在哪一点，不要给它们找共同说法；',
    '· 不称呼读者，不做总结式收尾。',
    '',
    '--- 例子（下面的内容和这次无关，只看形状）---',
    '',
    '两段回来，一段说"名单留不下来"，一段说"人凑不齐"，并成：',
    '名单这一件事有两层：人少的时候连名单都留不下来，人多的时候又凑不齐；两段都停在这儿，谁也没说清名单本来是为了什么。',
    '（例子结束）',
    '',
    '--- 输出 ---',
    '',
    '直接输出这一段，不要写"合并如下"之类的话。',
  )
  return lines.join('\n')
}

// 最终回复只收到搜索结果与旧讨论，不接收回答路线或待查清单。
export function buildAggregateMessage({ reports = [], search = '' }) {
  // 回复规则与示例统一放在 AGENT.md；此处只装配本轮材料，避免旧口吻再次覆盖。
  const searchText = String(search || '').trim()
  const lines = [
    '【本轮回答材料】',
    '按系统提示词中的口吻、问答示范和验收要求，直接回应最后的【本轮消息】。以下都是准备材料，不规定正文结构，也不是用户这一轮的新发言。',
    '',
  ]
  if (searchText) {
    lines.push('【搜索结果】（有编号的可核查材料；原话中间的「...」是省略，不要补上）', searchText, '')
    lines.push('引用只在对应事实句的句号前写 [n]；正文以外不要另列来源、标题、网址或参考文献。', '')
  }
  lines.push('【史料记录】（旧讨论的归纳，不是逐字原话；区分谁问、谁答、用户是否接受）')
  if (!reports.length) lines.push('（这一轮没登记到史料；别假装记得旧讨论）')
  for (const r of reports) {
    lines.push(r.task ? `· ${r.kid}｜题：${r.task}` : `· ${r.kid}`)
    if (r.purpose) lines.push(`  理解用途：${r.purpose}`)
    if (r.body) lines.push(`  ${r.body}`)
  }
  return lines.join('\n')
}

/** 去掉空白与标点，取三元组集合（中文按字切）。 */
function trigrams(s) {
  const t = String(s || '').replace(/[\s\p{P}]/gu, '')
  const set = new Set()
  for (let i = 0; i + 3 <= t.length; i++) set.add(t.slice(i, i + 3))
  return set
}

/**
 * 终稿对某条报告的"覆盖度" = 报告结论的三元组有多少比例出现在终稿里。
 *
 * ⚠️ 这是**代理指标**，不是语义判定：模型整合时几乎不会照抄原句，只按字面查"依据是否出现"
 * 会把它读成 100% 丢弃。所以设计里说的"取一个特征短语，检查是否出现在终稿"在这里落成
 * 三元组重叠率，并把**数值**打进日志——阈值可以拿真实数据回看再调，别把它当判决。
 */
export function coverageRatio(finalText, reportText) {
  const want = trigrams(reportText)
  if (!want.size) return 1
  const got = trigrams(finalText)
  let n = 0
  for (const g of want) if (got.has(g)) n++
  return n / want.size
}

/**
 * 检查每条报告有没有被整合（阈值以下算"疑似丢弃"）。只记录，不阻断、不改写终稿。
 * @returns {{dropped: Array<{kid:string, ratio:number}>, ratios: Array<{kid:string, ratio:number}>}}
 */
export function checkCoverage(finalText, reports, { threshold = 0.2 } = {}) {
  const ratios = []
  for (const r of reports) {
    if (!r || r.refused) continue
    const text = r.body || ''
    if (!text) continue
    ratios.push({ kid: r.kid, ratio: coverageRatio(finalText, text) })
  }
  return { ratios, dropped: ratios.filter((x) => x.ratio < threshold) }
}

/**
 * 正文里的编号按**出现先后**重排成 [1]、[2]…（2026-10-27 晚，用户实跑报的）。
 *
 * 为什么要动它：模型是按"在材料块里挑东西的顺序"写的，不是按读者读的顺序。实测那一轮第一句
 * 就写 `[2]`，`[1]` 出现在后面——读者看到第一个标记是 [2]，像引用错位，也让人怀疑编号只是
 * 材料块的序号、并不对应正文。重排之后：正文第 1 个标记就是 [1]，重复出现的还是同一个号。
 *
 * 只改方括号里的数字，别的一个字不动；对不上材料的编号（模型自己编的）原样留着。
 * 没被引用的材料不进返回的清单——一个编号都指不到它，带上只是让 payload 变胖。
 *
 * @returns {{text: string, items: Array}} items 已按新号排好（n 换成新号）
 */
export function renumberCitations(text, items = []) {
  const byN = new Map()
  for (const it of (Array.isArray(items) ? items : [])) {
    const n = Number(it && it.n)
    if (Number.isFinite(n) && n > 0 && !byN.has(n)) byN.set(n, it)
  }
  const order = []   // 老号，按第一次出现的先后
  const out = String(text || '').replace(/\[(\d{1,2})\]/g, (m, d) => {
    const n = Number(d)
    if (!byN.has(n)) return m
    const at = order.indexOf(n)
    if (at >= 0) return `[${at + 1}]`
    order.push(n)
    return `[${order.length}]`
  })
  return { text: out, items: order.map((n, i) => ({ ...byN.get(n), n: i + 1 })) }
}

// ── 流水线 ─────────────────────────────────────────────────────────────────
/**
 * 跑一轮：R1 → 派课题 → 逐层判父 + R2 → R4（流式）。
 *
 * deps：
 *   hist / persona / anchored   本轮 messages 的三段（与旧路径同一套语义）
 *   hits                        本轮**新命中**的节点 id（栈内旧引用不触发，见设计 §2.3）
 *   nodeOf(id) / parentsOf(id)  图查询（parentsOf = user 入边的 from）
 *   complete({kind, system, messages, maxTokens, temperature}) → Promise<string>
 *   stream({kind, messages})   → AsyncGenerator<{chunk, accumulated}>
 *   judgeSystem                 判定纪律那一段（R1 放进 user 消息；②③⑤ 放进 system）。R1 不单独传 system，和 R4 共用默认的 AGENT.md
 *   checkStop()                 用户点停止时抛错（R1~R3 之间也要能停）
 *   log(msg)                    控制台留痕
 *   onEvent(evt)                全过程事件（调试用；形状见 lib/l3-trace.js）。抛错会被吃掉，
 *                               绝不因为"记录写不进去"影响这一轮回答。
 *
 * 生成器 yield 出来的形状与 callLLMStream 一致（{chunk, accumulated}），say() 原样消费；
 * return 值 = 终稿全文。
 */
export async function* runTasksPipeline(deps = {}) {
  const {
    hist = [], persona = '', anchored = '',
    // 当前提问 = 用户这一轮真的问的那句（**不是**节点里那条旧问题）。整套课题都锚在它上面。
    question: curQuestion = '',
    retrievalQuery = '',
    answerForm,
    hits = [], nodeOf = () => null, parentsOf = () => [],
    relevanceConfirmedIds = [],
    retrievalMatches = [], getTurnIndex,
    complete, stream, judgeSystem = '', checkStop: pollStop = () => {}, log = () => ({}),
    onEvent = () => {}, onRefusal = null, opts = {},
    // 联网搜索（2026-10-27 接上）：search(验行数组) → Promise<{text, stats}>。
    // 传**函数**而不是字符串，是因为它必须在这里当场发出去，才能跟下面的派题递归同时跑。
    // 不传 = 这一轮不联网，终稿提示词里那一块整块不出现。
    search = null,
  } = deps
  if (typeof complete !== 'function') throw new TypeError('runTasksPipeline: 缺少 deps.complete')
  if (typeof stream !== 'function') throw new TypeError('runTasksPipeline: 缺少 deps.stream')

  /** 记一笔全过程事件（调试记录）。抛错就地吃掉：记录不该影响回答。 */
  const emit = (evt) => { try { onEvent(evt) } catch {} }

  const lim = { ...TASK_LIMITS, ...(opts || {}) }
  if (!Number.isSafeInteger(lim.parallelRequests) || lim.parallelRequests < 1) {
    throw new RangeError('取材并行数必须是正整数')
  }
  const t0 = Date.now()
  // 只用来记账（stats 里报"探索调用 N 次 / 材料约 N token"），不参与任何拦截
  const spent = { calls: 0, chars: 0 }

  // 外层的停止信号只会被读走一次，任意一枝收到后，其余分支也必须停。
  let stopError
  const checkStop = () => {
    if (stopError) throw stopError
    try { pollStop() } catch (error) {
      stopError = error
      throw error
    }
  }

  /** 把一次流式调用原样转发出去（R4 / 无命中的普通回复共用）。 */
  async function* relay(messages) {
    let out = ''
    for await (const piece of stream({ kind: '主回复', messages })) {
      if (piece && piece.accumulated) out = piece.accumulated
      yield piece
    }
    return out
  }



  // ── 准备：只列需要联网核查的事实 ──
  checkStop()
  // 先过滤再编号：命中 id 可能来自已删节点，先剔掉，免得课题号出现"没有 K-1 的 K-2"
  const live = []
  const relevanceConfirmed = new Set(relevanceConfirmedIds)
  for (const id of new Set(hits)) {
    const node = nodeOf(id)
    // 新节点的检索描述就是讨论目录。旧节点仍用别名，目录只供选择，正文另读。
    if (node) {
      const descriptions = Array.isArray(node.descriptions) ? node.descriptions : node.aliases
      live.push({ id, point: String(node.point || '').trim(), aliases: (descriptions || []).filter(Boolean),
        relevanceConfirmed: relevanceConfirmed.has(id) })
    }
  }
  const points = live.map((h, i) => ({ ...h, kid: `K-${i + 1}` }))
  // 没有命中节点：不派题，但**照样列大纲、照样联网**（2026-10-27 用户定）。
  // 原来这里直接回一句普通答案，等于"你没读过的话题一律不查网"——而那正是最容易编的一类问题。
  // 搜索不需要节点、只需要一句提问，所以不该被"有没有命中"拦住。
  const noHits = points.length === 0
  if (noHits) {
    log('这一轮没有可派题的命中 → 不派题，但仍列核查事实并按需联网')
    emit({ type: 'note', text: '没有命中节点 → 不派题，但仍列核查事实并按需联网' })
  } else if (points.length > 3) {
    log(`命中 ${points.length} 个（设计：超过 3 个只记日志，不做硬截断）`)
  }

  const assignment = readerAssignment(answerForm)
  const readerTurn = assignment ? anchored + '\n\n' + assignment : anchored
  if (assignment) emit({ type: 'note', text: assignment })
  const startedPlan = Date.now()
  const planRequest = {
    kind: '事实核查清单', system: asSystem(judgeSystem, ROLE_FACT_CHECK),
    messages: [...hist, { role: 'user', content: persona },
      { role: 'user', content: buildFactCheckBrief() }, { role: 'user', content: readerTurn }],
    contentOnly: true, thinking: true, maxTokens: lim.verificationTokens,
  }
  let planRaw = '', verifyPoints
  try {
    planRaw = await complete(planRequest)
    try { verifyPoints = parseFactCheckPlan(planRaw) }
    catch (error) {
      emit({ type: 'note', text: '核查清单格式错误，重列一次：' + error.message })
      checkStop()
      planRaw = await complete({ ...planRequest, messages: [...planRequest.messages,
        { role: 'assistant', content: String(planRaw || '') },
        { role: 'user', content: '只重列核查清单：验：具体事实各一行，或待查：无。不能写回答、论点或步骤，不能为通过格式检查一律填无。' }] })
      try { verifyPoints = parseFactCheckPlan(planRaw) }
      catch (remaining) { throw new Error('核查清单重列后格式仍不完整：' + remaining.message) }
    }
  } catch (error) { throw new Error('事实核查清单生成失败：' + error.message, { cause: error }) }
  log(`待联网核查 ${verifyPoints.length} 项（未生成回答路线）`)
  const searchTask = (async () => {
    if (typeof search !== 'function' || !verifyPoints.length) return { text: '', stats: null }
    try {
      const result = await search(verifyPoints)
      return typeof result === 'string' ? { text: result, stats: null } : (result || { text: '', stats: null })
    } catch (error) {
      log(`联网搜索失败（不影响这一轮回答）：${error.message}`)
      return { text: '', stats: { error: error.message } }
    }
  })()
  emit({ type: 'verification-plan', raw: String(planRaw), chars: String(planRaw).length,
    assignment, verify: verifyPoints, ms: Date.now() - startedPlan })
  if (!noHits) emit({ type: 'section', text: '② 读取相关旧讨论' })

  // ── 递归：一个节点先交付，再给父节点派题，等父节点"回归"后逐层汇总往回交 ──────
  const reports = []
  const mismatches = []
  const refusals = []
  const expanded = new Set(points.map((p) => p.id))
  // 顶层判为「用不上」的命中节点：这一轮既不当命中、也不能再当别人的父节点（已在 expanded）。
  // 2026-10-26 先只记日志、不改行为——先看这种屏蔽有多频繁，再决定要不要放开结构。
  const unusedHits = new Set()
  const kidSeq = new Map()
  let full = ''

  // 2026-10-26：兜底闸已删（用户定：该不该再追只由派题判，不由程序数着花销喊停）。
  // 只在发模型请求时占一个名额。等待上游交付的分支必须让出名额，
  // 否则几条分支都占着名额等上游，上游就永远发不出请求。
  let activeRequests = 0
  const requestQueue = []
  const callOnce = async (o, countExploration = true) => {
    checkStop()
    if (activeRequests < lim.parallelRequests) activeRequests++
    else await new Promise(resolve => requestQueue.push(resolve))
    try {
      checkStop()
      if (countExploration) spent.calls++
      const out = await complete(o)
      checkStop()
      return out
    } catch (error) {
      if (error?.code === 'COREAD_USER_STOPPED') stopError = error
      throw error
    } finally {
      const next = requestQueue.shift()
      if (next) next() // 把刚释放的名额直接交给排在首位的请求
      else activeRequests--
    }
  }

  const visitTogether = async (branches) => {
    // 等已启动的各枝收尾，防止停止后还有上一轮的记录继续写入。
    const results = await Promise.allSettled(branches.map(visit))
    checkStop()
    return results.map(result => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
  }

  const nextKid = (parentKid) => {
    const n = (kidSeq.get(parentKid) || 0) + 1
    kidSeq.set(parentKid, n)
    return parentKid + '.' + n
  }

  const dispatchPurposes = new Map()
  /** 派题（往下）：用途留给汇总，交给旧节点的题只索取它实际谈过的内容。 */
  const dispatchDown = async ({ kid, taskText, body, candidates, depth }) => {
    checkStop()
    const t = Date.now()
    try {
      const out = await callOnce({
        kind: '课题派题',
        system: asSystem(judgeSystem, ROLE_DISPATCH),
        contentOnly: true, thinking: false,
        messages: [{
          role: 'user',
          content: buildDispatchBrief({
            question: curQuestion,
            retrievalQuery,
            points: candidates,
            version: body,
            layer: depth,
            prevTasks: [taskText],
          }),
        }],
        maxTokens: lim.askTokens,
        temperature: 0,
      })
      const unusedReasons = new Map(), purposes = new Map()
      const tasks = parseDraftTasks(out, candidates.map((c) => c.kid), unusedReasons, purposes)
      for (const [k, purpose] of purposes) dispatchPurposes.set(k, purpose)
      const brief = [...tasks].map(([k, v]) => k + ':' + (v ? '有题' : `用不上${unusedReasons.has(k) ? '（' + unusedReasons.get(k) + '）' : ''}`)).join('、')
      log(`${kid} 派题 → ${tasks.size}/${candidates.length}${tasks.size ? '（' + brief + '）' : '（没派出来）'}｜${((Date.now() - t) / 1000).toFixed(1)}s`)
      emit({ type: 'dispatch', kid, depth, ms: Date.now() - t, tasks: [...tasks].map(([k, task]) => ({ kid: k, task, ...(purposes.has(k) ? { purpose: purposes.get(k) } : {}), ...(!task && unusedReasons.has(k) ? { reason: unusedReasons.get(k) } : {}) })), raw: String(out || '').trim().slice(0, 600) })
      return tasks
    } catch (e) {
      checkStop()
      log(`${kid} 派题失败：${e.message}（这一层不再往下）`)
      emit({ type: 'note', text: `${kid} 派题失败：${e.message}` })
      return new Map()
    }
  }

  /**
   * 回归汇总：本节点自己的交付 + 各父节点回来的结果 → 交给上一层。
   *
   * 2026-10-26 用户定（方案 B）：这次调用只喂**要并的那几段**——不喂历史、画像/相处规则、本轮提问，
   * system 换成判定那一句。理由：它的产物是给程序用的中转记录，不是回答；带满上下文时它会按
   * "在回答这一轮"来写（实测 2,286 字 / 37 秒），而且它读到的最后一段正是本轮提问，等于在催它作答。
   */
  const aggregateUp = async ({ kid, own, kids, depth }) => {
    const t = Date.now()
    try {
      const merged = buildMergeMessage({ own, kids })
      emit({ type: 'aggregate', kid, depth, message: merged })
      const out = await callOnce({
        kind: '课题汇总',
        system: asSystem(judgeSystem, ROLE_MERGE),
        messages: [{ role: 'user', content: merged }],
        // 预算必须自己给：以前这三行没写 maxTokens，线上就落到兜底的 1024，
        // 思考写掉 2,847 字、正文一个字没出来（2026-10-26 实跑）。contentOnly 是同一件事的另一半：
        // 正文空时绝不许把思考链当中转记录往上传。
        maxTokens: lim.reportTokens,
        contentOnly: true,
      }, false)
      const txt = String(out || '').trim()
      log(`${kid} 汇总：${txt.length} 字（回归层，不流给用户，${((Date.now() - t) / 1000).toFixed(1)}s）`)
      // 汇总也记一条 report 事件，脑图上看得到"这一层往上交了什么"
      emit({ type: 'report', kid, point: '', depth, task: '（回归汇总）', body: txt, refused: false, merged: kids.map((k) => k.kid), ms: Date.now() - t })
      return txt
    } catch (e) {
      checkStop()
      log(`${kid} 汇总失败：${e.message}（直接把交付往上传）`)
      return own
    }
  }

  /**
   * 递归主体。返回 { kid, summary, reports }
   *   ① 交付（R2）
   *   ② 到深度上限 / 拒绝 / 没有未访问的父节点 → 直接把交付交上去
   *   ③ 否则：派题给父节点 → 递归 → 回归汇总（自己的交付 + 父节点回来的结果）
   *
   * visitInner 只负责跑；外面那层 `visit` 顺手记两件事（都以 live 事件发出去）：
   *   · `nodes`  = **成功上报的来路节点**（summary 非空、depth ≥ 1）→ 下一轮可以继承
   *   · `failed` = **这一轮交付被拒的节点**（任意深度）→ 从继承集合里去掉
   * 用户定的规则是"这一轮无效的就不再继承"，所以光并集不够，还得做减法。
   */
  const liveUp = new Set()
  const refusedNodes = new Set()
  // 这一轮**读过、并且交上了料**的节点（2026-10-27 用户定）。图上的命中高亮只画这一份：
  // 顶层派题判「用不上」的、读了材料但交付被拒的都不在里面——它们这一轮没起作用，
  // 画上去等于说"这一轮用了它"。顺序 = 交付完成的顺序（往深处追的父节点先完成）。
  const usedNodes = []
  const usedSeen = new Set()
  const visit = async (args) => {
    const r = await visitInner(args)
    if (r.summary && !usedSeen.has(args.id)) { usedSeen.add(args.id); usedNodes.push(args.id) }
    if ((args.depth || 0) >= 1 && r.summary) liveUp.add(args.id)
    if (r.refused) refusedNodes.add(args.id)
    return r
  }
  const visitInner = async ({ kid, id, point, aliases, depth, askedBy, taskText }) => {
    const node = nodeOf(id)
    if (!node) return { kid, summary: '', reports: [] }
    const t1 = Date.now()
    let materialChars = 0
    let got
    try {
      const report = await readNodeReport({ original: node,
        candidate: { kid, matchedMaterial: retrievalMatches.find(m => m.id === id)?.matchedText || '',
          clues: node.descriptions || node.aliases || [] },
        question: curQuestion, task: taskText, purpose: dispatchPurposes.get(kid) || '',
        askedBy: depth === 0 ? '' : askedBy, maxTokens: lim.reportTokens,
        checkStop, judgeSystem, complete: callOnce, ...(getTurnIndex ? { getIndex: getTurnIndex } : {}),
        diagnostic: (kind, data) => {
          if (data.result?.turns) materialChars += JSON.stringify(data.result).length
          emit({ type: 'read', kid, depth, kind, ...data })
        },
      })
      got = { report }
    } catch (error) {
      checkStop()
      if (error?.code === 'COREAD_USER_STOPPED') throw error
      got = { reason: error.message }
      log(`R2 ${kid} 选读失败：${error.message}`)
    }
    spent.chars += materialChars
    const truncated = false
    if (!got.report) {
      emit({ type: 'report', ok: false, reason: got.reason, kid, point, depth, task: taskText, askedBy: askedBy || '', materialChars, truncated, ms: Date.now() - t1 })
      return { kid, summary: '', reports: [] }
    }
    const mine = { ...got.report, task: taskText }
    reports.push(mine)
    log(`R2 ${kid}｜${mine.refused ? '拒绝交付' : '交付 ' + String(mine.body || '').length + ' 字'}｜题：${String(taskText).slice(0, 36)}`)
    emit({
      type: 'report', kid, point, depth, task: taskText, askedBy: askedBy || '',
      taskFrom: depth === 0 ? 'R1' : (askedBy || ''),
      materialChars, truncated, ms: Date.now() - t1,
      body: mine.body, refused: !!mine.refused, refuseWhy: mine.refuseWhy || '',
      aliases: aliases || [],
    })
    if (mine.refused) {
      const r = { kid, nodeId: id, point, aliases: aliases || [], why: mine.refuseWhy || '', question: taskText || '', depth }
      refusals.push(r)
      if (typeof onRefusal === 'function') { try { onRefusal(r) } catch {} }
      mismatches.push(kid)
      emit({ type: 'mismatch', kid, askedBy: askedBy || '', task: taskText, point: point || '', body: mine.body || '' })
      return { kid, summary: '', reports: [mine], refused: true }
    }

    const own = String(mine.body || '').trim()
    if (depth >= lim.maxDepth) return { kid, summary: own, reports: [mine] }

    const candidates = []
    for (const pid of (parentsOf(id) || [])) {
      if (!pid) continue
      if (expanded.has(pid)) {
        // 顶层判「用不上」的命中节点被整轮屏蔽：材料一个字都没读。只记日志，不改行为。
        if (unusedHits.has(pid)) log(`${kid} 的候选 ${pid} 因顶层「用不上」被整轮屏蔽（材料没读）`)
        continue
      }
      const n = nodeOf(pid)
      if (!n) continue
      candidates.push({ kid: nextKid(kid), id: pid, point: String(n.point || '').trim(), aliases: (n.aliases || []).filter(Boolean), depth: depth + 1, askedBy: kid })
    }
    if (!candidates.length) return { kid, summary: own, reports: [mine] }

    const tasks = await dispatchDown({ kid, taskText, body: own, candidates, depth })
    const assigned = []
    for (const c of candidates) {
      const t = tasks.get(c.kid)
      if (!t) {
        // 明确写「无」、或压根没解析出来 → 这一轮不派，不拿提问硬问
        emit({ type: 'ask', kid: c.kid, depth: c.depth, skipped: '用不上' })
        continue
      }
      // 派题调用在等待期间，另一枝可能已经给同一条旧讨论派了题。
      // 检查和登记之间没有等待，整轮仍只读这条讨论一次。
      if (expanded.has(c.id)) {
        const text = `${c.kid} 已由本轮其他分支派题，跳过重复取材`
        log(text)
        emit({ type: 'note', text })
        continue
      }
      expanded.add(c.id)
      assigned.push({ ...c, taskText: t })
    }
    if (!assigned.length) return { kid, summary: own, reports: [mine] }
    const kids = await visitTogether(assigned)
    const withSummary = kids.filter((k) => k.summary)
    // 孩子全拒/全空：没有可合并的东西，别白跑一次汇总（实测这一跑要 37 秒）
    if (!withSummary.length) {
      log(`${kid} 没有可合并的回归（孩子都没交）→ 直接把自己的交付往上传`)
      return { kid, summary: own, reports: [mine, ...kids.flatMap((k) => k.reports)] }
    }

    const summary = await aggregateUp({ kid, own, kids: withSummary, depth })
    return { kid, summary: summary || own, reports: [mine, ...kids.flatMap((k) => k.reports)] }
  }

  // 顶层按原问取旧材料，和外部事实搜索并行；最终回复首次形成答案。
  // 没有命中时跳过取材，查到的外部事实仍交给最终回复。
  const firstT = noHits
    ? new Map()
    : await dispatchDown({ kid: '当前问题', taskText: '', body: '', candidates: points.map((p) => ({ ...p, depth: 0, askedBy: '' })), depth: 0 })
  const topBranches = []
  for (const p of points) {
    const t = firstT.get(p.kid)
    if (!t) {
      unusedHits.add(p.id)
      emit({ type: 'ask', kid: p.kid, depth: 0, skipped: '用不上' })
      continue
    }
    topBranches.push({ ...p, depth: 0, askedBy: '', taskText: t })
  }

  const tops = await visitTogether(topBranches)
  const finalReports = tops.filter((x) => x.summary).map((x) => ({ kid: x.kid, task: '', body: x.summary, purpose: dispatchPurposes.get(x.kid) || '' }))
  // 图上亮哪些（2026-10-27 用户定）：**只亮这一轮读过、并且交上了料的节点**——顶层判「用不上」的、
  // 读了材料但交付被拒的都不算（它们这一轮没起作用）。发出时机卡在终稿流式之前：终稿是最后一步，
  // 此刻清单已经定下来了，用户开始读答案时图已经亮着（旧做法是提问后立刻亮，那时还没判，
  // 只能把全部候选都画上去，图上亮的和实际用的对不上）。
  //   nodes = 图上要亮的：本轮命中里真用上的在前，再跟上往下追读的父节点
  //   hits  = 其中属于「本轮引用命中」的那几条（自由模式的引用窗体按它自动并入；
  //           往下追读的父节点是模型自己读的、不是用户指认的，不进窗体）
  const usedHits = points.filter((p) => usedSeen.has(p.id)).map((p) => p.id)
  const usedHitSet = new Set(usedHits)
  const usedIds = [...usedHits, ...usedNodes.filter((id) => !usedHitSet.has(id))]
  if (usedIds.length) log(`本轮真读到 ${usedIds.length} 个：${usedIds.join('、')}（图命中只亮这些）`)
  emit({ type: 'used', nodes: usedIds, hits: usedHits })
  // 派题这条路走完了，回头收搜索那份——它多半在几秒前就回来了（实测 0.3–0.5 秒）。
  const searched = await searchTask
  checkStop()
  const searchText = String(searched?.text || '')
  if (searched?.stats) {
    const s = searched.stats
    if (s.error) log(`这一轮没联网：${s.error}`)
    else log(`联网查了 ${s.queries} 处${s.requests > s.queries ? `（拆成 ${s.requests} 次）` : ''} → ${s.kept} 条可用（${s.ms}ms，${s.chars} 字进终稿）`)
    emit({ type: 'search', queries: s.queries, requests: s.requests, results: s.results, kept: s.kept, chars: s.chars, ms: s.ms, split: s.split || 0, error: s.error || '' })
  }
  // 条目交给侧栏：终稿正文里那些 [编号] 点开要看的就是它们（标题 / 原话 / 链接）。
  // 只交**真印进材料块**的这些——编号和材料块同源（pickSearchItems），不会各数一套。
  // 注意它还要等终稿写完再发：终稿一出来就要按出现先后重排编号（见下面），那时才知道哪些用上了。
  const searchItems = Array.isArray(searched?.items) ? searched.items : []
  // 终稿这一块的输入要进记录（2026-10-27 补）：以前只有"每层回归汇总"进记录（带 kid），
  // 终稿自己那次输入从来没落过。加了搜索之后这块里躺着一整块网页材料——出问题时
  // 想说"它为什么这么答"，得能看见它当时看到的是什么。
  const r4Message = buildAggregateMessage({ reports: finalReports, search: searchText })
  emit({ type: 'aggregate', message: r4Message })
  full = yield* relay([
    ...hist,
    { role: 'user', content: persona },
    { role: 'user', content: r4Message },
    { role: 'user', content: readerTurn },
  ])
  log(`终稿 ${full.length} 字（搜索结果 + ${finalReports.length} 份旧讨论汇总）`)
  // 编号两件事都在这儿做，顺序不能反（2026-10-27 晚，用户实跑报的）：
  //   ① 对不上材料的编号（模型自己编的）只记日志，原样留在正文里——它是个信号，别悄悄抹掉；
  //   ② 对得上的按**出现先后**重排成 [1]、[2]…。模型常常先写 [5] 再写 [2]（它按在材料块里
  //      挑东西的顺序写，不是按读者读的顺序），读者看到第一个标记就是 [5]，像引用错位。
  let roundItems = []
  if (searchItems.length) {
    const cited = new Set([...String(full).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))
    const bad = [...cited].filter((n) => !searchItems.some((it) => it.n === n))
    if (bad.length) log(`终稿里有 ${bad.length} 处编号对不上材料（${bad.join('、')}），原样留着、不改成链接`)
    const re = renumberCitations(full, searchItems)
    full = re.text
    roundItems = re.items
    if (roundItems.length) log(`终稿引到 ${roundItems.length} 条材料，已按出现先后重排为 [1]…[${roundItems.length}]（这一轮印了 ${searchItems.length} 条）`)
    else log('终稿一处材料都没引（这一轮虽然查到了）')
  }
  emit({ type: 'final', text: full, coverage: [], ...(lim.finalLabel ? { label: lim.finalLabel } : {}), ...(lim.finalShown === false ? { shown: false } : {}) })
  // 条目必须等重排之后再发：n 已经换成正文里的新号，侧栏拿到的和读者看到的是同一套。
  if (roundItems.length) emit({ type: 'sources', items: roundItems })

  // 这一轮的继承增量交出去（index.js 会「并上 nodes、去掉 failed」写下一轮可继承的清单）。
  //   nodes  = 成功上报的来路节点（depth ≥ 1）：命中节点本身每轮由引用解析重新决定要不要跑
  //   failed = 这一轮**没起作用**的节点，两种都算（2026-10-26 用户定）：
  //            · 读了材料、交付被拒（任意深度）
  //            · 顶层派题判「用不上」——没读正文，但派题就是这一轮唯一有资格判它有没有用的地方
  // 只要这一轮轮到它、而它没起作用，下一轮就不再继承；没轮到它的才留在集合里。
  const deadNodes = new Set([...refusedNodes, ...unusedHits])
  if (liveUp.size) log(`本轮有效来路 ${liveUp.size} 个：${[...liveUp].join('、')}（下一轮同栈继续时可继承）`)
  if (deadNodes.size) log(`本轮没起作用 ${deadNodes.size} 个：${[...deadNodes].join('、')}（从继承集合里去掉）`)
  emit({ type: 'live', nodes: [...liveUp], failed: [...deadNodes] })

  const kept = reports.filter((r) => !r.refused)
  const cov = checkCoverage(full, kept)
  log(`终稿 ${full.length} 字｜登记 ${reports.length} 份（拒绝 ${refusals.length}）｜疑似丢弃 ${cov.dropped.length}`)
  emit({
    type: 'stats',
    text: `命中 ${points.length} 个｜探索调用 ${spent.calls} 次（材料约 ${Math.round(spent.chars * lim.tokenPerChar)} token）`
      + `｜登记 ${reports.length} 份｜全程 ${((Date.now() - t0) / 1000).toFixed(1)}s`
      + (mismatches.length ? `｜⚠️ 概述与正文不一致 ${mismatches.length} 个` : '')
      + (refusals.length ? `｜🛑 拒绝交付 ${refusals.length} 个` : ''),
  })

  return full
}

// ── 供 LangGraph 图版（lib/l3-tasks-graph.js）复用的内部件；不改既有行为 ──────
export { ROLE_DISPATCH, ROLE_FACT_CHECK, ROLE_MERGE, asSystem, readerAssignment }
