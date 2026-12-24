#!/usr/bin/env node
/**
 * 固化（收口讨论 → 会意图）单元测试 — 内置 node:test。
 * 运行：node test/graph-consolidate.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createGraph, addNode, findNode, addEdge, contextOf, userAncestry } from '../lib/knowledge-graph.js'
import { consolidateDiscussion, addDerivedEdge, addCitationEdges, pruneRedundantCitationEdges, nextNodeId, groupExcerpts, cloneGraph, segmentBook } from '../lib/graph-consolidate.js'

// 假 LLM：按队列吐预设文本（与 knowledge-graph 测试同款）
function makeLLM(results) {
  let i = 0
  return async () => {
    if (i >= results.length) throw new Error('假 LLM 队列耗尽')
    return results[i++]
  }
}

test('固化：直建节点（derivePoint → deriveAliases → 新建，讨论无损；节点不可变）', async () => {
  const g = createGraph()
  const llm = makeLLM([
    '{"descriptions":["列宁分化哥萨克的策略为什么没奏效","用阶级的眼睛看哥萨克，套错了对象"]}',
  ])
  const r = await consolidateDiscussion(g, {
    question: '为什么列宁最初分化哥萨克的策略没有奏效？',
    closedAt: 1786173499706,
    book: '《静静的顿河》',
    bookId: 'ee442b83643425f356d563865k0123456789abcdef',
    chapter: '五',
    excerpts: [{ q: '为什么没奏效', a: '身份社会错用了手术刀' }],
  }, { callLLM: llm })
  assert.equal(r.point, '为什么列宁最初分化哥萨克的策略没有奏效？')
  assert.equal(g.nodes.length, 1)
  const n = findNode(g, r.nodeId)
  assert.equal(n.point, '为什么列宁最初分化哥萨克的策略没有奏效？')
  assert.deepEqual(n.descriptions, n.aliases)
  assert.deepEqual(n.aliases, ['列宁分化哥萨克的策略为什么没奏效', '用阶级的眼睛看哥萨克，套错了对象'])
  assert.equal(n.discussions.length, 1)
  assert.equal(n.closedAt, 1786173499706, '采用讨论的收口时间，不用整理完毕的时间')
  assert.equal(Object.hasOwn(n.discussions[0], 'closedAt'), false, '只记在节点上')
  assert.deepEqual(n.discussions[0].excerpts[0], { q: '为什么没奏效', a: '身份社会错用了手术刀' })
  assert.equal(n.discussions[0].question, '为什么列宁最初分化哥萨克的策略没有奏效？')
  assert.equal(n.discussions[0].excerpts[0].a, '身份社会错用了手术刀', 'excerpts 无损入库')
  assert.equal(n.discussions[0].bookId, 'ee442b83643425f356d563865', '固化时书号随讨论进节点（k 会话后缀剥掉）')
})

test('固化：直建节点（不判同）——同样 point 的第二次讨论也新建节点，节点不可变', async () => {
  const g = createGraph()
  // 两次固化同一点 point：每次都是新节点（2026-08-29 用户定调：去聚合判同）
  for (let i = 0; i < 2; i++) {
    const llm = makeLLM(['{"descriptions":["阶级分析的手术刀"]}'])
    const r = await consolidateDiscussion(g, { question: `第 ${i + 1} 次讨论列宁策略？`, excerpts: [{ q: 'Q', a: 'A' }] }, { callLLM: llm })
    assert.equal(g.nodes.length, i + 1, '每次固化都新建节点')
    assert.equal(findNode(g, r.nodeId).discussions.length, 1, '讨论不追加进旧节点')
    assert.equal(Object.hasOwn(findNode(g, r.nodeId), 'closedAt'), false, '没有收口记录时不拿建图时间代填')
  }
  assert.equal(g.nodes.length, 2)
})

test('固化：节点 id 唯一（时间戳 + 序号）', () => {
  const a = nextNodeId(1787000000000)
  const b = nextNodeId(1787000000000)
  assert.notEqual(a, b)
  assert.ok(a.startsWith('n_'))
})

test('固化：derived 边（跳过缺失/同节点）；user 引用边（from 缺失/同节点/重复跳过）', () => {
  const g = createGraph()
  addNode(g, { id: 'n_a', point: 'A' })
  addNode(g, { id: 'n_b', point: 'B' })
  assert.equal(addDerivedEdge(g, 'n_a', 'n_b'), 1)
  assert.equal(addDerivedEdge(g, 'n_a', 'n_b'), 0, '同 pair 已有 derived 边去重（评审 P5）')
  assert.equal(addDerivedEdge(g, 'n_a', 'n_a'), 0, '同节点跳过')
  assert.equal(addDerivedEdge(g, 'n_x', 'n_b'), 0, '缺失节点跳过')
  assert.equal(addCitationEdges(g, ['n_a', 'n_a', 'n_b', 'n_不存在'], 'n_b'), 1, '重复引用同节点只建一条（去重）')
  assert.equal(addCitationEdges(g, ['n_a'], 'n_b'), 0, '同 pair 已存在则跳过')
  assert.equal(g.edges.filter((e) => e.kind === 'user').length, 1)
})

// ── user 边：同脉络多命中折叠（2026-09 用户定调：一个节点命中同一条脉络多个节点，
//    只按脉络上最后（recent 侧）的一个命中节点建边；只在本次命中列表内折叠，
//    绝不越过命中列表接到脉络更晚的节点——脉络自身的边原样保留）──────────────

test('user 边：同脉络折叠只认 user 边——derived 相连的命中不折叠（2026-10 收窄判据）', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_b', 'n_c', 'n_A', 'n_B']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_b', kind: 'derived' })  // 脉络 M：a→b→c（同栈相邻段）
  addEdge(g, { from: 'n_b', to: 'n_c', kind: 'derived' })
  // 收口分段 A 命中 a、b：两者只有 derived 相连 —— L3 只走 user 入边、回溯 b 带不出 a
  // ⇒ 不能折叠，两条边都要建（折叠了 a 的来路在 L3 里永久丢失）
  assert.equal(addCitationEdges(g, ['n_a', 'n_b'], 'n_A'), 2)
  assert.equal(g.edges.filter((e) => e.to === 'n_A').length, 2)
  assert.equal(g.edges.some((e) => e.from === 'n_a' && e.to === 'n_A'), true, 'a→A 保留（不算被 b 覆盖）')
  assert.equal(g.edges.some((e) => e.from === 'n_b' && e.to === 'n_A'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_A'), false, '绝不越过命中列表把脉络更晚的 c 直接接 A')
  // 同栈另一段 B 命中 c → B 自己建 c→B（互不串扰；c 不由 A 代接）
  assert.equal(addCitationEdges(g, ['n_c'], 'n_B'), 1)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_B'), true)
  // 脉络自身边（a→b、b→c）原样保留
  assert.equal(g.edges.filter((e) => e.kind === 'derived').length, 2)
})

test('user 边：命中整条脉络只建一条（最晚节点）；跨脉络互不可达的命中各自建边', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_b', 'n_c', 'n_d', 'n_e', 'n_x', 'n_y']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_b' })  // 脉络一（user 边成链）：a→b→c
  addEdge(g, { from: 'n_b', to: 'n_c' })
  addEdge(g, { from: 'n_d', to: 'n_e', kind: 'derived' })  // 脉络二：d→e
  // 命中整条脉络 a、b、c → 只建最后节点 c 的一条边
  assert.equal(addCitationEdges(g, ['n_a', 'n_b', 'n_c'], 'n_x'), 1)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_x'), true)
  assert.equal(g.edges.filter((e) => e.to === 'n_x').length, 1)
  // 跨两条脉络命中（b 在脉络一、e 在脉络二，互不可达、内容互不包含）→ 各建一条
  assert.equal(addCitationEdges(g, ['n_b', 'n_e'], 'n_y'), 2)
  assert.equal(g.edges.some((e) => e.from === 'n_b' && e.to === 'n_y'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_e' && e.to === 'n_y'), true)
})

test('user 边：脉络祖先关系隔未命中中间节点也折叠；分支互不可达的命中不折叠', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_x', 'n_c', 'n_m', 'n_n', 'n_t']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_x' })  // 脉络：a→x→c（x 未被命中）
  addEdge(g, { from: 'n_x', to: 'n_c' })
  addEdge(g, { from: 'n_a', to: 'n_m' })  // a 的另一分支：m→n
  addEdge(g, { from: 'n_m', to: 'n_n' })
  // 命中 a、c（中间节点 x 未命中）：a 经 x 仍可达 c → 折叠成 c 一条边
  assert.equal(addCitationEdges(g, ['n_a', 'n_c'], 'n_t'), 1)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_t'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_a' && e.to === 'n_t'), false)
  // 命中 a、x、n：a 是 x 的祖先被折叠（内容被 x 包含）；n 与 x 互不可达 → 两条边
  const before = g.edges.length
  assert.equal(addCitationEdges(g, ['n_a', 'n_x', 'n_n'], 'n_t'), 2)
  assert.equal(g.edges.length - before, 2)
  assert.equal(g.edges.some((e) => e.from === 'n_x' && e.to === 'n_t'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_n' && e.to === 'n_t'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_a' && e.to === 'n_t'), false, 'a 的内容已被 x 包含，不重复建边')
})

// ── 冗余 user 边清理（2026-09 用户定调：段间 derived 链覆盖上游命中 → 该 user 边
//    与 b→A+A→B 效果相同，删除；derived 边与其它节点一律不动）──────────────

test('冗余清理：只认 user 边——借道 derived 的覆盖不算，c→B 保留（2026-10 收窄判据）', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_c', 'n_b', 'n_A', 'n_B']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_c', kind: 'derived' })  // 脉络 M：a→c→b（同栈相邻段）
  addEdge(g, { from: 'n_c', to: 'n_b', kind: 'derived' })
  // 收口分段：A 命中 a、b；B 命中 c。derived 相连 → 不折叠，两条都建
  assert.equal(addCitationEdges(g, ['n_a', 'n_b'], 'n_A'), 2, 'derived 相连的命中不折叠')
  assert.equal(addCitationEdges(g, ['n_c'], 'n_B'), 1)
  addDerivedEdge(g, 'n_A', 'n_B')
  // 旧口径：c 沿 c→b→A→B（借 A→B derived）已到 B → 删 c→B。
  // 新口径：L3 不走 derived ⇒ 回溯 B 时到不了 c ⇒ c→B 必须保留，否则来路永久丢失。
  assert.equal(pruneRedundantCitationEdges(g, ['n_A', 'n_B']), 0, '借道 derived 的覆盖不算')
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_B'), true, 'c→B 保留（L3 靠它取来路）')
  assert.equal(g.edges.some((e) => e.from === 'n_a' && e.to === 'n_A'), true, 'a→A 保留')
  assert.equal(g.edges.some((e) => e.from === 'n_A' && e.to === 'n_B' && e.kind === 'derived'), true, 'derived A→B 原样')
  // 新口径下 B 的 L3 来路：命中 B → 走 user 入边 → 拿到 c（旧口径下 c 会被删掉而永远拿不到）
  assert.deepEqual(userAncestry(g, ['n_B']).map((x) => x.id).sort(), ['n_B', 'n_c'], 'L3 来路含 c')
})

test('冗余清理：只沿 user 边仍可达 → 删（判据本体保留；live 建边路径下替代路径原本都借道 derived）', () => {
  const g = createGraph()
  for (const id of ['n_c', 'n_b', 'n_A', 'n_B']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_c', to: 'n_b' })   // user：c→b
  addEdge(g, { from: 'n_b', to: 'n_A' })   // user：b→A
  addEdge(g, { from: 'n_A', to: 'n_B' })   // user：A→B（手工构造：A→B 也是 user 才可能删）
  addEdge(g, { from: 'n_c', to: 'n_B' })   // 待清理：去掉它后 c 沿 c→b→A→B 仍可达
  assert.equal(pruneRedundantCitationEdges(g, ['n_B']), 1)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_B'), false, 'user 替代路径成立 → 删')
  assert.equal(g.edges.some((e) => e.from === 'n_A' && e.to === 'n_B'), true, '替代路径本身不动')
})

test('冗余清理：脉络 a→b→c（c 在 b 下游）时 c→B 不删（A→B 覆盖不到 c 的内容）', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_b', 'n_c', 'n_A', 'n_B']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_b', kind: 'derived' })  // 脉络 M：a→b→c
  addEdge(g, { from: 'n_b', to: 'n_c', kind: 'derived' })
  addCitationEdges(g, ['n_a', 'n_b'], 'n_A')
  addCitationEdges(g, ['n_c'], 'n_B')
  addDerivedEdge(g, 'n_A', 'n_B')
  assert.equal(pruneRedundantCitationEdges(g, ['n_A', 'n_B']), 0, 'c 无替代路径到达 B，c→B 必须保留')
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_B'), true, '下游命中 c→B 不删（上轮定调）')
})

test('冗余清理：段间衍生判定不成立（无 A→B）时上游命中边不删（宁漏勿删）', () => {
  const g = createGraph()
  for (const id of ['n_a', 'n_c', 'n_b', 'n_A', 'n_B']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_a', to: 'n_c', kind: 'derived' })  // 脉络 M：a→c→b
  addEdge(g, { from: 'n_c', to: 'n_b', kind: 'derived' })
  addCitationEdges(g, ['n_a', 'n_b'], 'n_A')
  addCitationEdges(g, ['n_c'], 'n_B')
  // 无 derived A→B（衍生判定不成立/失败）：c 到 B 只有 c→B 一条路 → 不删
  assert.equal(pruneRedundantCitationEdges(g, ['n_A', 'n_B']), 0)
  assert.equal(g.edges.some((e) => e.from === 'n_c' && e.to === 'n_B'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_b' && e.to === 'n_A'), true)
})

test('冗余清理：只处理指定新节点，老节点入边与 derived 边不动', () => {
  const g = createGraph()
  for (const id of ['n_x', 'n_y', 'n_old', 'n_new']) addNode(g, { id, point: id })
  addEdge(g, { from: 'n_x', to: 'n_y', kind: 'derived' })  // 脉络：x→y
  addEdge(g, { from: 'n_x', to: 'n_old' })                 // 老节点既有 user 边
  addCitationEdges(g, ['n_y'], 'n_new')                   // 新节点入边
  addDerivedEdge(g, 'n_old', 'n_new')
  assert.equal(pruneRedundantCitationEdges(g, ['n_new']), 0, 'n_new 无冗余（n_y 到 n_new 无替代路径）')
  assert.equal(g.edges.some((e) => e.from === 'n_y' && e.to === 'n_new'), true)
  assert.equal(g.edges.some((e) => e.from === 'n_x' && e.to === 'n_old'), true, '老节点入边不受清理影响')
  assert.equal(pruneRedundantCitationEdges(g, ['n_old']), 0, '把老节点当目标也不删（其边是历史事实）')
  assert.equal(g.edges.some((e) => e.from === 'n_x' && e.to === 'n_old'), true)
  assert.equal(pruneRedundantCitationEdges(g, []), 0, '空目标列表 → 0')
})

test('固化：缺 question / 未注入 callLLM 抛 TypeError', async () => {
  const g = createGraph()
  await assert.rejects(() => consolidateDiscussion(g, { excerpts: [] }, { callLLM: makeLLM(['{}']) }), /question/)
  await assert.rejects(() => consolidateDiscussion(g, { question: 'Q？' }), /callLLM/)
})

test('groupExcerpts：user/assistant 配对成 {q, a}，无回复的提问舍弃', () => {
  assert.deepEqual(groupExcerpts([
    { role: 'user', content: 'Q1' },
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'Q2' },
    { role: 'assistant', content: 'A2' },
    { role: 'user', content: 'Q3' },  // 未配对（最后一条 user）
  ]), [{ q: 'Q1', a: 'A1' }, { q: 'Q2', a: 'A2' }])
  assert.deepEqual(groupExcerpts([]), [])
})

test('cloneGraph：深拷贝副本，固化沙盒互不影响（自由模式用）', () => {
  const g = createGraph()
  addNode(g, { id: 'n_a', point: 'A', aliases: ['能指A'], discussions: [{ question: 'Q？', excerpts: [{ q: 'Q', a: 'A' }] }] })
  addNode(g, { id: 'n_b', point: 'B' })
  addEdge(g, { from: 'n_a', to: 'n_b' })
  const copy = cloneGraph(g)
  assert.deepEqual(copy.nodes, g.nodes, '副本内容与原图一致')
  assert.deepEqual(copy.edges, g.edges)
  // 改副本（模拟自由模式固化）不碰原图
  addNode(copy, { id: 'n_c', point: 'C' })
  addEdge(copy, { from: 'n_a', to: 'n_c' })
  copy.nodes[0].point = '被改了'
  assert.equal(g.nodes.length, 2, '原图节点数不变')
  assert.equal(g.edges.length, 1, '原图边数不变')
  assert.equal(findNode(g, 'n_a').point, 'A', '原图节点内容不被副本改动污染')
  assert.equal(findNode(copy, 'n_c').point, 'C', '副本可独立新建节点')
  // 无图/空图 → 空副本
  assert.deepEqual(cloneGraph(null), { nodes: [], edges: [] })
})

test('segmentBook：先取划线书名，没有划线就取消息自带的书名（纯打字提问不再丢书）', () => {
  // ① 划线优先：同一段里划线书名与消息书名不一致时，划线说了算
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q1', selected: { text: '划线', book: '甲书', chapter: '三' }, bookTitle: '乙书', chapter: '九' },
  ]), { book: '甲书', bookId: '', chapter: '三' })
  // ② 段首是纯打字提问（没有 selected）→ 用消息自带的书号/书名。
  //    2026-11 之前这里恒为空 → 收出来的节点在图上没有书、涂成默认灰。
  assert.deepEqual(segmentBook([
    { role: 'assistant', content: '上一轮回复' },
    { role: 'user', content: '什么是表现主义', bookId: 'rd_abc', bookTitle: 'Theories of German Fascism' },
  ]), { book: 'Theories of German Fascism', bookId: 'rd_abc', chapter: '' })
  // ③ 段首纯提问、后面才划线：仍然取得到（老实现只看第一条用户消息）
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q1', bookTitle: '甲书' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2', selected: { text: '划线', book: '甲书', chapter: '五' } },
  ]), { book: '甲书', bookId: '', chapter: '五' })
  // ④ 自由对话：按设计恒为「无所属书籍」（图上灰色），哪怕消息带着书名和书号
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookId: 'rd_abc', bookTitle: '自由模式', chapter: '一' },
  ], { bookless: true }), { book: '', bookId: '', chapter: '' })
  // ⑤ 空段 / 脏数据不炸
  assert.deepEqual(segmentBook([]), { book: '', bookId: '', chapter: '' })
  assert.deepEqual(segmentBook(null), { book: '', bookId: '', chapter: '' })
  assert.deepEqual(segmentBook([null, { role: 'assistant' }, { role: 'user' }]), { book: '', bookId: '', chapter: '' })
})

test('segmentBook：书名只留书名——本地 PDF 的 .pdf 扩展名与下载站文件名尾巴不进图谱', () => {
  // 2026-12：《置身事内》曾被拆进三个星系，其中两种 book 值就是这种文件名噪声
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookTitle: '置身事内.pdf' },
  ]), { book: '置身事内', bookId: '', chapter: '' })
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookTitle: '置身事内 中国政府与经济发展【…】 -- 兰小欢 -- 上海人民出版社 -- 1bbf227e5c7b9621d4474c412fc3d82f -- Anna’s Archive.pdf' },
  ]), { book: '置身事内 中国政府与经济发展【…】', bookId: '', chapter: '' })
  // 划线里带的文件名同样清（划线优先的口径不变）
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', selected: { text: '原文', book: '芬克《拉康精神分析临床导论》.pdf', chapter: '二' } },
  ]), { book: '芬克《拉康精神分析临床导论》', bookId: '', chapter: '二' })
  // 干净的真书名原样保留
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookTitle: '列宁：怎么办？' },
  ]), { book: '列宁：怎么办？', bookId: '', chapter: '' })
})

test('segmentBook：书的稳定身份 bookId 跟书名一起进节点（k 会话后缀剥掉；老条目没有也能从后面的消息补）', () => {
  // 微信读书同一本每次打开的 k 后缀都可能不同 → 只留基础书号（与 sidebar 的 baseBookId 同一规则）
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookId: '480328505d095c4808beaf4ka5b325d0225a5bfc9e0772d', bookTitle: '大国大城' },
  ]), { book: '大国大城', bookId: '480328505d095c4808beaf4', chapter: '' })
  // 本地 PDF：内容哈希书号（rd_…）原样保留
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q', bookId: 'rd_dfa5879e164a95a6', bookTitle: '置身事内 中国政府与经济发展' },
  ]), { book: '置身事内 中国政府与经济发展', bookId: 'rd_dfa5879e164a95a6', chapter: '' })
  // 老栈条目只有书名没有 bookId，同段后面一条消息带了 → 补上（同一栈按书隔离，不会串书）
  assert.deepEqual(segmentBook([
    { role: 'user', content: 'q1', bookTitle: '置身事内.pdf' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'q2', bookId: 'rd_abc', bookTitle: '置身事内' },
  ]), { book: '置身事内', bookId: 'rd_abc', chapter: '' })
})
