#!/usr/bin/env node
/**
 * 拓扑图视图的纯函数（extension/graph-view.js 的 utils）单元测试。
 * 运行：node test/graph-view-utils.test.js
 *
 * 为什么放在 agent/test：`graph-view.js` 是普通 <script>（IIFE 挂 window/globalThis），
 * 无模块导出、扩展目录下也没有测试跑道；但它里面的 computePath / computeChains /
 * computeExactSet 是纯函数，口径直接决定"用户在图上看到的"是否等于"AI 实际拿到的"。
 * 2026-10 的《大国大城》跑题就是因为两者不一致（图 46 节点 / L3 8 节点）而难以定位；
 * 2026-10-27 又因为"图上画整条 user 闭包、新路径只读几个节点"再改了一次口径（见 computeExactSet）。
 * 所以这里用最小 vm 沙箱把它加载进来单测。
 *
 * 注意：vm 沙箱里造出来的数组/Set 属于另一个 realm，`assert.deepStrictEqual` 比原型会
 * 失败——断言前一律用 `[...x]` / `Array.from(x, fn)` 转成本 realm 的普通数组。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(__dirname, '..', '..', 'extension', 'graph-view.js')

let SANDBOX = null

function loadUtils() {
  const sandbox = {
    console, setTimeout, clearTimeout, Date, Math,
    document: { createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }) },
    addEventListener() {},
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: 'graph-view.js' })
  SANDBOX = sandbox
  const U = sandbox.CoReadGraphView && sandbox.CoReadGraphView.utils
  assert.ok(U, 'graph-view.js 应挂出 CoReadGraphView.utils')
  return U
}
const U = loadUtils()
const ids = (setOrArr) => [...setOrArr].sort()

// 图：a ─user→ b ─user→ c（命中链）；d ─derived→ c（同栈相邻段，不该进 l3）；
//     c ─user→ down（去路，不该进 l3）；solo 无入边
const NODES = ['n_a', 'n_b', 'n_c', 'n_d', 'n_down', 'n_solo'].map((id) => ({ id, point: id, x: 0, y: 0, r: 6 }))
const EDGES = [
  { from: 'n_a', to: 'n_b', kind: 'user' },
  { from: 'n_b', to: 'n_c', kind: 'user' },
  { from: 'n_d', to: 'n_c', kind: 'derived' },
  { from: 'n_c', to: 'n_down', kind: 'user' },
]

test('computeExactSet：只亮给的这些节点，**不再沿 user 入边展开上游**（2026-10-27 用户定）', () => {
  // 为什么改：新路径 L3 只按派题读几个节点。实测 2026-10-27 16:13 那轮命中 3 个、真读 2 个，
  // 旧口径（种子取 user 闭包）却亮了 36 个（全图 230 个）——图上亮的和实际用的差一个数量级。
  const r = U.computeExactSet(NODES, EDGES, ['n_c', 'n_d'])
  assert.deepEqual(ids(r.ids), ['n_c', 'n_d'], '只有给的这两个：n_a / n_b 是上游，不进来')
  assert.equal(r.ids.has('n_down'), false, 'user 出边（下游）同样不进来')
  assert.deepEqual(ids(r.recent), ['n_c', 'n_d'], '清单里每个都是"用到的"，没有引用/上游之分')
  assert.equal(r.roots.length, 0, '不展开上游 → 没有"路径起点"这个概念，不画虚线起点环')
})

test('computeExactSet：清单内部的边照样全画（节点不能是无线孤点）', () => {
  // d 与 c 之间是 derived 边：不在强边档（不是 user 边），但两端都在清单里 → 进弱边档，
  // 否则 d 会变成没有连线的孤点，图失去结构（2026-10 用户反馈"看不懂"）。
  const r = U.computeExactSet(NODES, EDGES, ['n_c', 'n_d'])
  assert.deepEqual(Array.from(r.weakEdges, (e) => e.from + '>' + e.to), ['n_d>n_c'], '弱边 = 清单内的 derived 边')
  assert.equal(r.pathEdges.length, 0, 'n_b→n_c 的起点不在清单里，不算清单内部的强调边')
  // 两端都在清单里的 user 边 = 强调档
  const r2 = U.computeExactSet(NODES, EDGES, ['n_b', 'n_c'])
  assert.deepEqual(Array.from(r2.pathEdges, (e) => e.from + '>' + e.to), ['n_b>n_c'])
})

test('computeExactSet：无命中 / 命中全不存在 → 空；单个节点不带任何上游', () => {
  assert.equal(U.computeExactSet(NODES, EDGES, []).ordered.length, 0)
  assert.equal(U.computeExactSet(NODES, EDGES, ['n_missing']).ordered.length, 0)
  const solo = U.computeExactSet(NODES, EDGES, ['n_c'])
  assert.deepEqual(ids(solo.ids), ['n_c'], 'n_c 有 user 入边也不带上游')
  assert.equal(solo.pathEdges.length, 0)
  assert.equal(solo.weakEdges.length, 0)
})

test('computeChains：user 口径下 derived 相连的命中各成一条链（混合口径会并成一条）', () => {
  // c 的混合祖先集含 d（d ─derived→ c），所以 d 与 c 在混合口径下路径相交 → 一条链
  assert.equal(U.computeChains(NODES, EDGES, ['n_c', 'n_d'], ['user']).length, 2, 'user 口径：两条链')
  assert.equal(U.computeChains(NODES, EDGES, ['n_c', 'n_d']).length, 1, '混合口径：并成一条')
})

test('chainActiveSet：单链隔离只激活该链（切换脉络要真的隔离，其它脉络压暗）', () => {
  // 两条链：链A = {n_a,n_b,n_c}（n_c 的 user 来路），链B = {n_d}（n_d 无 user 来路）
  const chains = U.computeChains(NODES, EDGES, ['n_c', 'n_d'], ['user'])
  assert.equal(chains.length, 2)
  const a = U.chainActiveSet(EDGES, chains[0], ['n_a', 'n_d'], ['n_c', 'n_d'])
  assert.deepEqual(ids(a.ids), ['n_a', 'n_b', 'n_c'], '只激活链 A 的节点，n_d 不在内')
  assert.deepEqual(Array.from(a.strong, (e) => e.from + '>' + e.to), ['n_a>n_b', 'n_b>n_c'], '链内 user 边为强调边')
  // roots / recent 也必须按链过滤——否则别的脉络的节点照样画虚线环与脉冲环
  assert.deepEqual([...a.roots], ['n_a'], 'roots 只留本链的')
  assert.deepEqual([...a.recent], ['n_c'], 'recent 只留本链的引用节点（n_d 被滤掉）')
  const b = U.chainActiveSet(EDGES, chains[1], ['n_a', 'n_d'], ['n_c', 'n_d'])
  assert.deepEqual(ids(b.ids), ['n_d'], '链 B 只有 n_d 自己（无来路）')
  assert.equal(b.strong.size, 0)
  assert.equal(b.weak.size, 0, 'n_d 在链内没有任何边——这也是真实图里的常见形态')
  assert.deepEqual([...b.recent], ['n_d'], 'recent = n_d（n_c 不在链 B）')
  // 两条链的激活集互不相交：切换即隔离
  for (const id of a.ids) assert.equal(b.ids.has(id), false)
  // 「全部」走 hl 本身的两层集，不走这里
  assert.equal(U.chainActiveSet(EDGES, null, [], []).ids.size, 0)
})

test('computePath：默认仍是混合边口径（搜索 / 单击预览用），kinds 可收窄', () => {
  assert.equal(U.computePath(NODES, EDGES, ['n_c']).ordered.length, 4, '混合：a/b/c/d')
  assert.equal(U.computePath(NODES, EDGES, ['n_c'], ['user']).ordered.length, 3, '只 user：a/b/c')
})

test('回归守卫：render() 里不许直接读 hl.ids / hl.roots / hl.recent / hl.stackOnly / hl.edges', () => {
  // 2026-10 的真实 bug：单链隔离只改到了"边"，节点判定（onPath）、root 虚线环、recent 脉冲环
  // 仍直接读全量 hl.*，于是"观察某条脉络时其它脉络的节点也高亮/闪环"。
  // 纯函数单测盖不到渲染分支，所以这里做一次源码级守卫：render() 必须一律读激活集
  // （hlIds / hlEdges / hlWeakEdges / hlStackOnly / hlRoots / hlRecent）。
  const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n')   // 工作树可能是 CRLF（编辑器的行尾），按 LF 切
  const start = src.indexOf('    render() {')
  assert.ok(start > 0, '找不到 render()')
  const end = src.indexOf('\n    }\n', start)          // 方法收尾的 4 空格缩进右花括号
  assert.ok(end > start, '找不到 render() 的结尾')
  const code = src.slice(start, end)
    .split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))   // 注释里可以提这些名字
    .join('\n')
  assert.ok(code.length > 3000, `render() 提取过短（${code.length} 字符）——守卫会形同虚设，检查切片边界）`)
  for (const bad of ['hl.ids', 'hl.roots', 'hl.recent', 'hl.stackOnly', 'hl.edges', 'hl.weakEdges']) {
    assert.equal(code.includes(bad), false,
      `render() 里出现了 ${bad} —— 必须读激活集，否则单链隔离会漏（多脉络时其它脉络照旧高亮）`)
  }
})

// ── 状态机：详情面板的进入 / 退出（2026-10 修：✕ 退出时脉络按钮不见了） ──────────
// 单击节点看详情会把高亮切成 manual（单节点混合路径），并把消息级命中暂存进 _savedState。
// 退出详情必须把这次预览一并退出，否则暂存的命中永远回不来：hl.chains 只剩 1 条 →
// 「全部 / 脉络 N」按钮消失。这里用 Object.create 造实例、桩掉渲染，避开 DOM。
function fakeView(over = {}) {
  const v = Object.create(SANDBOX.CoReadGraphView.GraphView.prototype)
  v.sel = 'n_x'
  v.hl = { mode: 'manual', targets: ['n_x'] }
  v._savedState = null
  v._hlHidden = false
  v._focusChain = -1
  v.calls = { hide: 0, recompute: 0, render: 0, clear: 0, fit: 0, anim: 0 }
  v._hideDetail = () => { v.calls.hide++ }
  v.recomputeHighlight = () => { v.calls.recompute++ }
  v.render = () => { v.calls.render++ }
  v._fitToChain = () => { v.calls.fit++ }
  v._animCam = () => { v.calls.anim++ }
  v.fitToNodes = () => { v.calls.fit++ }
  v.clearHighlight = () => { v.calls.clear++; v.hl = null }
  Object.assign(v, over)
  return v
}

test('closeDetail：从节点预览退出 → 恢复暂存的消息级命中（脉络按钮才能回来）', () => {
  const saved = { mode: 'hit', targets: ['n_a', 'n_b'], chains: [{}, {}, {}] }
  const v = fakeView({ _savedState: { hl: saved, focusChain: 1, hidden: false } })
  v.closeDetail()
  assert.equal(v.sel, null, '详情已关')
  assert.equal(v.calls.hide, 1)
  assert.equal(v.calls.recompute, 1, '必须重算（重算里会重渲染横幅与脉络按钮）')
  assert.equal(v.hl, saved, '恢复的是暂存的消息级命中，不是 manual 预览')
  assert.equal(v._focusChain, 1, '聚焦的脉络也一并恢复')
  assert.equal(v._savedState, null, '暂存用掉即清')
  assert.equal(v.calls.clear, 0, '有暂存时不该清高亮')
  assert.equal(v.calls.render, 1, '最后仍要重绘一帧')
})

test('closeDetail：没有暂存（裸单击预览）→ 真正清掉高亮并恢复相机', () => {
  const v = fakeView({ _savedState: null, _preFocusCam: { x: 1, y: 2, scale: 3 } })
  v.closeDetail()
  assert.equal(v.calls.clear, 1, '无暂存 → clearHighlight')
  assert.equal(v.calls.anim, 1, '恢复聚焦前相机')
  assert.equal(v.calls.recompute, 0)
  assert.equal(v.calls.render, 1)
})

test('closeDetail：非 manual 态（点空白但没预览）不碰高亮', () => {
  const v = fakeView({ hl: { mode: 'hit', targets: ['n_a'] } })
  v.closeDetail()
  assert.equal(v.calls.clear, 0)
  assert.equal(v.calls.recompute, 0)
  assert.equal(v.calls.render, 1)
})

test('_isHitLikeHl：只有 hit/picked/simulate 是命中态；search/manual 走混合边路径', () => {
  const v = fakeView()
  for (const mode of ['hit', 'picked', 'simulate']) assert.equal(v._isHitLikeHl({ mode }), true, mode)
  for (const mode of ['search', 'manual', undefined]) assert.equal(v._isHitLikeHl({ mode }), false, String(mode))
  assert.equal(v._isHitLikeHl(null), false)
  // search 也带空 stackOnly——不能再靠它判命中态（那会把搜索结果误换成 user 来路闭包）
  assert.equal(v._isHitLikeHl({ mode: 'search', stackOnly: new Set() }), false)
})

test('labelShape：描述省略只由缩放决定（高亮与非高亮同一缩放必须一致）', () => {
  const shape = (r) => ({ ...U.labelShape(r) })
  assert.deepEqual(shape(0.5), { chars: 6, lines: 1 })
  assert.deepEqual(shape(1.0), { chars: 9, lines: 2 })
  assert.deepEqual(shape(2.0), { chars: 17, lines: 3 })
  assert.deepEqual(shape(3.0), { chars: 20, lines: 3 })
  // labelShape 只有一个入参（ratio）——"高亮多一档"这种分支不许再回来
  assert.equal(U.labelShape.length, 1, 'labelShape 不能带"是否高亮"参数：同一缩放必须同一截断')
  // 单调：放大只会更全，不会更少
  let prev = 0
  for (const r of [0.1, 0.5, 0.9, 1.3, 2, 3, 5]) {
    const c = shape(r).chars
    assert.ok(c >= prev, `ratio=${r} 的字数不该比更小时少`)
    prev = c
  }
})

test('回归守卫：render() 里 labelShape 只传 ratio（高亮不得改变描述省略）', () => {
  const src = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n')   // 工作树可能是 CRLF（编辑器的行尾），按 LF 切
  const start = src.indexOf('    render() {')
  const end = src.indexOf('\n    }\n', start)
  const code = src.slice(start, end)
    .split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n')
  assert.ok(code.includes('labelShape(ratio)'), 'render() 应以 labelShape(ratio) 取标签档位')
  assert.equal(/labelShape\(ratio\s*,/.test(code), false,
    'render() 里 labelShape 多传了参数——高亮状态会让描述省略与非高亮不一致')
})

// ── 标签绘制：底色档位与"不许描边光晕"（2026-10 性能修正） ──────────────────
function fakeCtx(calls) {
  return {
    measureText: (t) => ({ width: String(t).length * 12 }),
    beginPath: () => calls.push('beginPath'),
    roundRect: () => calls.push('roundRect'),
    fillRect: () => calls.push('fillRect'),
    fill: () => calls.push('fill'),
    fillText: () => calls.push('fillText'),
    strokeText: () => calls.push('strokeText'),
  }
}

test('drawLabel：底色按档位只画一次圆角矩形，且绝不用描边光晕', () => {
  const calls = []
  const ctx = fakeCtx(calls)
  const boxes = () => calls.filter((c) => c === 'roundRect' || c === 'fillRect').length
  // 普通标签（0）：完全不画底——与加光晕之前的表现一致
  U.drawLabel(ctx, '这是一条比较长的知识点描述文本', 0, 0, 1, 9, 0, 12, 2, 1)
  assert.equal(boxes(), 0, '普通标签不画底')
  assert.ok(calls.filter((c) => c === 'fillText').length >= 1, '文字照画')
  // 高亮标签（0.5）：半透明底，一次
  calls.length = 0
  U.drawLabel(ctx, '高亮知识点描述', 0, 0, 1, 9, 0.5, 12, 2, 1)
  assert.equal(boxes(), 1, '底色只画一次（不是逐行描边）')
  // 悬停 / 选中（0.88）：白 pill，一次
  calls.length = 0
  U.drawLabel(ctx, '悬停知识点', 0, 0, 1, 9, 0.88, 12, 3, 1)
  assert.equal(boxes(), 1)
  // 三种档位下都不许出现 strokeText
  assert.equal(calls.filter((c) => c === 'strokeText').length, 0)
})

test('回归守卫：graph-view.js 里不许出现 .strokeText( 调用（逐帧描字形 = 卡顿源）', () => {
  const src = fs.readFileSync(SRC, 'utf8')
  const code = src.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n')
  assert.equal(/\.strokeText\s*\(/.test(code), false,
    'strokeText 描边字形是 canvas 最贵的操作之一；标签底请用 drawLabel 的 bgAlpha（一次圆角矩形）')
})

test('命中标识环：图例色取自 COLORS（不许写死），图例只列两条', () => {
  // 用户报过"recent 标识和图例颜色对不上"：一半是渲染漏读 COLORS（隐藏态误用 pathAccent），
  // 一半是图例硬编码色值会和渲染漂移。这条测试把两条路都堵住；同时钉住图例的条目数
  //（2026-10 用户定调：那两层术语没必要占图例位置 → 只留 路径起点 / 引用到的知识点 两条）。
  const C = SANDBOX.CoReadGraphView.COLORS
  const keys = ['pathAccent', 'rootMark', 'recentMark']
  for (const k of keys) assert.ok(C && C[k], `COLORS.${k} 未导出/缺失`)
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const d = U.colorDist(C[keys[i]], C[keys[j]])
      assert.ok(d >= 25, `${keys[i]}(${C[keys[i]]}) 与 ${keys[j]}(${C[keys[j]]}) 色距 ${d.toFixed(0)} 过近，图上分不出来`)
    }
  }
  const src = fs.readFileSync(SRC, 'utf8')
  const at = src.indexOf('class="gv-lg-title">命中高亮')
  assert.ok(at > 0, '找不到图例块')
  const block = src.slice(at, at + 1200)
  const ringLines = block.split('\n').filter((l) => l.includes('class="ring'))
  assert.equal(ringLines.length, 2, `图例应只列两条，实际 ${ringLines.length} 条`)
  for (const l of ringLines) {
    assert.ok(l.includes('COLORS.'), `图例环色没取自 COLORS：${l.trim().slice(0, 70)}`)
    assert.equal(/#[0-9a-fA-F]{6}/.test(l), false, `图例环色硬编码了十六进制：${l.trim().slice(0, 70)}`)
  }
  // 图例文案里不许再出现那两个术语（用户明确要求在图例中去掉）
  for (const term of ['本场已挂', '来路']) {
    assert.equal(block.includes(term), false, `图例里不该再出现「${term}」`)
  }
})

test('回归守卫：recent 环满不透明（不许把脉冲的淡出套到常驻环上）', () => {
  const src = fs.readFileSync(SRC, 'utf8')
  const at = src.indexOf('if (isRecent) {')
  assert.ok(at > 0, '找不到 recent 环绘制块')
  const block = src.slice(at, at + 900)
  assert.ok(/ctx\.globalAlpha = alpha\b/.test(block), 'recent 常驻环必须满不透明')
  assert.equal(/ctx\.globalAlpha = alpha \* \(0\.45/.test(block), false,
    '常驻环不许再乘 0.45 之类的淡出系数——图上那圈会发灰，与图例实心色对不上')
  assert.ok(block.includes('COLORS.recentMark'), 'recent 环必须用 recentMark')
})

// ── 书名归一：微读顶栏把章节拼在书名后，而且分隔宽度不固定（2026-11 修「同书两色」）──
// 症状（用户报）：会意图里《大国大城》的节点出现两种颜色。根因不是取色算法，是**书名没归成一本**：
// 顶栏那一串对多数书是「书名  章节」（两个空格），对这本是「书名 1 欧洲正经历大考」（一个空格+章节号），
// 旧规则只切两个空格的，于是同一本书按章节碎成几本"书"，各自分到一个调色板色。
test('bookName：顶栏「书名＋章节」后缀要切掉——宽窄两种分隔写法都认', () => {
  // 两个空格（用户书库里的多数书）
  assert.equal(U.bookName('学做工  制度形式'), '学做工')
  assert.equal(U.bookName('静静的顿河：全三册（…改变）  六十五'), '静静的顿河：全三册（…改变）')
  assert.equal(U.bookName('中国特色社会主义保障制度论纲  第1章'), '中国特色社会主义保障制度论纲')
  // 一个空格 + 章节号（《大国大城》这一种；旧规则切不掉）
  assert.equal(U.bookName('大国大城：当代中国的统一、发展与平衡 1 欧洲正经历大考'), '大国大城：当代中国的统一、发展与平衡')
  assert.equal(U.bookName('大国大城：当代中国的统一、发展与平衡 3 大国的难题'), '大国大城：当代中国的统一、发展与平衡')
  // 真书名原样保留：含空格、含数字、书名号、英文长标题
  assert.equal(U.bookName('列宁：怎么办？'), '列宁：怎么办？')
  assert.equal(U.bookName('国家与革命'), '国家与革命')
  assert.equal(U.bookName('1984'), '1984')
  assert.equal(
    U.bookName('Theories of German Fascism: On the Collection of Essays War and Warrior, edited by Ernst Junger.  第1章'),
    'Theories of German Fascism: On the Collection of Essays War and Warrior, edited by Ernst Junger.')
})

test('回归守卫：同一本书的多种章节写法只拿一种颜色（《大国大城》两色）', () => {
  const raw = [
    '大国大城：当代中国的统一、发展与平衡 1 欧洲正经历大考',
    '大国大城：当代中国的统一、发展与平衡 3 大国的难题',
    '大国大城：当代中国的统一、发展与平衡 4 发展中大国的困境与机遇',
    '大国大城：当代中国的统一、发展与平衡 5 统一市场符合公共利益',
    '学做工  制度形式',
  ]
  const colors = U.assignBookColors(raw.map((r) => U.bookName(r)))
  const cities = raw.slice(0, 4).map((r) => colors.get(U.bookName(r)))
  assert.equal(new Set(cities).size, 1, '《大国大城》四个章节写法必须同色（就是这条曾拿到两种颜色）')
  assert.equal(colors.size, 2, '整张图只有两本书：大国大城 + 学做工')
  assert.notEqual(cities[0], colors.get('学做工'), '两本书必须拿到不同颜色')
})

// ── 本地 PDF 文件名噪声（2026-12 修「《置身事内》被拆成三个星系」）──
// 图谱里同一本书存了三种 book 写法：微读长标题、带下载站尾巴的完整文件名、以及「置身事内.pdf」。
// bookName 负责清掉扩展名/下载站尾巴；短名与长名（副标题）之间再由 bookGroups 归成一组。
const ZSSN_FULL = '置身事内 中国政府与经济发展【复旦经院“毕业课”解读经济生活背后的政府角色。罗永浩、刘格菘、张军、周黎安、王烁联袂推荐】'
const ZSSN_PDF = ZSSN_FULL + ' -- 兰小欢 -- 上海人民出版社 -- 1bbf227e5c7b9621d4474c412fc3d82f -- Anna’s Archive.pdf'

test('bookName：本地 PDF 扩展名与下载站文件名尾巴要清掉，真书名不动', () => {
  assert.equal(U.bookName('置身事内.pdf'), '置身事内')
  assert.equal(U.bookName(ZSSN_PDF), ZSSN_FULL)
  assert.equal(U.bookName(ZSSN_FULL), ZSSN_FULL)
  assert.equal(U.bookName('芬克《拉康精神分析临床导论》.pdf'), '芬克《拉康精神分析临床导论》')
  assert.equal(U.bookName('国家与革命'), '国家与革命', '书名里本来有的「与国家」不能被当成尾巴砍掉')
  assert.equal(U.bookName('列宁：怎么办？'), '列宁：怎么办？')
})

test('bookGroups：同一本书的短名/长名合成一组；前缀相同的不同书不误并', () => {
  const map = U.bookGroups([
    ZSSN_PDF, ZSSN_FULL, '置身事内.pdf',
    '列宁：怎么办？', '列宁：国家与革命',
    '静静的顿河：全三册（…改变）  六十五', '静静的顿河',
  ])
  // 组名取组内最短的名字：三份《置身事内》都归到「置身事内」
  assert.equal(map.get(U.bookName(ZSSN_PDF)), '置身事内')
  assert.equal(map.get(U.bookName(ZSSN_FULL)), '置身事内')
  assert.equal(map.get('置身事内'), '置身事内')
  // 真不同的两本书：既不能互相合并，也不能被短名吸走
  assert.equal(map.get('列宁：怎么办？'), '列宁：怎么办？')
  assert.equal(map.get('列宁：国家与革命'), '列宁：国家与革命')
  assert.notEqual(map.get('列宁：怎么办？'), map.get('列宁：国家与革命'))
  // 只差一个副标题（冒号分隔）的两本《静静的顿河》写法归成一本，显示短名
  assert.equal(map.get('静静的顿河：全三册（…改变）'), '静静的顿河')
  assert.equal(map.get('静静的顿河'), '静静的顿河')
  // 空书名不参与归组
  assert.equal(U.bookGroups(['', '  ']).size, 0)
})

// ── 书的稳定身份：bookId 优先，书名只是兜底（2026-12 根治「同名不同写法裂成几个星系」）──
test('resolveBookGroups：同一个 bookId 书名完全不同也归一家（改名/元数据变化不再裂星系）', () => {
  const r = U.resolveBookGroups([
    { id: 'rd_abc123', title: '置身事内.pdf' },
    { id: 'rd_abc123', title: '置身事内 中国政府与经济发展【…】' },
    { id: 'rd_abc123', title: '完全不同的旧文件名' },
  ])
  assert.equal(new Set(r.map((x) => x.key)).size, 1, '同一个 bookId 只能有一个星系键')
  assert.equal(r[0].key, 'id:rd_abc123')
  assert.equal(r[0].name, '置身事内', '显示名仍取组内最短书名')
})

test('resolveBookGroups：不同 bookId 书名再像也绝不并（同名两本书各归各的星系）', () => {
  const r = U.resolveBookGroups([
    { id: 'rd_aaa', title: '同名书' },
    { id: 'rd_bbb', title: '同名书' },
  ])
  assert.equal(r[0].key, 'id:rd_aaa')
  assert.equal(r[1].key, 'id:rd_bbb')
  assert.notEqual(r[0].key, r[1].key, '书号不同就是两本书，不能因为同名并成一个星系')
})

test('resolveBookGroups：老节点没有 bookId → 按书名归并进有 bookId 的组；不能当桥把两本不同的书并起来', () => {
  const r = U.resolveBookGroups([
    { id: 'rd_dfa5879e164a95a6c160110762d049ec7cecf3b33bd6f43d2f97d904a90abb78', title: ZSSN_FULL },
    { id: '', title: '置身事内.pdf' },
    { id: '', title: ZSSN_PDF },
  ])
  assert.equal(r[0].key, 'id:rd_dfa5879e164a95a6c160110762d049ec7cecf3b33bd6f43d2f97d904a90abb78')
  assert.equal(r[1].key, r[0].key, '老节点「置身事内.pdf」要并进同一本')
  assert.equal(r[2].key, r[0].key, '老节点长文件名写法也要并进同一本')
  assert.equal(r[1].name, '置身事内')
  // 一个没有 bookId 的相似书名，夹在两本不同 bookId 之间：不许把两本书并成一本
  const amb = U.resolveBookGroups([
    { id: 'rd_a', title: '同名书' },
    { id: '', title: '同名书' },
    { id: 'rd_b', title: '同名书' },
  ])
  assert.notEqual(amb[0].key, amb[2].key, '书名相似的老节点不能当桥合并两个不同书号')
})

test('resolveBookGroups：微信读书 k 会话后缀不计入书号；空项归入未归书', () => {
  const r = U.resolveBookGroups([
    { id: '480328505d095c4808beaf4ka5b325d0225a5bfc9e0772d', title: '大国大城：当代中国的统一、发展与平衡 1 欧洲正经历大考' },
    { id: '480328505d095c4808beaf4', title: '大国大城：当代中国的统一、发展与平衡 3 大国的难题' },
    { id: '', title: '' },
  ])
  assert.equal(r[0].key, 'id:480328505d095c4808beaf4')
  assert.equal(r[1].key, r[0].key)
  assert.equal(r[2].key, '')
  assert.equal(r[2].name, '')
})
