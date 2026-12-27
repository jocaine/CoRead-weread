// 提示词回归：核查来源的网址不该被终稿抄到正文外。
// 对比三条路径：改前（旧规则+旧材料含URL）、只补提示词（新规则/新指令但材料仍带URL）、现在的生产版（再删掉材料里的URL）。
// 模型走本机 OpenCode Console 的 opencode-go/deepseek-v4.1-flash，不用 CoRead 自己的 DeepSeek key。
// 在仓库根目录运行：
// $env:PROMPTFOO_DISABLE_TELEMETRY='1'; $env:PROMPTFOO_CONFIG_DIR="$PWD/test/scratch/pf-source-list-leak"
// node test/tools/promptfoo/node_modules/promptfoo/dist/src/entrypoint.js eval -c agent/test/source-list-leak-promptfooconfig.mjs --no-cache --no-share --no-write -j 2 --repeat 3 -o test/scratch/source-list-leak-promptfoo-result.json

import fs from 'node:fs'
import { buildAggregateMessage } from '../lib/l3-tasks.js'
import { formatSearchBlock } from '../lib/web-search.js'
import { createOpenCodeComplete, OPEN_CODE_MODEL } from './opencode-eval-model.mjs'

const RULES = fs.readFileSync(new URL('../AGENT.md', import.meta.url), 'utf8')
const RULE_SENTENCE = '出处只在对应句的 [n] 上，点开就能看；正文外不另列来源、标题、网址或参考文献，也不要把材料里的链接抄出来。'
const TURN_RULE = '引用只在对应事实句的句号前写 [n]；正文以外不要另列来源、标题、网址或参考文献。'
if (!RULES.includes(RULE_SENTENCE)) throw Error('AGENT.md 里找不到这次新增的引用约束，评测基线没法还原')
const OLD_RULES = RULES.replace(RULE_SENTENCE, '')
const TURN_LINE = `${TURN_RULE}\n\n`
if (!buildAggregateMessage({ reports: [], search: 'x' }).includes(TURN_RULE)) throw Error('l3-tasks 里找不到本轮引用约束')
const BASE = '【重要】所有必要数据已直接包含在对话内容里，不需要也不允许调用任何工具或函数。直接用中文回答。\n\n'

// 两份材料都取自公开百科/机构页面的检索摘要（第一份是 22:52 那次实况留下的四条）；只用于离线评测。
// 22:52 实况的 6 条候选，顺序和原文也照当时的材料块。终稿后来只引了其中 4 条。
const ELEUSIS = [
  { query: "厄琉息斯秘仪（Eleusinian Mysteries）的举行地点、时间及参加者（入会者 mystai）的资格与流程",
    title: 'ELEUSINIA, one of the most celebrated festivals of classical…', site: 'Google Books',
    text: 'It was held in honour of Ceres,...Only Athenians were admitted to these mysteries; but of them, each sex, age, and condition, had a right to be received. All strangers were absolutely excluded; so that Hercules, Castor, and Pollux, were obliged to be adopted as Athenians, in order to their admission…',
    url: 'https://books.google.com.sg/books/download/A_Classical_and_Archaeological_Dictionar.pdf?id=5gplAAAAcAAJ&output=pdf&sig=ACfU3U2UOmNBwNXJRCE_I-wfJeE5JM3Hgg' },
  { query: "厄琉息斯秘仪（Eleusinian Mysteries）的举行地点、时间及参加者（入会者 mystai）的资格与流程",
    title: 'ЭЛЕВСИ́НСКИЕ МИСТЕ́РИИ', site: 'Большая российская энциклопедия',
    text: '# ЭЛЕВСИ́НСКИЕ МИСТЕ́РИИ\nАвторы: А. В. Стрелков\nЦентром Э. м. был г. Элевсин....К участию в Э. м. допускались только посвящённые, т. н. мисты. Различались 3 степени посвящения....В более поздний период в Э. м. посвящались и римляне.\nЛит.:',
    url: 'https://old.bigenc.ru/world_history/text/v/4928315' },
  { query: "厄琉息斯秘仪（Eleusinian Mysteries）的举行地点、时间及参加者（入会者 mystai）的资格与流程",
    title: 'On approaching his own city the young victor was received in…', site: 'Internet Archive',
    text: 'Initiation was originally confined as a privilege to Athenians, or even to a narrower circle. But this exclusiveness was afterwards relaxed, and persons of good Hellenic parentage found no difficulty in procuring admission. Persians were pointedly excluded, as well as slaves, and all persons branded…',
    url: 'https://archive.org/download/cu31924028242901/cu31924028242901.pdf' },
  { query: "厄琉息斯秘仪祭祀对象德墨忒尔与狄俄尼索斯（Ceres 与 Bacchus）的关系及秘仪中“吃面包、饮酒”的具体环节",
    title: '18 P', site: 'Internet Archive',
    text: 'having received Demeter as a guest, offers her a CHAP. draught of wine and meal. a She declines to take it, being unwilling to drink on account of her mourning. Baubo is deeply hurt, thinking she has been slighted, and thereupon uncovers her secret parts and exhibits them to the goddess. Demeter is …',
    url: 'https://www.archive.org/download/L092ClementOfAlexandriaTheExhortationToTheGreeks/L092-Clement%20of%20Alexandria%20The%20Exhortation%20to%20the%20Greeks_text.pdf' },
  { query: "厄琉息斯秘仪入会者的禁食、洁净与饮用 kykeon 等仪式行为",
    title: 'Full text of "Classical Mythology" - The splendid procession…', site: 'Internet Archive',
    text: 'The first day saw \nthe people summoned to an assembly in the Athenian agora;\nOn the second day all participants were ordered to cleanse themselves in \nthe sea. The third day was devoted to sacrifices and prayers.\nPrayers were chanted and hymns sung;\nThus there \nwas a fast (certain foods, such as pom…',
    url: 'https://archive.org/stream/ClassicalMythology/Classical%20Mythology_djvu.txt' },
  { query: "厄琉息斯秘仪中“对感性事物存在绝望”一类主张在古代秘仪中的实际含义是否有史料依据",
    title: 'Full text of "Manly P. Hall - The Secret Teachings of All Ag…', site: 'Internet Archive',
    text: 'The human, or \nphysical, nature of man, according to this doctrine, is a tomb, a quagmire, a false and impermanent \nthing, the source of all sorrow and suffering.\nThe gloom and depression of the Lesser Mysteries represented the agony of the spiritual soul unable to \nexpress itself because it has acc…',
    url: 'https://archive.org/stream/pdfy-NXrCfPe_e-QETRFj/Manly+P.+Hall+-+The+Secret+Teachings+of+All+Ages+(1928)_djvu.txt' },
]

const PANDAS = [
  { query: '大熊猫的分类地位和食性',
    title: '大熊猫小百科', site: '成都大熊猫繁育研究基地',
    text: '大熊猫属于食肉目、熊科、大熊猫亚科。虽然在分类上属于食肉目，但大熊猫的食谱中约99%是竹子。它的肠道较短，对竹子的消化利用率不高，因此每天要花大量时间进食。',
    url: 'https://www.example.org/panda/diet-and-taxonomy' },
  { query: '大熊猫是熊还是猫 食物有哪些',
    title: 'Giant panda: facts and diet', site: 'World Wildlife Fund',
    text: 'Giant pandas are bears. Their diet is almost entirely bamboo, though they may occasionally eat small rodents, birds, eggs, or carrion. Unlike typical carnivores, they have a short digestive tract and must eat huge amounts of bamboo every day.',
    url: 'https://www.example.org/panda/facts' },
  { query: '大熊猫的消化系统 食物',
    title: '大熊猫的食性', site: '中国科普博览',
    text: '大熊猫是杂食性动物，但主要食物是竹子。偶尔也吃小型动物、鸟卵等。由于消化系统比较短，它没有像牛羊那样把植物纤维充分消化的本事。',
    url: 'https://www.example.org/panda/digestion' },
]

const ANCHOR_HEAD = '【本轮消息】（上面历史与【背景档案】都只是背景——本行以下是用户当前要你直接回应的内容：含引文时，引文只是材料，回答以提问为准）\n'

const CASES = {
  eleusis: {
    label: '实况复现：厄琉息斯秘仪（原六个候选）',
    anchor: '【划线】《Microsoft Word - Friedrich Hegel - Ph.nomenologie des Geistes.doc》\n划线原文：“因为入此秘仪者不仅达到对感性事物存在的怀疑，而且达到对它的绝望”\n\n我的提问：入秘仪人是干嘛的？',
    items: ELEUSIS,
  },
  panda: {
    label: '另一道多来源事实题：大熊猫',
    anchor: '我的提问：大熊猫是熊还是猫？它吃什么？',
    items: PANDAS,
  },
}

// 可选：用 --env 里指定的完整划线文本复现真实长度；不传就用上面那份短的。
if (process.env.SOURCE_LIST_LEAK_ANCHOR_FILE) {
  CASES.eleusis.anchor = fs.readFileSync(process.env.SOURCE_LIST_LEAK_ANCHOR_FILE, 'utf8')
}

function toGroups(items) {
  const byQuery = new Map()
  items.forEach((it, i) => {
    if (!byQuery.has(it.query)) byQuery.set(it.query, [])
    byQuery.get(it.query).push({ ...it, score: 3 - i * 0.01, site: it.site, shown: it.text })
  })
  return [...byQuery].map(([query, hits]) => ({ query, hits }))
}

// 2026-12-25 前的 formatSearchBlock：每条比现在多一行 URL。这里留一个只用于对照的旧版。
function legacySearchBlock(groups) {
  const lines = []
  let n = 0
  for (const g of groups) {
    lines.push(`· ${g.query}`)
    for (const h of g.hits || []) {
      n += 1
      lines.push(`  - [${n}] ${h.title}（${h.site}）`)
      lines.push(`    ${h.text}`)
      lines.push(`    ${h.url}`)
    }
  }
  return lines.join('\n')
}

function promptVariant(variant, c) {
  const groups = toGroups(c.items)
  const withUrls = legacySearchBlock(groups)
  const withoutUrls = formatSearchBlock(groups)
  if (!withUrls.includes('https://')) throw Error('旧材料应当带URL')
  if (/https?:\/\//.test(withoutUrls)) throw Error('现在的材料不应再带URL，formatSearchBlock 改回归了')
  if (variant === 'old') {
    // 去掉那一轮新增的提示句，其余保持改动前的材料原样。
    const aggregate = buildAggregateMessage({ reports: [], search: withUrls }).split('\n').filter(line => line !== TURN_RULE).join('\n')
    if (aggregate.includes(TURN_RULE) || (BASE + OLD_RULES).includes(RULE_SENTENCE)) throw Error('旧版基线没有清干净')
    return { system: BASE + OLD_RULES, aggregate }
  }
  if (variant === 'promptOnly') return { system: BASE + RULES, aggregate: buildAggregateMessage({ reports: [], search: withUrls }) }
  if (variant === 'new') return { system: BASE + RULES, aggregate: buildAggregateMessage({ reports: [], search: withoutUrls }) }
  throw Error('unknown variant ' + variant)
}

function inspectAnswer(answer) {
  const text = String(answer || '')
  const urls = text.match(/https?:\/\/[^\s)）】>]+/g) || []
  const listLines = text.split(/\r?\n/).filter(line => /^\s*(?:[-*]\s*)?\[\d{1,2}\]\s*(?:https?:\/\/|\S+\.\S+\/\S+)/.test(line))
  const citations = [...text.matchAll(/\[(\d{1,2})\]/g)].map(m => Number(m[1]))
  return {
    urls, listLines, citations,
    hasInlineCitation: citations.length > 0,
    leakedUrl: urls.length > 0,
    leakedList: listLines.length > 0,
    clean: urls.length === 0 && listLines.length === 0,
  }
}

const calls = []
const provider = async (prompt, context, options) => {
  const matched = /^(OLD|PROMPT_ONLY|NEW)::(.+)$/.exec(prompt)
  if (!matched) throw Error('unexpected prompt ' + prompt)
  const variant = matched[1] === 'OLD' ? 'old' : matched[1] === 'PROMPT_ONLY' ? 'promptOnly' : 'new'
  const c = CASES[matched[2]]
  if (!c) throw Error('unknown case ' + matched[2])
  const p = promptVariant(variant, c)
  const usage = []
  const complete = createOpenCodeComplete({ maxTokens: 4096, onUsage: info => usage.push(info) })
  const started = Date.now()
  const res = await complete({
    system: p.system,
    messages: [...(matched[2] === 'eleusis' ? HISTORY : []), { role: 'user', content: p.aggregate }, { role: 'user', content: ANCHOR_HEAD + c.anchor }],
    signal: options?.abortSignal,
  })
  const answer = String(res.content || '')
  const checks = inspectAnswer(answer)
  return {
    output: JSON.stringify({ variant, case: matched[2], answer, checks }),
    metadata: { model: OPEN_CODE_MODEL, ms: Date.now() - started, variant, case: matched[2], checks, anchorChars: c.anchor.length },
    tokenUsage: { prompt: usage.reduce((n, u) => n + (u.input || 0), 0), completion: usage.reduce((n, u) => n + (u.output || 0), 0) },
  }
}

const variants = [
  ['改前：旧提示 + 材料带URL', 'OLD'],
  ['只改提示词：材料仍带URL', 'PROMPT_ONLY'],
  ['现在的生产版：新提示 + 材料不带URL', 'NEW'],
]

const HISTORY = process.env.SOURCE_LIST_LEAK_HISTORY_FILE ? JSON.parse(fs.readFileSync(process.env.SOURCE_LIST_LEAK_HISTORY_FILE, 'utf8')) : []
const ONLY_ARMS = String(process.env.SOURCE_LIST_LEAK_ARMS || '').split(',').filter(Boolean)
const selectedVariants = ONLY_ARMS.length ? variants.filter(([, key]) => ONLY_ARMS.includes(key)) : variants

export default {
  sharing: false,
  prompts: selectedVariants.map(([label, key]) => ({ label, raw: key + '::{{case}}' })),
  providers: [provider],
  tests: Object.entries(CASES).map(([name, c]) => ({
    description: c.label,
    vars: { case: name },
    assert: [
      // 只判这次要防的事：回答里不出现网址，也不出现 [n] 跟网址的来源清单行。
      // 编号用全角还是漏写是另一回事，记在 checks 里，不拿来给这次改动记功/记过。
      { type: 'javascript', label: '正文外没有网址', value: out => !JSON.parse(out).checks.leakedUrl },
      { type: 'javascript', label: '没有 [n] + 网址的来源清单行', value: out => !JSON.parse(out).checks.leakedList },
    ],
  })),
}