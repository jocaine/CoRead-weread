#!/usr/bin/env node
/**
 * 课题分包（lib/l3-tasks.js）的契约测试
 *
 * 2026-10-25 定稿的语义（用户五次校准后的样子）：
 *   ① 锚点是**当前提问**（用户这一轮问的那句），不是节点里的旧问题；
 *   ② 命中层自己认「课题」= 当前提问要这条旧料在回答里**干什么**（角色 + 用哪块料），
 *      只点料不算，复述提问也不算；更早的讨论由子节点出题时把课题定好，它不再报一遍；
 *   ③ 回答是**一段话**：成果、到哪儿为止、还没定什么、你当时的态度——不分点（分点会切碎语义）；
 *   ④ **没有"覆盖"这种自评**。父节点尽可能交付；相关的东西少，就把篇幅放在"只知道这些/你当时的态度"上；
 *      确实没谈过这件事 → 第一行写「拒绝：…」，这是事实，进统计（point/alias 有问题，用户去修图谱）；
 *   ⑤ 要不要往更早找，由下一步看父节点材料开头来判断，不由节点给自己打分。
 *
 * 跑法：node agent/test/l3-tasks.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildMaterials, buildFactCheckBrief, parseFactCheckPlan, buildDispatchBrief, parseDraft, parseDraftTasks, buildTaskPrompt,
  stripVerify, parseVerifyLines,
  parseReport, buildAggregateMessage, buildMergeMessage,
  coverageRatio, checkCoverage, renumberCitations, runTasksPipeline, TASK_LIMITS,
} from '../lib/l3-tasks.js'
import { createGraph, addNode, addEdge, userParents } from '../lib/knowledge-graph.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = fs.readFileSync(path.join(HERE, '..', 'index.js'), 'utf8')
const LIB_SRC = fs.readFileSync(path.join(HERE, '..', 'lib', 'l3-tasks.js'), 'utf8')
const REPLY_RULES = fs.readFileSync(path.join(HERE, '..', 'AGENT.md'), 'utf8')

const NODE = (id, point) => ({
  id, point,
  discussions: [{ question: `${point}这场讨论追的问题`, excerpts: [{ q: '用户原话一句', a: 'AI 原话一句',
    questionPreview: '用户问题缩影', answerSummary: 'AI回复小结', turnIndexVersion: 1 }] }],
})

// ── 材料 / 草稿 ─────────────────────────────────────────────────────────────
test('buildMaterials：只渲染原话（point/问题/问答），不渲染 aliases', () => {
  const out = buildMaterials(NODE('n1', '方向甲'))
  assert.match(out, /〔知识点〕方向甲/)
  assert.match(out, /用户：用户原话一句/)
  assert.doesNotMatch(out, /aliases/)
})

test('buildMaterials：默认**绝不截取**（6 万字正文原样给模型）', () => {
  const big = { point: 'P', discussions: [{ question: 'Q', excerpts: [{ q: 'a'.repeat(30000), a: 'b'.repeat(30000) }] }] }
  const out = buildMaterials(big)
  assert.ok(out.length > 60000, '整段都要在，' + out.length)
  assert.doesNotMatch(out, /已截断/)
})

test('buildMaterials：超长截断并写明原文长度（截断要可见）', () => {
  const out = buildMaterials({ point: 'p', discussions: [{ question: 'q', excerpts: [{ a: 'x'.repeat(5000) }] }] }, { maxChars: 1000 })
  assert.ok(out.length < 1200)
  assert.match(out, /材料过长已截断：原文 \d+ 字符/)
})

test('事实核查准备只定义待查事实，不预写回答路线', () => {
  const brief = buildFactCheckBrief()
  assert.match(brief, /只列回答本轮问题时，真正需要上网核查的事实/)
  assert.match(brief, /用户可能有误且会影响答案的事实认识/)
  assert.match(brief, /不能靠网搜补经历、查未知后文或确认朋友真实动机/)
  assert.doesNotMatch(brief.split('--- 输出 ---')[1], /总：|第1步：|收：/)
})

test('核查清单接受事实或明确无，拒绝混入旧草稿和空输出', () => {
  assert.deepEqual(parseFactCheckPlan('待查：无'), [])
  assert.deepEqual(parseFactCheckPlan('验：2019年某政策原文\n验：2019年某政策原文'), ['2019年某政策原文'])
  for (const bad of ['', '验：无', '总：先解释\n第1步：说明\n收：总结\n验：某事实', '待查：无\n验：某事实', '先给结论']) {
    assert.throws(() => parseFactCheckPlan(bad), /核查清单只允许/)
  }
})

test('正式流程只将搜索证据交给最终回复，不传核查清单或预写答案', async () => {
  const calls = [], searched = [], events = []
  const it = runTasksPipeline({ question: '2019年的开放时间是什么', anchored: '原问题',
    complete: async o => { calls.push(o.kind); assert.match(o.system, /不规划回答路线/); return '验：2019年开放时间-仅清单标记' },
    search: async points => { searched.push(...points); return { text: '[7] 周一闭馆', items: [{ n: 7, title: '公告', text: '周一闭馆' }] } },
    stream: async function* (o) {
      calls.push('最终回复')
      const input = o.messages.map(m => m.content).join('\n')
      assert.match(input, /周一闭馆/)
      assert.doesNotMatch(input, /仅清单标记|【原始草稿】|总：|第1步：|收：/)
      yield { chunk: '周一闭馆[7]。', accumulated: '周一闭馆[7]。' }
    }, onEvent: e => events.push(e),
  })
  for await (const _ of it) {}
  assert.deepEqual(calls, ['事实核查清单', '最终回复'])
  assert.deepEqual(searched, ['2019年开放时间-仅清单标记'])
  assert.equal(events.some(e => e.type === 'draft'), false)
  assert.equal(events.find(e => e.type === 'verification-plan').verify.length, 1)
})

test('stripVerify / parseVerifyLines：待查块不进派题，单独抽给联网验证', () => {
  const draft = [
    '总：判断甲',
    '第1步：乙',
    '第2步：丙',
    '收：丁',
    '待查：',
    '验：征地补偿按什么口径',
    '验：招拍挂是哪一年',
  ].join('\n')
  const clean = stripVerify(draft)
  assert.match(clean, /判断甲/)
  assert.doesNotMatch(clean, /征地补偿按什么口径/, '验行必须从派题输入里剥掉')
  assert.doesNotMatch(clean, /招拍挂是哪一年/, '验行必须从派题输入里剥掉')
  assert.doesNotMatch(clean, /待查/, '待查表头也剥掉——派题只需要看链条')

  assert.deepEqual(parseVerifyLines(draft), ['征地补偿按什么口径', '招拍挂是哪一年'])
  assert.deepEqual(parseVerifyLines('总：甲\n待查：无'), [], '「待查：无」不算')

  const brief = buildDispatchBrief({ question: '问题', points: [{ kid: 'K-1', point: '点' }], version: draft })
  assert.doesNotMatch(brief, /征地补偿按什么口径/, '派题看不到验行，否则会以为缺口已写明')
  assert.doesNotMatch(brief, /判断甲/, '顶层派题不接收预写答案')
})

test('parseDraft：解析【总/第N步/收】骨架；方向分段保留兼容', () => {
  const d = parseDraft('总：甲\n第1步：乙\n   验：无\n第2步：丙\n   验：无\n收：丁')
  assert.equal(d.thesis, '甲')
  assert.deepEqual(d.steps, ['乙', '丙'])
  assert.equal(d.closing, '丁')
  const alt = parseDraft('总判断：甲\n第1步：乙\n收口：丙')
  assert.equal(alt.thesis, '甲', '模型写成「总判断」也要认')
  assert.equal(alt.closing, '丙', '模型写成「收口」也要认')
  const legacy = parseDraft('【方向：甲】\n- 要点一\n\n【方向：乙】\n- 要点二')
  assert.deepEqual(legacy.directions.map((x) => x.name), ['甲', '乙'])
  assert.equal(parseDraft('没有标记').directions.length, 0)
})

// ── R2 命中层：锚在"当前提问"，课题 = 角色 + 料 ────────────────────────────────
// ── R2：唯一的一种提示词（材料 + 一道题）────────────────────────────────────
test('buildTaskPrompt：材料在前、题在后；只要交付，不评价、不引申', () => {
  const out = buildTaskPrompt({
    askedBy: 'K-1', task: '用「承载三条件」量「组织是不是已经接不住」',
    material: '〔知识点〕材料正文',
  })
  assert.ok(out.indexOf('材料正文') < out.indexOf('【任务】'), '材料必须先出现：前缀一致才有缓存')
  assert.match(out, /你是这条旧讨论的登记员/)
  assert.match(out, /给你的题：『用「承载三条件」量「组织是不是已经接不住」』/)
  assert.match(out, /K-1 给这条旧讨论派了一道题/)
  assert.match(out, /不分点、不列条/)
})

test('buildTaskPrompt：先判拒绝（标准唯一），拒绝了就停笔', () => {
  const out = buildTaskPrompt({ task: 'q', material: 'm' })
  assert.match(out, /有没有一句直接谈这道题的/)
  assert.match(out, /「拒绝：这段当时谈的是<…>」/)
  assert.match(out, /不要勉强交付/)
  assert.doesNotMatch(out, /覆盖/, '不许再让模型给自己打分')
})

test('buildTaskPrompt：同一份材料、不同的题，前缀完全一致（缓存靠这个）', () => {
  const a = buildTaskPrompt({ task: '题甲', material: 'M-固定' })
  const b = buildTaskPrompt({ task: '题乙', material: 'M-固定' })
  const head = (x) => x.split('【任务】')[0]
  assert.equal(head(a), head(b))
})

test('buildDispatchBrief：派题要把节点的别名全给出来（别名就是“这块料是什么、能用它回答什么”）', () => {
  const out = buildDispatchBrief({
    points: [{ kid: 'K-1', point: '方向甲', aliases: ['哈夫纳《一个德国人的故事》：1933年前后的亲历记录', '克伦佩勒《第三帝国的语言》：逐条记录纳粹改造德语'] }],
    draft: '草稿',
  })
  assert.match(out, /哈夫纳《一个德国人的故事》/)
  assert.match(out, /克伦佩勒《第三帝国的语言》/)
  assert.match(out, /【候选目录】/)
})

test('buildDispatchBrief：派题要同时看到提问与草稿，按「补不足 / 用旧料」两条判据派', () => {
  const out = buildDispatchBrief({ question: '我应该去看什么', points: [{ kid: 'K-1', point: '方向甲' }], version: '草稿正文：我觉得该往接住那块走' })
  assert.match(out, /【原始提问】是所有派生问题最终要辅助回答的那句话/)
  assert.match(out, /『我应该去看什么』/)
  assert.doesNotMatch(out, /草稿正文：我觉得该往接住那块走/)
  assert.match(out, /用户理解【原始提问】时卡在哪里/)
  assert.doesNotMatch(out, /已答够时所有候选都写“无”/)
  assert.doesNotMatch(out, /必然不完整/)
 
  assert.match(out, /写「K-x：无｜一句简短理由」/)
  assert.match(out, /【取材任务】此时没有预写答案/)
  assert.match(out, /· K-1「方向甲」/)
  assert.match(out, /读取任务索取旧讨论真实存在的例子、推理过程与条件/)
  assert.match(out, /这些新连接由主回答完成/)
  assert.match(out, /用途：帮助理解<当前哪一点>/)
  assert.doesNotMatch(out, /第几条/, '派题不再按编号点候选：题面里引「第几条」对旧讨论是空指针')
  assert.match(out, /题里不要出现条目编号/, '题面本身也不许出现第几条：被问的那条讨论看不到目录')
  assert.match(out, /每条候选占一行，顺序照上面/)
})

test('候选用于熟悉的理解路径：草稿有观点仍可借例子，不扩大原问或把旧观点当事实', () => {
  const prompt = buildDispatchBrief({ question: '为什么有资产却没钱还债', version: '已解释流动性', points: [
    { kid: 'K-1', point: '过去谈过房子卖不掉但要还款', aliases: ['房子的账面价值与按期偿付的区别'], relevanceConfirmed: true },
  ] })
  assert.match(prompt, /不要求旧材料必须带来新事实/)
  assert.match(prompt, /不要求先有一份回答才能选择旧材料/)
  assert.match(prompt, /有资产与能还款的区别/)
  assert.match(prompt, /不能把原问改成旧议题/)
  assert.match(prompt, /不能为迎合过去的观点改变本次判断/)
  assert.match(prompt, /不能拿旧例子证明当前个案/)
  const report = buildTaskPrompt({ task: '交出房子的例子与当时疑问', material: '旧讨论只有疑问，未记录接受' })
  assert.match(report, /没有明确接受记录时写未记录/)
  assert.match(report, /用户原先怎样理解、具体疑问是什么/)
  assert.match(report, /若正文到助手回复就结束/)
  assert.match(report, /用户后续回应未记录/)
  const final = buildAggregateMessage({ draft: { raw: '流动性解释' }, reports: [{ kid: 'K-1', body: '房子卖不掉的例子' }] })
  assert.match(final, /房子卖不掉的例子/)
  assert.match(final, /不是逐字原话；区分谁问、谁答、用户是否接受/)
  assert.match(REPLY_RULES, /旧助手的说法不冒充用户认可或核查事实/)
  assert.match(REPLY_RULES, /哪些差别会改变判断/)
  assert.match(REPLY_RULES, /若真没有能承担解释的旧材料，直接解释当前问题/)
})

test('buildDispatchBrief：已确认相关的候选只判当前需要，用不上不改判不相关', () => {
  const prompt = buildDispatchBrief({ question: '问题', version: '当前草稿', points: [
    { kid: 'K-1', point: '本轮已判相关', relevanceConfirmed: true },
    { kid: 'K-2', point: '继承的材料' },
  ] })
  assert.match(prompt, /· K-1「本轮已判相关」（已确认直接相关）/)
  assert.match(prompt, /· K-2「继承的材料」\n/)
  assert.match(prompt, /本步骤不再复判它是否直接相关/)
  assert.match(prompt, /写无仅表示这轮不需要它/)
  assert.match(prompt, /需要的在同一次判断中写出具体任务/)
  assert.match(prompt, /找不到具体理解作用时仍写无/)
})

test('中转摘要保留理解路径和双方说法，不把未记录改成用户接受', () => {
  const prompt = buildMergeMessage({ own: '用户认为为了平衡；助手提出财政账本区分。用户后续回应未记录。', kids: [] })
  assert.match(prompt, /用户原先想法、具体疑问、旧例子的关键对应关系/)
  assert.match(prompt, /不能压成只有结论/)
  assert.match(prompt, /未记录不能补成接受/)
})

test('流水线：派题写无并留短理由，仍不调 R2、不增加判断调用，R4 照跑', async () => {
  const model = fakeModel({ draft: '【方向：甲】\n- 要点', reports: {} })
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: async (o) => {
      model.calls.push({ kind: o.kind })
      if (o.kind === '事实核查清单') return completeDraftFixture('【方向：甲】\n- 要点')
      if (o.kind === '课题派题') return 'K-1：无｜已覆盖，无需派题'
      throw new Error('不该有 ' + o.kind)
    },
    stream: model.stream, log: () => {}, onEvent: (e) => events.push(e),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(model.calls.filter((c) => c.kind === '课题报告').length, 0, '派题说无就不该调 R2')
  assert.equal(model.calls.filter(c => c.kind === '课题派题').length, 1)
  assert.equal(events.find(e => e.type === 'dispatch').tasks[0].reason, '已覆盖，无需派题')
  assert.ok(events.some((e) => e.type === 'ask' && e.skipped === '用不上'))
  assert.equal(r.value, '终稿正文')
})

test('parseDraftTasks：从派题输出里取「K-1：题」；认不出就交空 Map（流水线不派）', () => {
  const d = 'K-1：用承载三条件量「是不是已经接不住」\nK-2：拿资格线当反例\n'
  const m = parseDraftTasks(d, ['K-1', 'K-2'])
  assert.match(m.get('K-1'), /量「是不是已经接不住」/)
  assert.equal(m.size, 2)
  assert.equal(parseDraftTasks('什么也没写', ['K-1']).size, 0)
  assert.equal(parseDraftTasks(d, ['K-9']).size, 0, '只认索引里出现过的编号')
  assert.equal(parseDraftTasks('K-1：无', ['K-1']).get('K-1'), '', '「无」是空串：明确不派')
})

test('parseDraftTasks：不使用理由独立保存，不能误作任务，兼容旧无与嵌套编号', () => {
  const reasons = new Map()
  const tasks = parseDraftTasks('K-1：无｜已覆盖该机制\nK-2：无：缺少所需实例\nK-3.1：无（无法补充数字）\nK-4：无\nK-5：无论政策如何，要它交出实例', ['K-1', 'K-2', 'K-3.1', 'K-4', 'K-5'], reasons)
  for (const kid of ['K-1', 'K-2', 'K-3.1', 'K-4']) assert.equal(tasks.get(kid), '')
  assert.deepEqual([...reasons], [['K-1', '已覆盖该机制'], ['K-2', '缺少所需实例'], ['K-3.1', '无法补充数字']])
  assert.match(tasks.get('K-5'), /^无论政策如何/)
})

test('派题的理解用途与交付任务分开，旧节点不必回答新个案，汇总保留用途', () => {
  const purposes = new Map()
  const tasks = parseDraftTasks('K-1：请交出房子卖不掉却要还款的例子｜用途：帮助理解企业有资产却还不了钱\nK-2：无｜只有重复观点', ['K-1', 'K-2'], new Map(), purposes)
  assert.equal(tasks.get('K-1'), '请交出房子卖不掉却要还款的例子')
  assert.equal(tasks.get('K-2'), '')
  assert.equal(purposes.get('K-1'), '帮助理解企业有资产却还不了钱')
  const report = buildTaskPrompt({ task: tasks.get('K-1'), material: '旧房子例子' })
  assert.doesNotMatch(report, /帮助理解企业有资产却还不了钱/)
  assert.match(report, /不要求正文讨论过那个新问题/)
  const summary = buildAggregateMessage({ draft: { raw: '草稿' }, reports: [{ kid: 'K-1', body: '旧房子例子', purpose: purposes.get('K-1') }] })
  assert.match(summary, /理解用途：帮助理解企业有资产却还不了钱/)
})

// ── 解析 ────────────────────────────────────────────────────────────────────
test('parseReport：一段正文（题由上层给，模型写"课题："会被当噪声丢掉）', () => {
  const r = parseReport('课题：用承载三条件当尺子，判是不是已经接不住\n那次讨论把承载拆成三条，并指出缺一让另外两个退化；这个结论只到判断当下承载为止；还没定的是发证权算内部还是对外；当时的态度是接受并反复追问。', 'K-9')
  assert.equal(r.aspect, undefined, '题不再由 R2 认')
  assert.match(r.body, /缺一让另外两个退化/)
  assert.equal(r.refused, false)
})

test('parseReport：正文折行要接上；"边界：…"这类提示词规矩不许混进正文', () => {
  const r = parseReport('那次讨论先说了 A 这一段，\n接着说了 B 这一段，两段之间有因果。\n边界：只登记材料里有的。', 'K-1')
  assert.match(r.body, /A 这一段， 接着说了 B 这一段/)
  assert.doesNotMatch(r.body, /边界/)
})

test('parseReport：拒绝是事实（进统计），不是自评', () => {
  const r = parseReport('拒绝：这段当时谈的是战壕经历与修辞的关系\n那段材料里没有问到的事。', 'K-1')
  assert.equal(r.refused, true)
  assert.match(r.refuseWhy, /战壕经历/)
})

test('parseReport：既没正文也没拒绝 → null（模型跑偏了，重试）', () => {
  assert.equal(parseReport('我不太确定该说什么', 'K-1'), null)
  assert.equal(parseReport('', 'K-1'), null)
})

test('parseReport：老 JSON 输出仍然能读（课题/正文/拒绝）', () => {
  const r = parseReport(JSON.stringify({ 课题: '甲', 正文: '某说' }), 'K-1')
  assert.equal(r.body, '某说', 'JSON 里的课题也当噪声')
  assert.equal(r.body, '某说')
  assert.equal(parseReport(JSON.stringify({ 拒绝: '没谈过' }), 'K-1').refused, true)
})

// ── R4 ─────────────────────────────────────────────────────────────────────
test('buildAggregateMessage：只装配材料，口吻与示例统一来自系统规则', () => {
  const draft = '用户是在质疑前文假设，仍需核实'
  const reports = [{ kid: 'K-1', task: '交出旧例', purpose: '帮助理解当下现金缺口', body: '用户问过房租，助手提出一种解释，用户未确认接受' }]
  const out = buildAggregateMessage({ draft: { raw: draft }, reports })
  assert.doesNotMatch(out, /【原始草稿】/)
  assert.ok(!out.includes(draft), '即使旧调用方传入draft也不能带进最终回复')
  assert.ok(out.includes('· K-1｜题：交出旧例'))
  assert.ok(out.includes('理解用途：帮助理解当下现金缺口'))
  assert.ok(out.includes(reports[0].body), '归纳中的说话人与接受状态原样保留')
  assert.doesNotMatch(out, /搜索结果|核查过的事实也像聊天一样说/, '没有联网材料就不引用不存在的块')
  assert.match(out, /按系统提示词中的口吻、问答示范和验收要求/)
  assert.doesNotMatch(out, /<example|<assistant>|交付前最后确认/, '材料后不能再塞一套旧示例或风格指令')
  const search = '[7] 原始事实，带条件和省略...\nhttps://example.test/source'
  const withSearch = buildAggregateMessage({ draft: { raw: draft }, reports, search })
  assert.ok(withSearch.includes(search), '核查材料不在装配时改写或补省略')
  assert.equal((withSearch.match(/【搜索结果】/g) || []).length, 1)
  assert.match(withSearch, /正文以外不要另列来源、标题、网址或参考文献/, '只有 [n] 留在正文；末尾不许再列来源清单')
  assert.match(REPLY_RULES, /不造编号、占位来源或借用示例\/旧记录里的编号/)
  assert.match(REPLY_RULES, /来源只支持哪句就只标哪句/)
  assert.match(REPLY_RULES, /自己的解释、类比和推断另句说/)
  const noTask = buildAggregateMessage({ draft: { raw: 'x' }, reports: [{ kid: 'K-2', body: '那段话' }] })
  assert.ok(noTask.includes('· K-2\n'))
  assert.doesNotMatch(noTask, /没给题/)
})

test('coverageRatio / checkCoverage：照抄 → 1；拒绝的不算丢弃', () => {
  const body = '货币有效性与当前政权信用是一件事，流通券崩盘只是表象'
  assert.equal(coverageRatio(body, body), 1)
  assert.ok(coverageRatio('今天天气不错', body) < 0.2)
  const cov = checkCoverage(body, [{ kid: 'K-1', body }])
  assert.equal(cov.ratios.length, 1)
  assert.deepEqual(cov.dropped, [])
  const refused = checkCoverage(body, [{ kid: 'K-2', refused: true, body: '完全无关的一段' }])
  assert.equal(refused.ratios.length, 0)
})

test('renumberCitations：编号按正文出现先后重排，没引用的材料不进清单', () => {
  const items = [{ n: 1, title: 'A' }, { n: 2, title: 'B' }, { n: 5, title: 'C' }, { n: 7, title: 'D' }]
  // 模型先写 [2] 再写 [1]（实跑 2026-10-27 19:15 那轮就是这样）
  const r = renumberCitations('先[2]，再[1]，又[2]，最后[5][7]，编的[9]。', items)
  assert.equal(r.text, '先[1]，再[2]，又[1]，最后[3][4]，编的[9]。')
  assert.deepEqual(r.items.map((i) => [i.n, i.title]), [[1, 'B'], [2, 'A'], [3, 'C'], [4, 'D']])
  // 一条都没引用：清单为空（不该把整块材料塞进消息 payload）
  assert.deepEqual(renumberCitations('没有引用任何材料', items).items, [])
  // 认不出的编号不动，原来的数字也不动（没有材料可换号）
  assert.equal(renumberCitations('甲[9]乙', items).text, '甲[9]乙')
})

// ── 图 ─────────────────────────────────────────────────────────────────────
test('userParents：只取 user 入边、去重、悬空边忽略、只给上一层', () => {
  const g = createGraph()
  addNode(g, { id: 'a', point: 'A' })
  addNode(g, { id: 'b', point: 'B' })
  addNode(g, { id: 'c', point: 'C' })
  addEdge(g, { from: 'a', to: 'c', kind: 'user' })
  addEdge(g, { from: 'b', to: 'c', kind: 'user' })
  addEdge(g, { from: 'b', to: 'a', kind: 'derived' })
  g.edges.push({ from: 'ghost', to: 'c', kind: 'user' })
  assert.deepEqual(userParents(g, 'c'), ['a', 'b'])
  assert.deepEqual(userParents(g, 'a'), [])
})

// ── 流水线（假模型）────────────────────────────────────────────────────────
// dispatchSkip：顶层派题时对这几条写「无」（= 这一轮判它「用不上」），用来验图命中清单的过滤。
// 其他流水线测试使用完整草稿；格式失败由专门测试传原始输出。
function completeDraftFixture(raw) {
  const verify = [...String(raw || '').matchAll(/验[：:]\s*([^\n]+)/g)].map(m => m[1].trim()).filter(v => v !== '无')
  return verify.length ? verify.map(v => '验：' + v).join('\n') : '待查：无'
}

function fakeModel({ draft, reports = {}, ask = '请说清关于这一面当时讲过什么', answer = '终稿正文', hooks = {}, dispatchSkip = [] } = {}) {
  const calls = []
  const skip = new Set(dispatchSkip)
  const complete = async (o) => {
    if (o.kind === '课题报告' && !o.messages.some(m => m.role === 'tool')) return {
      role: 'assistant', content: null, tool_calls: [{ id: 'read-1', type: 'function',
        function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } }],
    }
    const text = o.messages.map((m) => m.content).join('\n')
    calls.push({ kind: o.kind, text, system: o.system, maxTokens: o.maxTokens, thinking: o.thinking, contentOnly: o.contentOnly })
    if (o.kind === '事实核查清单') return completeDraftFixture(draft)
    if (o.kind === '课题报告') {
      // 新提示词里不再出现节点编号（那是内部信息），按材料内容认这一枝是谁
      const kid = text.includes('再早的方向G') ? 'K-1.1.1'
        : text.includes('更早的方向P') ? 'K-1.1'
          : (text.includes('方向B') ? 'K-2' : 'K-1')
      const r = reports[kid]
      if (r === undefined) throw new Error(`假模型没有 ${kid} 的登记`)
      return r
    }
    if (o.kind === '课题汇总') return '（第 N 版回答：' + text.length + ' 字输入）'
    if (o.kind === '课题派题') {
      // 用来验"搜索与派题并行"：派题跑的时候搜索应该还挂着没回来（见下面的并发测试）
      if (typeof hooks.onDispatch === 'function') hooks.onDispatch(text)
      // 第一层派题：说明里有"刚写完"（草稿）；R3 派题：说明里有"【候选】"
      if (text.includes('【原始提问】')) {
        const kids = [...text.matchAll(/^[·-] ?(K-[\d.]+)「/gm)].map((m) => m[1])
        return kids.map((k) => skip.has(k) ? `${k}：无` : `${k}：草稿里「该往哪走」说得空 —— 交出这块料里关于「接住」的具体判据`).join('\n')
      }
      const kids = [...text.matchAll(/^(K-[\d.]+) 「/gm)].map((m) => m[1])
      return kids.map((k) => `${k}：${ask}`).join('\n')
    }
    throw new Error(o.kind)
  }
  const stream = async function* (o) {
    calls.push({ kind: 'R4', text: o.messages.map((m) => m.content).join('\n'), messages: o.messages })
    yield { chunk: '终稿', accumulated: answer }
  }
  return { calls, complete, stream }
}

const REP = (body = '那次讨论把承载拆成三条，并指出缺一会让另外两个退化，所以断在账本这一环最常见。') => body

test('普通回答按目录选读：携带命中说法和派题，未选轮次不进入模型或终稿', async () => {
  const node = { id: 'A', point: '旧讨论', descriptions: ['相关说法'], discussions: [{ excerpts: [
    { q: '选中的问题全文', a: '选中的回复全文', questionPreview: '第一轮缩影', answerSummary: '第一轮小结', turnIndexVersion: 1 },
    { q: '未选的问题全文', a: '未选的回复全文', questionPreview: '第二轮缩影', answerSummary: '第二轮小结', turnIndexVersion: 1 },
  ] }] }
  let reads = 0
  let finalText = ''
  for await (const event of runTasksPipeline({ question: '本轮问题', anchored: '本轮问题', hits: ['A'],
    retrievalMatches: [{ id: 'A', matchedText: '命中的完整说法' }], nodeOf: () => node,
    complete: async o => {
      if (o.kind === '事实核查清单') return completeDraftFixture('回应当前问题')
      if (o.kind === '课题派题') return 'K-1：交出当时的例子'
      assert.equal(o.kind, '课题报告')
      assert.match(o.messages[0].content, /命中的完整说法/)
      assert.match(o.messages[0].content, /交出当时的例子/)
      assert.match(o.messages[0].content, /第二轮缩影/)
      assert.doesNotMatch(JSON.stringify(o.messages), /未选的问题全文|未选的回复全文/)
      if (!o.messages.some(m => m.role === 'tool')) {
        assert.doesNotMatch(o.messages[0].content, /选中的问题全文/)
        reads++
        return { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function',
          function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } }] }
      }
      assert.match(o.messages.at(-1).content, /选中的回复全文/)
      return '当时用户提问，助手给出了一个例子，尚未记录用户确认。'
    },
    stream: async function* (o) { finalText = JSON.stringify(o.messages); yield { accumulated: '回答' } },
  })) {}
  assert.equal(reads, 1)
  assert.match(finalText, /助手给出了一个例子/)
  assert.doesNotMatch(finalText, /未选的回复全文|选中的回复全文/)
})

function graphDeps({ parents = { A: ['P'] } } = {}) {
  const table = {}
  for (const id of ['A', 'B']) table[id] = NODE(id, `方向${id}`)
  table.P = NODE('P', '更早的方向P')
  return { nodeOf: (id) => table[id] || null, parentsOf: (id) => parents[id] || [] }
}

test('流水线：传递本轮相关确认，一次派题同时决定需要和任务，不增加复判调用', async () => {
  const model = fakeModel({ draft: '总：示例\n第1步：解释原问\n收：到此为止',
    reports: { 'K-1': REP() }, dispatchSkip: ['K-2'] })
  const pipeline = runTasksPipeline({ question: '当前问题', anchored: '当前问题', hits: ['A', 'B'],
    relevanceConfirmedIds: ['A'], ...graphDeps({ parents: {} }),
    complete: model.complete, stream: model.stream })
  for await (const _ of pipeline) {}
  assert.deepEqual(model.calls.map(c => c.kind), ['事实核查清单', '课题派题', '课题报告', 'R4'])
  const dispatch = model.calls.find(c => c.kind === '课题派题')
  assert.match(dispatch.system, /只负责判断候选材料当前是否用得上/)
  assert.match(dispatch.text, /· K-1「方向A」（已确认直接相关）/)
  assert.match(dispatch.text, /· K-2「方向B」\n/)
})

test('流水线：旧内容交付与新问题用途分开，沿用一次批量派题', async () => {
  const model = fakeModel({ draft: '解释当前问题', reports: { 'K-1': REP('过去讨论过房子卖不掉却要还款，未讨论当前企业。') } })
  const complete = async (o) => {
    if (o.kind !== '课题派题') return model.complete(o)
    model.calls.push({ kind: o.kind, text: o.messages.map(m => m.content).join('\n') })
    return 'K-1：请交出房子卖不掉却要还款的旧例子｜用途：帮助理解当前企业账面有资产却没现金'
  }
  const events = []
  for await (const event of runTasksPipeline({ question: '当前企业为什么还不了钱', anchored: '当前企业为什么还不了钱',
    hits: ['A'], ...graphDeps({ parents: {} }), complete, stream: model.stream, onEvent: e => events.push(e) })) {}
  assert.deepEqual(model.calls.map(c => c.kind), ['事实核查清单', '课题派题', '课题报告', 'R4'])
  const report = model.calls.find(c => c.kind === '课题报告')
  assert.match(report.text, /请交出房子卖不掉却要还款的旧例子/)
  assert.doesNotMatch(report.text, /帮助理解当前企业账面有资产却没现金/)
  assert.match(model.calls.find(c => c.kind === 'R4').text, /理解用途：帮助理解当前企业账面有资产却没现金/)
  assert.equal(events.find(e => e.type === 'dispatch').tasks[0].purpose, '帮助理解当前企业账面有资产却没现金')
})

test('流水线：登记 → 派题 → 更早的讨论交付 → R4', async () => {
  const model = fakeModel({
    draft: '【方向：甲】\n- 要点一\n没底：旧讨论怎么说\n【课题】\n- K-1：用方向甲这块料量「要不要换路」',
    reports: { 'K-1': REP('那次讨论把承载拆成三条，缺一会让另外两个退化，所以断在账本最常见。'), 'K-1.1': REP('更早那条说得更具体：第二次凑人凑不齐，名单也留不下来，事后什么都没剩下。') },
    answer: '终稿正文',
  })
  const events = []
  const it = runTasksPipeline({
    hist: [{ role: 'user', content: '上一轮提问' }],
    persona: '【背景档案】',
    anchored: '【本轮消息】\n怎么判断组织接不住话？',
    question: '怎么判断组织接不住话？',
    hits: ['A'],
    ...graphDeps(),
    complete: model.complete,
    stream: model.stream,
    judgeSystem: '判定系统',
    log: () => {},
    onEvent: (e) => events.push(e),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(r.value, '终稿正文')
  assert.deepEqual(model.calls.map((c) => c.kind), ['事实核查清单', '课题派题', '课题报告', '课题派题', '课题报告', '课题汇总', 'R4'])

  const r2 = model.calls[2]
  assert.match(r2.text, /给你的题：『草稿里「该往哪走」说得空 —— 交出这块料里关于「接住」的具体判据』/)
  assert.equal(r2.thinking, false, 'R2 是机械调用：不思考')
  assert.equal(r2.contentOnly, true)
  assert.equal(model.calls[0].thinking, true, '草稿启用深度思考')
  assert.equal(model.calls[0].contentOnly, true)
  // 终稿拿到的骨架得标明"这不是回答"，否则它按汇总写
  const r4 = model.calls[6]
  assert.doesNotMatch(r4.text, /【原始草稿】/)
  assert.match(r4.text, /【本轮回答材料】/)
  assert.match(r2.system, /判定系统/, '判定纪律还在')
  assert.match(r2.system, /你是旧讨论的登记员/, '身份写在 system 里（权威比 user 高，材料里夹的指令句盖不掉）')
  assert.match(r2.system, /严格区分双方说法/)
  assert.match(r2.system, /不推断接受或理解/)

  // 派题那次也一样：身份在 system，数据/判据在 user
  assert.match(model.calls[1].system, /取料员/)

  // 第 4 次调用 = K-1.1（更早那一层的交付）
  const r2b = model.calls[4].text
  assert.match(r2b, /【任务】/)
  assert.match(r2b, /给你的题：『/)

  // 第 6 次调用 = K-1 的回归合并（中转记录，不是回答）：本节点交付 + 父节点回来的那段
  const merge = model.calls[5].text
  assert.match(merge, /【本节点交出的那段话】/)
  assert.match(merge, /【更早的讨论回来这几段】/)
  assert.match(merge, /· K-1\.1/)
  assert.match(merge, /更早那条说得更具体/)
  assert.match(merge, /中转记录/)
  // 汇总走判定档：只喂要并的段落，不带人格 / 历史 / 本轮提问（2026-10-26 用户定，方案 B）
  assert.match(model.calls[5].system, /判定系统/)
  assert.match(model.calls[5].system, /你负责把几段交上来的内容并成一段中转记录/)
  assert.doesNotMatch(merge, /【背景档案】|上一轮提问|【本轮消息】/)
  assert.doesNotMatch(merge, /相处规则/)
  assert.match(merge, /不称呼读者，不做总结式收尾/)

  // 预算：每次非流式调用都得自己报（汇总曾落到兜底 1024，思考把正文挤没了）
  for (const c of model.calls.filter((x) => x.kind !== 'R4')) {
    assert.ok(Number.isFinite(c.maxTokens) && c.maxTokens > 0, `${c.kind} 没给 maxTokens`)
  }
  assert.equal(model.calls[5].maxTokens, TASK_LIMITS.reportTokens)
  assert.equal(model.calls[5].contentOnly, true, '正文空时不许把思考链当中转记录')

  // 这一轮「成功上报的来路节点」要交出去（下一轮同栈继续时继承它们重跑）。
  // 只记 depth ≥ 1 的：命中节点本身每轮由引用解析重新决定要不要跑。
  const live = events.find((e) => e.type === 'live')
  assert.ok(live, '要有 live 事件')
  assert.deepEqual(live.nodes, ['P'], 'K-1.1（depth 1、交付成功）才进 live')

  // 图命中清单（2026-10-27 用户定）：图上只亮这一轮读过、交了料的节点。
  // 这里 A（命中）与 P（往下追读到的父节点）都交付了 → 两个都亮；hits 只含命中那条。
  const used = events.find((e) => e.type === 'used')
  assert.ok(used, '要有 used 事件（图命中按它点亮）')
  assert.deepEqual(used.nodes, ['A', 'P'], '本轮命中在前，往下追读到的父节点跟上')
  assert.deepEqual(used.hits, ['A'], 'hits 只含本轮命中（自由模式引用窗体按它自动并入）')
  assert.ok(events.findIndex((e) => e.type === 'used') < events.findIndex((e) => e.type === 'final'),
    'used 要在终稿之前发出：用户开始读答案时图已经亮着')
})

test('流水线：图上只亮「读过且交上了料」的节点——判「用不上」的、交付被拒的都不亮', async () => {
  // 两个命中：A 交付成功、B 被顶层派题判「用不上」（连材料都没读）。
  const model = fakeModel({
    draft: '1. 判断甲\n   验：无',
    reports: { 'K-1': REP() },
    dispatchSkip: ['K-2'],
    answer: '终稿正文',
  })
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A', 'B'],
    ...graphDeps({ parents: {} }),   // 不往下追：只看命中层
    complete: model.complete, stream: model.stream, log: () => {},
    onEvent: (e) => events.push(e),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  const used = events.find((e) => e.type === 'used')
  assert.deepEqual(used.nodes, ['A'], 'B 判了「用不上」→ 不上图')
  assert.deepEqual(used.hits, ['A'])

  // 交付被拒也算"这一轮没起作用"：读了材料，但交出来的不是能用的东西。
  const model2 = fakeModel({
    draft: '1. 判断甲\n   验：无',
    reports: { 'K-1': '拒绝：这段当时谈的是别的事' },
    dispatchSkip: ['K-2'],
    answer: '终稿正文',
  })
  const events2 = []
  const it2 = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A', 'B'],
    ...graphDeps({ parents: {} }),
    complete: model2.complete, stream: model2.stream, log: () => {},
    onEvent: (e) => events2.push(e),
  })
  let r2 = await it2.next()
  while (!r2.done) r2 = await it2.next()
  const used2 = events2.find((e) => e.type === 'used')
  assert.deepEqual(used2.nodes, [], 'A 交付被拒、B 用不上 → 图上什么都不亮')
  assert.deepEqual(used2.hits, [])
})

// ── 联网搜索（2026-10-27 接上：与派题并列的第二条路）───────────────────────────
test('草稿只查回答所需且材料未提供的事实', () => {
  const b = buildFactCheckBrief()
  assert.match(b, /不写总判断、第几步、收口/); assert.doesNotMatch(b, /第1步：|收：/)
  assert.match(b, /无关背景、理论旁支和凑资料的条目不列/)
  assert.match(b, /涉及当时的事带上年代和对象/)
  assert.match(b, /没有外部事实需核查就写无/)
  assert.match(b, /已有可核对出处或前文已查实的不重复搜索/)
})

test('流水线：联网搜索与派题**并行**，结果并进终稿', async () => {
  // 闸门：search 一直挂着不返回，只有派题开跑之后才放开。
  // 如果流水线写成"先等搜索再派题"，这里会直接卡住（测试超时）——这条就是并发性的证明。
  let release
  const gate = new Promise((res) => { release = res })
  let started = false
  let dispatchSawPending = false
  let seenPoints = null

  const model = fakeModel({
    draft: '1. 判断甲\n   验：2019年土地管理法第48条怎么算补偿\n2. 判断乙\n   验：无',
    reports: { 'K-1': REP() },
    answer: '按区片综合地价算[1]。',
    hooks: {
      onDispatch: () => {
        dispatchSawPending = started   // 派题开跑那一刻，搜索还挂着没回来
        release()                      // 现在才放它回去
      },
    },
  })
  const events = []
  const logs = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: (m) => logs.push(m),
    onEvent: (e) => events.push(e),
    search: async (points) => {
      started = true
      seenPoints = points
      await gate
      return {
        text: '· 2019年土地管理法第48条怎么算补偿\n  - [1] 按区片综合地价算（自然资源部）\n    按区片综合地价算',
        items: [{ n: 1, query: '2019年土地管理法第48条怎么算补偿', title: '按区片综合地价算', site: '自然资源部', text: '按区片综合地价算', url: 'https://www.mnr.gov.cn/x.html' }],
        stats: { queries: 1, requests: 1, results: 5, kept: 1, chars: 120, ms: 420, error: '' },
      }
    },
  })
  let r = await it.next()
  while (!r.done) r = await it.next()

  assert.equal(dispatchSawPending, true, '派题开跑时搜索必须还没回来——这才叫并行')
  assert.deepEqual(seenPoints, ['2019年土地管理法第48条怎么算补偿'], '「验：无」不该拿去搜')
  const r4 = model.calls.at(-1).text
  assert.match(r4, /【搜索结果】（/)
  assert.match(r4, /按区片综合地价算/, '查到的结果要进终稿')
  assert.doesNotMatch(r4, /https?:\/\/|www\.mnr\.gov\.cn/, '网址不给终稿，只留编号；原链接随 items 给侧栏')
  assert.match(r4, /原话中间的「\.\.\.」是省略，不要补上/, 'snippet 是原样摘的，只需提醒它别补全省略号')
  assert.match(r4, /2019年土地管理法第48条/, '查询的年份和适用事实不能在材料装配时丢掉')
  assert.match(REPLY_RULES, /只确认材料和可靠前文支持的事/, '事实约束统一由系统规则提供')
  const ev = events.find((e) => e.type === 'search')
  assert.ok(ev, '要记一笔联网事件（事后能答"这轮到底查没查"）')
  assert.equal(ev.kept, 1)
  assert.equal(ev.text, undefined, '事件里不带全文，只带计数')
  // 条目单独交出去：侧栏点开正文里的 [1] 要看的就是这一份（2026-10-27）。
  // 不交出去，正文里的编号就只能是纯文字，读者点不出原话。
  const src = events.find((e) => e.type === 'sources')
  assert.ok(src, '材料条目要单独发一个事件')
  assert.equal(r.value, '按区片综合地价算[1]。', '正文原样交出去（这一轮编号本来就是顺序的）')
  assert.deepEqual(src.items.map((i) => i.n), [1])
  assert.equal(src.items[0].url, 'https://www.mnr.gov.cn/x.html')
  // 顺序：final 先、sources 后——条目要等正文出来才知道引了哪几条、该编成几号
  assert.ok(events.findIndex((e) => e.type === 'final') < events.findIndex((e) => e.type === 'sources'), '条目必须排在终稿之后')
  // 编号对不上只记日志、不改正文（模型编了一个不存在的号 = 该亮的信号）
  assert.ok(logs.some((m) => /终稿引到 1 条材料/.test(m)), '终稿引了几条材料要记一笔')
})

test('流水线：搜索失败不影响这一轮——整块不出现，退回原来的优先链', async () => {
  const model = fakeModel({ draft: '1. 判断甲\n   验：某件要去网上查的事', reports: { 'K-1': REP() }, answer: '终稿正文' })
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: () => {},
    onEvent: (e) => events.push(e),
    search: async () => { throw new Error('搜索接口 HTTP 402: Insufficient Balance') },
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(r.value, '终稿正文', '搜索挂了也必须照常交答案')
  assert.doesNotMatch(model.calls.at(-1).text, /【搜索结果】（/)
  const ev = events.find((e) => e.type === 'search')
  assert.match(ev.error, /402/, '失败要留痕，别让"没查"和"查了没结果"分不清')
})

test('流水线：编出来的编号只记日志；对得上的按出现先后重排', async () => {
  const model = fakeModel({
    draft: '1. 判断甲\n   验：某件要去网上查的事',
    answer: '判断甲[1]，另一处[9]。',
  })
  const logs = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: (m) => logs.push(m),
    search: async () => ({
      text: '· 某件要去网上查的事\n  - [1] 某文件（某站）\n    https://e.com/a',
      items: [{ n: 1, query: '某件要去网上查的事', title: '某文件', site: '某站', text: '原文', url: 'https://e.com/a' }],
      stats: { queries: 1, requests: 1, results: 1, kept: 1, chars: 40, ms: 300, error: '' },
    }),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(r.value, '判断甲[1]，另一处[9]。', '编出来的 [9] 原样留着（能看见才查得了），[1] 本来就是 1 号')
  assert.ok(logs.some((m) => /编号对不上材料（9）/.test(m)), '对不上的编号要在日志里亮出来')
  assert.ok(logs.some((m) => /终稿引到 1 条材料/.test(m)), '引到几条也要记一笔')
})

test('流水线：正文编号按出现先后重排，条目跟着换号（点开对得上）', async () => {
  const model = fakeModel({
    draft: '1. 判断甲\n   验：某件要去网上查的事',
    // 模型按它在材料块里挑东西的顺序写：先引第 2 条、再引第 1 条。
    // 读者看到第一个标记是 [2] 就是错位，所以要按出现先后改成 [1]、[2]。
    answer: '先说这条[2]，再说那条[1]，回头又提一次这条[2]。',
  })
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: () => {},
    onEvent: (e) => events.push(e),
    search: async () => ({
      text: '· 某件要去网上查的事\n  - [1] 前一条（甲站）\n    https://e.com/1\n  - [2] 后一条（乙站）\n    https://e.com/2',
      items: [
        { n: 1, query: '某件要去网上查的事', title: '前一条', site: '甲站', text: '原文一', url: 'https://e.com/1' },
        { n: 2, query: '某件要去网上查的事', title: '后一条', site: '乙站', text: '原文二', url: 'https://e.com/2' },
      ],
      stats: { queries: 1, requests: 1, results: 2, kept: 2, chars: 90, ms: 300, error: '' },
    }),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(r.value, '先说这条[1]，再说那条[2]，回头又提一次这条[1]。', '正文按出现先后重排，重复出现的还是同一个号')
  const src = events.find((e) => e.type === 'sources')
  assert.deepEqual(src.items.map((i) => i.title), ['后一条', '前一条'], '条目跟着换号：新 [1] 是原来那条 [2]')
  assert.deepEqual(src.items.map((i) => i.n), [1, 2])
})

test('流水线：没传 search / 没有验行 → 一次都不联网', async () => {
  for (const search of [null, async () => { throw new Error('不该被调用') }]) {
    const model = fakeModel({ draft: '1. 判断甲\n   验：无', reports: { 'K-1': REP() }, answer: '终稿正文' })
    const events = []
    const it = runTasksPipeline({
      hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
      complete: model.complete, stream: model.stream, log: () => {},
      onEvent: (e) => events.push(e),
      search,
    })
    let r = await it.next()
    while (!r.done) r = await it.next()
    assert.equal(r.value, '终稿正文')
    assert.equal(events.find((e) => e.type === 'search'), undefined, '没有验行就不该发搜索事件')
  }
})

test('流水线：拒绝 → 记统计 + 回调 + 不进汇总 + 不再往上找', async () => {
  const model = fakeModel({
    draft: '【方向：甲】\n- 要点',
    reports: {
      'K-1': REP('那次讨论把承载拆成三条，缺一会让另外两个退化，所以断在账本最常见。'),
      'K-1.1': '拒绝：这段当时谈的是战壕经历与修辞的关系',
    },
  })
  const refusals = []
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: () => {},
    onEvent: (e) => events.push(e),
    onRefusal: (rec) => refusals.push(rec),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(refusals.length, 1)
  assert.match(refusals[0].why, /战壕经历/)
  assert.equal(refusals[0].nodeId, 'P', '要能定位到是哪个节点在吹牛')
  const rep = events.find((e) => e.type === 'report' && e.kid === 'K-1.1')
  assert.equal(rep.refused, true)
  assert.doesNotMatch(model.calls.at(-1).text, /· K-1\.1/, '拒绝的不进汇总')
  assert.equal(model.calls.filter((c) => c.kind === '课题派题').length, 2, '派题只该有两次：第一层一次 + K-1 一次（K-1.1 拒绝后不再派）')
})

test('流水线：maxDepth=0 时只跑命中层', async () => {
  const model = fakeModel({ draft: '【方向：甲】\n- 要点', reports: { 'K-1': REP() } })
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: () => {}, opts: { maxDepth: 0 },
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.deepEqual(model.calls.map((c) => c.kind), ['事实核查清单', '课题派题', '课题报告', 'R4'])
})

test('流水线：maxDepth=2（默认）→ 命中、父、祖父都读，祖父不再往下派', async () => {
  // A（命中）→ P（父，1 层）→ G（祖父，2 层）；G 到上限就停，不再去找它的更早讨论。
  const nodes = {
    A: NODE('A', '方向A'), B: NODE('B', '方向B'),
    P: NODE('P', '更早的方向P'), G: NODE('G', '再早的方向G'),
  }
  const parents = { A: ['P'], P: ['G'] }
  const model = fakeModel({
    draft: '【方向：甲】\n- 要点',
    reports: {
      'K-1': REP(),
      'K-1.1': REP('父那一段说的是承载三条件当时怎么被拆开，缺一会让另外两个退化。'),
      'K-1.1.1': REP('祖父那一段更早，讲的是这套结构最早在什么场合被提出来，以及当时争的是什么。'),
    },
  })
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'],
    nodeOf: (id) => nodes[id] || null, parentsOf: (id) => parents[id] || [],
    complete: model.complete, stream: model.stream, log: () => {},
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.deepEqual(model.calls.map((c) => c.kind), [
    '事实核查清单', '课题派题', '课题报告',        // 草稿 → 命中 A
    '课题派题', '课题报告',                    // A → 父 P
    '课题派题', '课题报告',                    // P → 祖父 G
    '课题汇总', '课题汇总',                    // G 回来并进 P、P 回来并进 A
    'R4',
  ])
  assert.match(model.calls[6].text, /再早的方向G/)   // 第三次交付读的是祖父
  assert.equal(r.value, '终稿正文')
})

test('流水线：没有兜底闸——命中几个就跑几个，不由程序数着花销喊停', async () => {
  // 2026-10-26 用户定：删掉那三道闸（调用数/材料 token/墙钟）。这里钉住"两个命中都真的跑到了"。
  const model = fakeModel({ draft: '【方向：甲】\n- 要点', reports: { 'K-1': REP(), 'K-2': REP() } })
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A', 'B'], ...graphDeps(),
    complete: model.complete, stream: model.stream, log: () => {},
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  const kinds = model.calls.map((c) => c.kind)
  assert.equal(kinds.filter((k) => k === '课题报告').length, 3, '两个命中 + A 的父 P 都要读，不许被闸掐掉')
  assert.equal(kinds.at(-1), 'R4')
})

test('流水线：命中与上游分支同时跑，共用来路只读一次，按分支收齐后汇总', async () => {
  const table = Object.fromEntries(['A', 'B', 'P', 'Q', 'G'].map(id => [id, NODE(id, `测试节点${id}`)]))
  const parents = { A: ['P', 'Q'], P: ['G'], Q: ['G'] }
  const heldRoot = Promise.withResolvers()
  const sharedDispatch = Promise.withResolvers()
  const heldParent = Promise.withResolvers()
  const requestLog = []
  const events = []
  let active = 0
  let peak = 0
  let finalInput = ''
  const complete = async ({ kind, messages }) => {
    active++
    peak = Math.max(peak, active)
    try {
      const text = messages[0].content
      if (kind === '事实核查清单') return '待查：无'
      if (kind === '课题汇总') return '本分支汇总：' + text
      if (kind === '课题派题') {
        const candidates = [...text.matchAll(/^(?:[·-] ?)?(K-[\d.]+)\s*「/gm)].map(m => m[1])
        if (candidates.some(kid => kid.split('.').length === 3)) {
          requestLog.push(candidates[0])
          await sharedDispatch.promise
        }
        return candidates.map(kid => `${kid}：请交出当时的例子`).join('\n')
      }
      assert.equal(kind, '课题报告')
      const id = text.match(/测试节点([ABPQG])/)[1]
      if (messages.some(m => m.role === 'tool')) return `讨论${id}的材料。当时用户提了一个具体问题，助手记录了可核对的例子。`
      requestLog.push(id)
      if (id === 'B') await heldRoot.promise
      if (id === 'G') await heldParent.promise
      return { role: 'assistant', tool_calls: [{ id: 'read-1', type: 'function',
        function: { name: 'read_discussion_turns', arguments: '{"turnIds":[1]}' } }] }
    } finally {
      active--
    }
  }
  const pipeline = runTasksPipeline({
    hits: ['A', 'B'], nodeOf: id => table[id], parentsOf: id => parents[id],
    opts: { parallelRequests: 3 }, complete, onEvent: event => events.push(event),
    stream: async function* ({ messages }) {
      finalInput = messages.map(m => m.content).join('\n')
      yield { accumulated: '终稿' }
    },
  })
  const done = (async () => { for await (const _ of pipeline) {} })()
  try {
    await new Promise(setImmediate)
    assert.deepEqual(new Set(requestLog), new Set(['A', 'B', 'P', 'Q', 'K-1.1.1', 'K-1.2.1']))
    assert.equal(peak, 3)
    sharedDispatch.resolve()
    await new Promise(setImmediate)
    assert.equal(requestLog.filter(id => id === 'G').length, 1)
    assert.equal(events.some(event => event.type === 'aggregate' && event.kid), false)
    heldParent.resolve()
    await new Promise(setImmediate)
    assert.ok(events.some(event => event.type === 'aggregate' && event.kid === 'K-1'))
    assert.equal(finalInput, '')
  } finally {
    sharedDispatch.resolve()
    heldParent.resolve()
    heldRoot.resolve()
    await done
  }
  assert.ok(finalInput.includes('讨论A的材料。') && finalInput.includes('讨论B的材料。'))
  assert.ok(finalInput.indexOf('讨论A的材料。') < finalInput.indexOf('讨论B的材料。'))
  assert.equal(events.filter(event => event.type === 'report' && event.point === '测试节点G').length, 1)
})

test('流水线：一次停止信号也能叫停其他分支和排队请求', async () => {
  const table = Object.fromEntries(['A', 'B', 'C'].map(id => [id, NODE(id, `测试节点${id}`)]))
  const held = { A: Promise.withResolvers(), B: Promise.withResolvers() }
  const events = []
  const started = []
  const stop = Object.assign(new Error('用户停止'), { code: 'COREAD_USER_STOPPED' })
  let stopPending = false
  const pipeline = runTasksPipeline({
    hits: ['A', 'B', 'C'], nodeOf: id => table[id], opts: { parallelRequests: 2 },
    checkStop() {
      if (!stopPending) return
      stopPending = false
      throw stop
    },
    complete: async ({ kind, messages }) => {
      if (kind === '事实核查清单') return '待查：无'
      if (kind === '课题派题') return 'K-1：交材料\nK-2：交材料\nK-3：交材料'
      const id = messages[0].content.match(/测试节点([ABC])/)[1]
      started.push(id)
      await held[id]?.promise
      return '这次不应提交报告'
    },
    stream: async function* () { assert.fail('停止后不应写终稿') },
    onEvent: event => events.push(event),
  })
  const stopped = assert.rejects(pipeline.next(), error => error === stop)
  try {
    await new Promise(setImmediate)
    assert.deepEqual(started, ['A', 'B'])
    stopPending = true
    held.A.resolve()
    await new Promise(setImmediate)
    assert.deepEqual(started, ['A', 'B'], '排队中的 C 不再发模型请求')
  } finally {
    held.A.resolve()
    held.B.resolve()
    await stopped
  }
  assert.equal(events.some(event => event.type === 'report' || event.type === 'used'), false)
})

test('流水线：登记不可用 → 重试一次；再不行就跳过（不阻塞 R4）', async () => {
  let n = 0
  const complete = async (o) => {
    if (o.kind === '事实核查清单') return completeDraftFixture('【方向：甲】\n- 要点')
    if (o.kind === '课题派题') return 'K-1：说清这一面'
    if (o.kind === '课题报告') { n++; return '' }
    throw new Error('不该有 ' + o.kind)
  }
  const stream = async function* () { yield { chunk: 'x', accumulated: 'x' } }
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps({ parents: {} }),
    complete, stream, log: () => {}, onEvent: (e) => events.push(e),
  })
  let r = await it.next()
  while (!r.done) r = await it.next()
  assert.equal(n, 2, '一次原始 + 一次重试')
  const rep = events.find((e) => e.type === 'report')
  assert.equal(rep.ok, false)
})

test('本轮作答范围同时交给草稿、正文和脑图，不增加调用', async () => {
  const model = fakeModel({ draft: '总：示例\n第1步：说明原因\n收：答够了', answer: '正文' })
  const events = []
  const it = runTasksPipeline({ anchored: '本轮原问', hits: [], complete: model.complete, stream: model.stream,
    answerForm: { brief: true, request: '简述孔孟的看法' },
    onEvent: e => events.push(e),
  })
  for await (const piece of it) {}
  assert.equal(model.calls.length, 2)
  const instruction = events.find(e => e.type === 'verification-plan').assignment
  assert.match(instruction, /150～250字/)
  assert.match(instruction, /简述孔孟的看法/)
  for (const call of model.calls) assert.ok(call.text.endsWith(instruction))
})

test('源码：相处规则放进 system（R1/R4 默认 system 带上），_meta 不带', () => {
  assert.match(SRC, /function currentSystem\(/, '有统一的 system 拼装函数')
  assert.match(SRC, /if \(opts\.conv === '_meta'\) return BASE_SYSTEM/, '_meta 不带相处规则')
  assert.match(SRC, /opts\.system !== undefined \? opts\.system : currentSystem\(opts\)/, '默认 system 走 currentSystem（涵盖 R1/R4）')
  assert.doesNotMatch(LIB_SRC, /const agree = String\(agreement/, 'R4 不再把相处规则单列为 user 消息')
})

test('流水线：没有命中 → 不派题，但照样列大纲、照样联网（2026-10-27 用户定）', async () => {
  // 原来的行为是"直接回一句普通答案"。那等于"你没读过的话题一律不查网"，
  // 而政策/史料类问题恰恰常常是新话题——最该查的时候反而不查。
  const calls = []
  const searched = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: [], nodeOf: () => null, parentsOf: () => [],
    complete: async (o) => {
      calls.push({ kind: o.kind, text: o.messages.map((m) => m.content).join('\n') })
      if (o.kind === '事实核查清单') return completeDraftFixture('1. 判断甲\n   验：2019年土地管理法第48条怎么算补偿')
      throw new Error(`没有命中时不该有「${o.kind}」`)
    },
    stream: async function* (o) {
      calls.push({ kind: 'R4', text: o.messages.map((m) => m.content).join('\n') })
      yield { chunk: 'x', accumulated: '终稿正文' }
    },
    search: async (points) => {
      searched.push(...points)
      return { text: '· 2019年土地管理法第48条怎么算补偿\n  - 按区片综合地价算（自然资源部）', stats: { queries: 1, requests: 1, results: 3, kept: 1, chars: 60, ms: 380, split: 0, error: '' } }
    },
    log: () => {},
  })
  let r = await it.next()
  while (!r.done) r = await it.next()

  assert.equal(r.value, '终稿正文')
  assert.deepEqual(calls.map((c) => c.kind), ['事实核查清单', 'R4'], '只该有大纲和终稿，不该有派题/登记/汇总')
  assert.deepEqual(searched, ['2019年土地管理法第48条怎么算补偿'], '没有命中也要联网')
  assert.match(calls[1].text, /按区片综合地价算/, '查到的结果要进终稿')
  assert.match(calls[1].text, /【搜索结果】（/)
})

test('草稿漏待查时重写并执行补回的查询，规划身份与深度思考同时生效', async () => {
  const requests = [], queries = [], events = []
  const it = runTasksPipeline({
    anchored: '原问',
    complete: async o => {
      requests.push(o)
      return requests.length === 1
        ? '总：回答原问\n第1步：核对事实\n收：答够'
        : '验：2019年文件中的原文'
    },
    search: async points => { queries.push(...points); return { text: '证据' } },
    stream: async function* () { yield { chunk: '正文', accumulated: '正文' } },
    onEvent: e => events.push(e),
  })
  for await (const _ of it) {}
  assert.equal(requests.length, 2)
  assert.match(requests[0].system, /只负责列出本轮需要上网核查的事实/)
  const r1Messages = requests[0].messages.map((m) => m.content).join('\n')
  assert.match(r1Messages, /不是回答，也不是作答规划/)
  assert.equal(requests[0].thinking, true)
  assert.deepEqual(queries, ['2019年文件中的原文'])
  assert.ok(events.some(e => e.type === 'note' && e.text.includes('核查清单格式错误')))
})

test('草稿明确待查无只调用一次，连续格式失败明确降级且不报待查零项', async () => {
  for (const [raw, expectedCalls] of [
    ['待查：无', 1],
    ['这是一篇没有格式的正文', 2],
    ['总：回答\n第1步：解释\n收：结束\n待查：', 2],
  ]) {
    let calls = 0
    const events = []
    const it = runTasksPipeline({
      complete: async () => { calls++; return raw },
      stream: async function* () { yield { chunk: '正文', accumulated: '正文' } },
      search: async () => { throw new Error('不该搜索') },
      fallback: async function* () { yield { chunk: '降级回答', accumulated: '降级回答' } },
      onEvent: e => events.push(e),
    })
    if (expectedCalls === 2) await assert.rejects(async () => { for await (const _ of it) {} }, /重列后格式仍不完整/)
    else for await (const _ of it) {}
    assert.equal(calls, expectedCalls)
    if (expectedCalls === 2) {
      assert.equal(events.some(e => e.type === 'fallback'), false)
      assert.equal(events.some(e => e.type === 'verification-plan'), false)
    } else {
      assert.deepEqual(events.find(e => e.type === 'verification-plan').verify, [])
    }
  }
})

test('流水线：提纲失败抛错，不调用旧回答也不标记材料已使用', async () => {
  const events = []
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A', 'B'], fallbackHits: ['A'], ...graphDeps(),
    complete: async () => { throw new Error('LLM API 500') },
    stream: async function* () { throw new Error('不该走 R4') },
    fallback: async function* () { yield { chunk: '兜底', accumulated: '兜底答案' } },
    onEvent: event => events.push(event),
    log: () => {},
  })
  await assert.rejects(async () => { for await (const _ of it) {} }, /LLM API 500/)
  assert.equal(events.some(e => e.type === 'used' || e.type === 'fallback'), false)
})

test('流水线：用户点停止 → 抛错', async () => {
  const model = fakeModel({ draft: 'd', reports: {} })
  const err = Object.assign(new Error('用户停止了本轮回答'), { code: 'COREAD_USER_STOPPED' })
  let n = 0
  const it = runTasksPipeline({
    hist: [], persona: 'P', anchored: 'A', question: 'q', hits: ['A'], ...graphDeps(),
    complete: model.complete, stream: model.stream,
    checkStop: () => { if (++n === 2) throw err },
  })
  await assert.rejects(async () => { let r = await it.next(); while (!r.done) r = await it.next() }, /用户停止了本轮回答/)
})

// ── 分流 ────────────────────────────────────────────────────────────────────
test('源码：元任务（_meta 记忆合并）不走 L3——"每轮都跑"别把记忆合并卷进命题递归', () => {
  // 2026-10-27 实况：data/runtime/l3-trace 里出现了 `_meta` 的全过程记录（路径 both、0 命中）——
  // 会话结束的合并请求被当成一道提问去列大纲、联网、写终稿，既贵又答非所问。
  // 合并要的是"照提示词一次写完整份结果"，不该有派题/终稿。
  assert.match(SRC, /const path = key === '_meta' \? 'meta' : 'tasks'/)
})

test('源码：say() 真的走新路径，旧路径一行没删', () => {
  assert.match(SRC, /import \{ runTasksPipeline \} from '\.\/lib\/l3-tasks\.js'/)
  assert.match(SRC, /runTasksPipeline\(tasksDeps\)/)
  assert.match(SRC, /question: storeText \|\| userText/, '当前提问要传进去（不是节点里的旧问题）')
  assert.match(SRC, /userAncestry\(graph, seeds\)/, '旧路径的来路闭包必须保留（A/B 基线）')
  assert.match(SRC, /l3Block\(ancestry\)/)
  assert.doesNotMatch(SRC, /l3-refusals\.jsonl/, '拒绝结果现在不落盘')
  assert.doesNotMatch(SRC, /onRefusal: \(rec\)/, '拒绝回调没有接线')
})

test('源码：流水线的 complete 不再给默认预算——忘了传必须当场报错', () => {
  // 2026-10-26 实跑踩过：汇总那次没传 maxTokens，落到 `|| 1024`，思考写掉 2,847 字、正文空，
  // 终稿只剩草稿。默认值把"忘了传"咽了下去，所以这里钉住它不许再回来。
  assert.doesNotMatch(SRC, /callLLM\(o\.maxTokens \|\|/, '不许再给默认 maxTokens')
  assert.match(SRC, /没给 maxTokens/, '忘了传要报错，不是悄悄换成更小的预算')
})

test('源码：跨轮继承的接线（判栈提前 → 同栈才继承 → 累积减拒绝 → 弹栈清掉）', () => {
  assert.match(SRC, /import \{ readLive, writeLive, clearLive \} from '\.\/lib\/l3-live\.js'/)
  // 累积（以前 live 过的都留着）+ 减法（这一轮被拒的去掉）——用户定"这一轮无效的不再继承"
  assert.match(SRC, /const drop = new Set\(Array\.isArray\(e\.failed\)/)
  assert.match(SRC, /writeLive\(key, keep\)/)
  assert.match(SRC, /stackDecision\.action === 'pushed' \? readLive\(key\) : \[\]/, '只有同栈继续才继承')
  // 判栈必须在 say 之前（弹栈那一轮不许继承）
  assert.ok(SRC.indexOf('await judgeStackTurn(key, stackUnit, citesFinal)') < SRC.indexOf('await say(userMsg'),
    '判栈要提到生成回答之前')
  assert.match(SRC, /clearLive\(bookKey\)/, '弹栈要把这段讨论的继承记忆清掉')
  // 图命中（2026-10-27 换口径）：图只亮"这一轮读过、交了料"的节点，所以事件不能在提问后
  // 立刻写（那时还没判），而是等流水线的 used 事件；旧路径（full/off）没有逐节点判定 → 立刻写。
  assert.match(SRC, /e\.type === 'used' && \(path === 'tasks'\)/)
  assert.match(SRC, /appendGraphHit\(ids, ids\.map\(hitLabel\)\.join\('、'\), key, options\.replyToTs, \{/)
  assert.doesNotMatch(SRC, /appendGraphHit\(hitsThisRound/, '提问后立刻写的老口径已撤（新路径要等 used）')
  assert.doesNotMatch(SRC, /appendGraphHit\(valid,/)
  // 流水线要交出 used 事件，而且排在终稿之前（用户开始读答案时图已经亮着）
  assert.match(LIB_SRC, /emit\(\{ type: 'used', nodes: usedIds, hits: usedHits \}\)/)
  assert.match(LIB_SRC, /if \(r\.summary && !usedSeen\.has\(args\.id\)\)/)
  assert.ok(LIB_SRC.lastIndexOf("emit({ type: 'used',") < LIB_SRC.indexOf('full = yield* relay('),
    'used 必须在终稿流式之前发出')
  // 常驻口径（2026-10-27 第二版）：这一轮真用上的节点记进讨论栈（user 条目的 used），
  // /stack-hits 取最近一轮 → 回答结束后打开图画的还是这一份，而不是累积的 cites。
  // 2026-12：同一轮多次 used 通知取并集（回答结束一次性亮出全部命中，后一次不清掉前一次）。
  assert.match(SRC, /const prevUsed = Array\.isArray\(options\.turnUsed\) \? options\.turnUsed : \[\]/)
  assert.match(SRC, /options\.turnUsed = \[\.\.\.new Set\(\[\.\.\.prevUsed, \.\.\.ids\]\)\]/)
  assert.match(SRC, /applyStackTurn\(key, stackUnit, reply, stackDecision, sayOpts\.turnUsed\)/)
  // 代读不是"接着上一轮话题的讨论"，既不判栈也不入栈（2026-12-08 用户定）：
  // 判它要白花一次模型调用（实测每次代读 1.7–2.9s，有时还要再判一次专题化 = 3.7s），
  // 那几秒正是用户点完代读、页面上什么都不出现的空档；入栈还会让下一句普通提问
  // 拿一段代读请求去判同一性，栈里多出一个不属于任何讨论的条目。
  assert.match(SRC, /const stackDecision = fixedReading \? null : await judgeStackTurn\(/, '代读不判栈')
  assert.match(SRC, /if \(!fixedReading\) await applyStackTurn\(/, '代读不入栈')
  // 代读成稿是**独立生成的一份阅读成品**，不是"这场讨论里 AI 说了什么"（2026-12-08 用户定）：
  // 历史里留着（用户要就它提问），但不进流水账、不记成上一轮回复、不进画像固化。
  // 这三处以前都把它当普通回答处理——成稿会被当对话喂给记忆固化，几千字变画像材料。
  assert.match(SRC, /if \((?:!isPreview && )?key !== '_meta' && !isFreeKey\(key\) && !options\.guidedReading\) journalAppend\(\{ kind: 'msg', bookKey: key, role: 'user'/, '代读/预览请求不进流水账')
  assert.match(SRC, /if \((?:!isPreview && )?key !== '_meta' && !isFreeKey\(key\) && !options\.guidedReading\) journalAppend\(\{ kind: 'msg', bookKey: key, role: 'assistant'/, '代读/预览成稿不进流水账')
  assert.match(SRC, /if \(!fixedReading\) lastReplyByBook\[key\] =/, '代读成稿不记成上一轮 AI 回复')
  assert.match(SRC, /\.\.\.\(options\.guidedReading \? \{ reading: true \} : \{\}\)/, '成稿在历史里打 reading 标记')
  assert.match(SRC, /readingTurn = Boolean\(t\.user\.payload\?\.guidedReading\)/, '恢复历史时请求侧也打 reading 标记')
  assert.match(SRC, /!m\.reading\)/, '自由对话归档的记忆跳过代读轮')
  assert.match(SRC, /\.\.\.\(used \? \{ used \} : \{\}\)/)
  // 判栈失败要清继承记录（说不清有没有换话题时，不带旧来路跨话题）
  assert.match(SRC, /判栈失败 → 继承记录已清/)
  // both 模式：2026-10-27 起**新路径为主**（流式给用户看），旧路径另起一条只显示、不进历史
  assert.doesNotMatch(SRC, /〔B · 新路径〕/, '新路径不再以"另一条气泡"的形式出现——它就是回答本身')
  // 主/副对调后，停止信号必须归主路径（新的那条）；旧的 if (path === 'both') return 要撤掉
  assert.doesNotMatch(SRC, /if \(path === 'both'\) return\n\s+if \(consumeSessionStop/)
  // 顶层「用不上」被整轮屏蔽的节点要留日志（先只观察，不改行为）——这段在流水线里
  assert.match(LIB_SRC, /因顶层「用不上」被整轮屏蔽/)
  assert.match(LIB_SRC, /unusedHits\.add\(p\.id\)/)
  // 被拒的、以及顶层判「用不上」的，都要在 live 事件里交出来（否则集合只增不减）
  assert.match(LIB_SRC, /refused: true/)
  assert.match(LIB_SRC, /const deadNodes = new Set\(\[\.\.\.refusedNodes, \.\.\.unusedHits\]\)/)
  assert.match(LIB_SRC, /failed: \[\.\.\.deadNodes\]/)
})
