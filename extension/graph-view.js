/**
 * 会意图拓扑视图（AI-020）
 *
 * Obsidian 式话题拓扑图：节点 = 知识点（point），边 = 用户问题意识轨迹（有向，
 * kind = user 用户引用 / derived 对话衍生）。对应 topic-library-design.md §5 会意图。
 *
 * 两种状态：
 * - 观察态（一般情况）：浏览整张拓扑图——滚轮缩放、拖拽空白平移、拖节点微调布局、
 *   悬停高亮邻接子图、点选节点看详情（point / 相关说法 / 节点讨论 / 元信息）、
 *   搜索定位（point / aliases / 讨论问题）、图例（边种类、root、recent）。
 * - 命中态（对话命中，2026-10-27 用户定调，画法见 computeExactSet）：SSE graph-hit →
 *   **只亮清单里的这些节点，不展开上游**。清单永远是"**当前这一轮真读过、交了料**"的那几个：
 *     · 这一轮：agent 的命题递归判完才发（判「用不上」的、交付被拒的都不在里面）；
 *     · 回答结束后 / 刷新 / 切书回来：/stack-hits 返回的 `used`（agent 记在最近一轮 user
 *       条目上）。**不用累积的 cites** —— 那会把前面几轮的引用一起堆上来（实测一轮用 2 个、
 *       累积 5 个）。老栈没有 used 时才退回 cites 兜底。
 *   以前的口径是"一场讨论取一次 user 闭包"（种子沿 user 入边反向递归取全部上游）——那时旧路径
 *   L3 把整条来路全量注入，闭包 ≈ 模型真拿到的东西；换成新路径后它只按派题读几个节点，实测
 *   一轮命中 3 个、真读 2 个而闭包 36 个，图上亮的和实际用的差一个数量级（用户定：改掉）。
 *   图例只列两条：路径起点（无入边，manual 路径预览仍会画）/ 引用到的知识点。
 *   高亮分档（只画强边会让节点变成无线孤点，图失去结构）：清单内部的边分"强（user 边，accent）
 *   / 弱（其余，按边色画满）"两档，只有一端在清单里的边半亮，两端都不在的边压暗但保留可见。
 *   标识环：清单里的节点画引用环（r+3 深蓝 3px 满不透明；2026-12 起不再画外扩脉冲）；没有上游节点、
 *   也不再有"路径起点"环（roots 恒空）。
 *   多脉络（「全部 / 脉络 N」）只剩单击预览的路径模式还生成；命中态没有路径可分，不出现。
 *   搜索与单击预览仍走混合边路径（"浏览这张网"语义，不是"这一轮用了什么"）。
 *   2026-12 用户定：命中**不再边命中边弹出/渐隐**——onHit 只把这一轮的通知攒成并集，
 *   回答结束时侧栏调 finishTurnHits() 一次亮出全部节点；停 2.5 秒后渐隐关闭（用户动手则取消自动关）。
 *   曾经废弃的口径：① user＋derived 混合全祖先路径并集（图 46 节点 / L3 实际 8 节点，误导）；
 *   ② 把"本轮命中"与"本场已挂"画成两层两色（同一场讨论被拆成两类，用户看不懂）；
 *   ③ 种子取 user 闭包（新路径下闭包远大于实际读到的节点，2026-10-27 废弃）。
 *
 * 数据：GET {receiver}/graph[?demo=1]（receiver 转发 agent/data/knowledge-graph.json；
 * ?demo=1 载入演示拓扑，真实图为空时可预览交互与命中高亮）。
 * 协议：SSE message 事件 role='graph-hit' → { hits: [nodeId...], cites?: [...], reason? }。
 *   hits 是要亮的那批节点（客户端不再自己扩路径）；cites 是其中属于引用命中的（自由模式窗体用）。
 *
 * 无依赖、无构建：普通 <script> 加载，挂 window.CoReadGraphView。
 * 物理：自写力导向布局（斥力 + 弹簧 + 重心 + 阻尼 + 冷却），节点量级 <200，O(n²) 足够。
 * 常驻弹性（AI-024）：物理循环不停止——静止时近乎不动（静止摩擦 + 碰撞死区），
 * 拖拽/扰动时整图弹性联动；运动期四类碰撞（圆-圆/标签-标签/圆-标签）自动弹开。
 */

(function (global) {
  'use strict'

  // ── 常量 ────────────────────────────────────────────────────────────────
  const REPULSION = 22000      // 斥力系数（f = REP / d²）AI-038：提高 → 节点间距更大，缩放不易碰撞
  const SPRING = 0.018         // 弹簧系数（沿边）
  const REST_LEN = 200        // 边静止长度（世界单位）AI-038：拉长 → 相连节点更松，内部留白更大
  const GRAVITY = 0.004       // 重心引力系数 AI-038：调低 → 向心聚拢更弱，整体更铺开
  const DAMPING = 0.85        // 速度阻尼
  const MAX_SPEED = 13        // 速度上限
  const TICKS = 420           // 物理迭代上限（每帧 2 子步 → 约 3.5s 收敛）
  // 「本轮回答已结束、cites 还没落栈」的宽限窗口（2026-11）：回答落库到 cites 进栈之间
  // 隔着 agent 收口写盘 + receiver 的 3 秒轮询，这段时间 /stack-hits 仍是空的。
  // 取 6s = 3s 轮询 + 3s 余量：窗口内空结果一律当"没有更新"，不清命中高亮（见 applyStackHits）。
  const STACK_LAG_GRACE_MS = 6000
  // 回答结束自动亮出会意图后的停留时长（2026-12 用户定：要渐隐，但别闪一下马上消失——
  // 攒到回答结束一次性全部亮出后停 2.5 秒，再 0.7 秒淡出；用户动手操作则取消自动关闭）。
  const HIT_DWELL_MS = 2500
  const SETTLE_E = 0.004      // 收敛阈值（平均动能）
  const FRICTION_V = 3.0      // 静止摩擦速度阈值（世界单位/步）：低于此速度额外耗散
  const FRICTION_K = 0.45     // 静止摩擦系数：低速每步再乘 0.45，静止时安静不发飘
  const COLLIDE_PAD = 1.0     // 碰撞死区（屏幕 px）：重叠小于此值不推，静止不发飘（亚像素重叠不可见）
  const LABEL_MIN_SCALE = 0.5  // 标签可见/参与碰撞的最低缩放：低于此值不画标签，也不做标签碰撞（防缩小后乱碰）
  // 标签字号档位（2026-10）：**渲染与碰撞盒子共用同一套**（原来两处各写一份嵌套三元，
  // 改一处忘一处就会"画的盒子"与"避让的盒子"不一致）。索引 = 缩放档，值 = 每行字数 / 行数。
  // 高亮节点只比同级**多一档**，不再恒定 13 字 3 行（用户反馈：高亮标签不随视野缩放）。
  const LABEL_CHARS = [6, 9, 13, 17, 20]
  const LABEL_LINES = [1, 2, 3, 3, 3]
  const LABEL_TIER_MAX = LABEL_CHARS.length - 1
  // 文字从 0.5 倍的一行短句开始，随后在 0.8、1.2、1.7、2.6 倍逐级展开。
  function labelRatio(scale) {
    return scale / (LABEL_MIN_SCALE * 2)
  }
  function labelTier(ratio) {
    return ratio < 0.8 ? 0 : ratio < 1.2 ? 1 : ratio < 1.7 ? 2 : ratio < 2.6 ? 3 : 4
  }
  // 某节点标签的字数/行数：**只看缩放**（2026-10 用户定调：高亮状态下的省略逻辑必须与
  // 非高亮一致——同一缩放、同一截断。高亮与否只体现在圆环/亮度上，不再影响标签长度）。
  // 唯一的例外是悬停/选中：那是"用户点开这一个看"的临时聚焦，不是缩放分级。
  function labelShape(ratio) {
    const t = labelTier(ratio)
    return { chars: LABEL_CHARS[t], lines: LABEL_LINES[t] }
  }
  function labelFontSize(scale) {
    return clamp(Math.round(11 * scale), 11, 24)
  }
  function labelFont(px) {
    return px + 'px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif'
  }
  // 合并挡住当前位置的区间，返回两侧较近的空位。
  function nearestFree(position, intervals) {
    if (!intervals.some(([left, right]) => left < position && position < right)) return position
    intervals.sort((a, b) => a[0] - b[0])
    let left = -Infinity, right = -Infinity
    for (const [start, end] of intervals) {
      if (start >= right) {
        if (left < position && position < right) break
        left = start
      }
      right = Math.max(right, end)
    }
    return position - left <= right - position ? left : right
  }
  const LABEL_SHAPE_FULL = { chars: LABEL_CHARS[LABEL_TIER_MAX], lines: LABEL_LINES[LABEL_TIER_MAX] }
  // 标签底色档（2026-10 性能修正）：**不许再用 strokeText 光晕**——描边字形是 canvas 里最贵的
  // 操作之一，104 个节点每帧描一遍直接把帧率打下去（用户反馈"进图就卡"）。改成一次性圆角矩形：
  //   普通标签 0（不画底，和加光晕之前一样）／高亮标签 0.5（半透明，不是原来那块不透明白板）
  //   ／悬停·选中 0.88（真正的聚焦 pill）。
  const LABEL_BG_PLAIN = 0
  const LABEL_BG_HIT = 0.5
  const LABEL_BG_FOCUS = 0.88
  // 标签屏幕剔除边距（px）：屏幕外的标签既看不见、也不该参与推挤 —— 直接不进盒子、不画字。
  const LABEL_CULL_PAD = 140
  // 多链自动轮播最多播几条（2026-10）：合并口径下链数常到 4~6，逐条播完十几秒太久。
  const CAROUSEL_MAX_CHAINS = 3
  // 路径起点虚线环最多画几个（2026-10）：合并口径下一场讨论的闭包可能有十几个无入边的起点
  //（实测 29 节点里 18 个），全画上是噪声、反而看不出结构；超过就不画这条标识。
  const ROOT_MARK_MAX = 8
  // 性能日志（opt-in）：localStorage.coreadGvPerf = '1' → 每 120 帧打印物理/避让/渲染各占多少 ms。
  let PERF_ON = false
  try { PERF_ON = typeof localStorage !== 'undefined' && localStorage.getItem('coreadGvPerf') === '1' } catch { /* 隐私模式等 */ }
  const perf = { phys: 0, sep: 0, render: 0, frames: 0 }
  const MAX_PUSH = 30         // 单对单帧最大推开量（世界单位）：AI-038 略增，缩放时弹开更利落
  const MAX_STEP = 9          // 单节点每帧最大位移预算（世界单位）：AI-038 略增，去重叠更敏捷
  const EDGE_CURVE = 0.16    // 曲边幅度系数（AI-034，占边长比例）：折返/互向边自动弯向相反侧
  const EDGE_CURVE_MAX = 200 // 曲边最大弯高（px）：超长边封顶，防弯过头甚至打结
  const ANG_MIN = 0.55       // 入射/出射边最小夹角（rad≈31.5°）：近 0=重合/折返，直接掰开（AI-037）
  const ANG_GAIN = 4.0       // 角分辨率力增益：缺角(rad)→速度增量
  const ANG_PUSH_MAX = 1.0   // 单边单帧速度增量上限：防瞬时甩飞，温和收敛


  const COLORS = {
    edgeUser: '#6d72e8',
    edgeDerived: '#8a92a6',
    nodeDefault: '#7c8b9d',
    pathAccent: '#5b5fe8',
    rootMark: '#9aa3f2',
    recentMark: '#3f45cd',
    nodeStroke: 'rgba(255,255,255,0.92)',
  }
  // 12 色高区分度调色板（AI-028）：红/橙/琥珀/黄绿/绿/青/玫红/蓝/青绿/靛/紫/粉，
  // 无同色系重影（旧版两个几乎相同的靛蓝 #6d72e8/#6366f1，RGB 距仅 18）；最接近的相邻对
  // 橙/琥珀 ≈45，远好于旧问题；配合贪心 + 交换优化，同图内书数 ≤6 时两两色距 ≥~100。
  // 色序刻意把 teal 放在 index 8：当前主书「静静的顿河」哈希落点即原色，贪心分配时主书保持稳定。
  const PALETTE = [
    '#ef4444', '#f97316', '#f59e0b', '#84cc16', '#22c55e', '#06b6d4',
    '#be185d', '#3b82f6', '#14b8a6', '#6366f1', '#a855f7', '#ec4899',
  ]
  
  // ── 纯工具（挂在 utils 上，node 下可单测） ─────────────────────────────
  function hashStr(s) {
    let h = 0
    const str = String(s || '')
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0
    return Math.abs(h)
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v }

  // 拓扑排序（Kahn，子图）。边方向 = 引用方向（from 在前，to 在后），root 自然排最前。
  // 出现环时降级为按 id 稳定序，保证不挂（与 agent contextOf 同策略）。
  function topoSort(ids, edges) {
    const idSet = new Set(ids)
    const adj = new Map()
    const indeg = new Map()
    for (const id of ids) { adj.set(id, []); indeg.set(id, 0) }
    for (const e of edges) {
      if (!idSet.has(e.from) || !idSet.has(e.to)) continue
      adj.get(e.from).push(e.to)
      indeg.set(e.to, indeg.get(e.to) + 1)
    }
    const queue = [...ids].filter((id) => indeg.get(id) === 0)
    const order = []
    while (queue.length) {
      const cur = queue.shift()
      order.push(cur)
      for (const nxt of adj.get(cur)) {
        indeg.set(nxt, indeg.get(nxt) - 1)
        if (indeg.get(nxt) === 0) queue.push(nxt)
      }
    }
    return order.length === ids.length ? order : [...ids].sort()
  }

  /**
   * root→recent 路径并集（与 agent/lib/knowledge-graph.js contextOf 同规则）：
   * 目标节点沿入边反向收集所有可达祖先（含自身），多目标并集去重，按拓扑序输出。
   * @param {Array<string>} [kinds] 只走的边 kind（如 ['user']）；省略 = 全部 kind
   *   （混合边口径留给搜索 / 单击预览——它们是"浏览这张网"的语义，不是"AI 拿到了什么"）
   * @returns {{ordered: string[], roots: string[], recent: string[], pathEdges: Array}}
   *   ordered：拓扑序节点 id；roots：其中无入边的节点（最早追的知识点）；
   *   recent：目标节点（当前讨论所在节点）；pathEdges：两端都在路径上的边。
   */
  function computePath(nodes, edges, targetIds, kinds) {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const targets = (Array.isArray(targetIds) ? targetIds : [targetIds])
      .map((id) => String(id || '').trim())
      .filter((id) => id && byId.has(id))
    if (!targets.length) return { ordered: [], roots: [], recent: [], pathEdges: [] }
    const allow = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null

    const seen = new Set(targets)
    const stack = [...targets]
    while (stack.length) {
      const cur = stack.pop()
      for (const e of edges) {
        if (e.to !== cur || seen.has(e.from) || !byId.has(e.from)) continue
        if (allow && !allow.has(e.kind)) continue
        seen.add(e.from)
        stack.push(e.from)
      }
    }
    const ordered = topoSort([...seen], edges)
    const roots = ordered.filter((id) => !edges.some((e) => e.to === id && seen.has(e.from)))
    const pathEdges = edges.filter((e) => seen.has(e.from) && seen.has(e.to))
    return { ordered, roots, recent: targets, pathEdges }
  }

  // 按"链"分组（2026-09 用户定调）：链 = 一个目标节点的 root→recent 路径；
  // 路径节点集有交集的合并为同一条链（一个目标在另一目标的路径上、或共享
  // root/中间节点），互不相交的各自成链。返回
  // [{ hits: [目标节点 id...], nodes: [链上全部节点 id，拓扑序], pathEdges: [链内边] }]
  // 2026-10-27：命中态不再展开上游、也不再分链，这个函数只剩单击预览（manual）在用，
  // 传的是混合边路径（不传 kinds）。
  function computeChains(nodes, edges, targetIds, kinds) {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const targets = (Array.isArray(targetIds) ? targetIds : [targetIds])
      .map((id) => String(id || '').trim())
      .filter((id) => id && byId.has(id))
    const chains = []
    for (const t of targets) {
      const path = computePath(nodes, edges, [t], kinds)
      const pathSet = new Set(path.ordered)
      const overlap = chains.filter((c) => c.nodes.some((id) => pathSet.has(id)))
      if (!overlap.length) {
        chains.push({ hits: [t], nodes: path.ordered.slice(), pathEdges: path.pathEdges.slice() })
        continue
      }
      const c = overlap[0]
      c.hits.push(t)
      c.nodes = topoSort([...new Set([...c.nodes, ...path.ordered])], edges)
      for (const o of overlap.slice(1)) {
        c.hits.push(...o.hits)
        c.nodes = topoSort([...new Set([...c.nodes, ...o.nodes])], edges)
        chains.splice(chains.indexOf(o), 1)
      }
      c.pathEdges = edges.filter((e) => c.nodes.includes(e.from) && c.nodes.includes(e.to))
    }
    return chains
  }

  // 命中高亮（2026-10-27 用户定调，最终口径）：**只亮给定节点，不再展开上游**。
  //
  // 为什么改：旧口径是"一场讨论取一次闭包"——种子沿 user 入边反向递归取全部上游，
  // 图上亮的是"**这场讨论若收口成一个节点，那个节点的 L3 来路闭包**"。那时旧路径 L3 把整条
  // 来路全量注入，闭包 ≈ 模型真拿到的东西，所以画出来不失真。换成新路径（命题递归）之后，
  // 它只按派题读几个节点——实测 2026-10-27 16:13 那轮命中 3 个、真读到 2 个，闭包却有
  // 36 个节点（全图 230 个），图上亮的和实际用的差了一个数量级。用户定：
  // **图只回答"这一轮用了哪些旧知识点"**，于是命中态直接画给它的这份清单。
  //
  // 返回形状与 computePath 兼容（setHighlight / render 只认这几个字段）：
  //   ordered   = 这批节点（拓扑序）
  //   recent    = 全部（它们都是"被用到的"，不再分"引用 / 上游"两类圈）
  //   roots     = 空（没有"路径起点"这个概念了，不画虚线起点环）
  //   pathEdges = 这批节点之间的 user 边（强调档）；weakEdges = 其间其余边
  //（只画强边会让节点变成"没有线的孤点"，2026-10 的教训）
  function computeExactSet(nodes, edges, seedIds) {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const ids = new Set((Array.isArray(seedIds) ? seedIds : [seedIds])
      .map((id) => String(id || '').trim())
      .filter((id) => id && byId.has(id)))
    if (!ids.size) return { ordered: [], roots: [], recent: [], pathEdges: [], weakEdges: [], ids }
    const ordered = topoSort([...ids], edges)
    const pathEdges = edges.filter((e) => e.kind === 'user' && ids.has(e.from) && ids.has(e.to))
    const strongSet = new Set(pathEdges)
    const weakEdges = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && !strongSet.has(e))
    return { ordered, roots: [], recent: [...ids], pathEdges, weakEdges, ids }
  }

  // 单链隔离的激活集（纯函数，2026-10）：多链命中时"只看第 N 条"用。
  // strong = 链内的 user 边（accent）；weak = 链内其余边（保证节点不是无线孤点）。
  // roots / recent 也必须按链过滤：否则别的脉络的节点照样画虚线环与脉冲环
  //（2026-10 用户反馈"观察某条脉络时其它节点也高亮"就是这么来的）。
  function chainActiveSet(edges, chain, roots, recent) {
    const ids = new Set(chain ? chain.nodes : [])
    const strong = new Set(edges.filter((e) => e.kind === 'user' && ids.has(e.from) && ids.has(e.to)))
    const weak = new Set(edges.filter((e) => ids.has(e.from) && ids.has(e.to) && !strong.has(e)))
    return {
      ids, strong, weak,
      roots: (roots || []).filter((id) => ids.has(id)),
      recent: (recent || []).filter((id) => ids.has(id)),
    }
  }

  // 书名归一（AI-025；2026-11 修「同一本书两种颜色」）。
  // 图里的 book 字段就是**微信读书顶栏那一串**：书名后面直接跟着章节，而那个分隔
  // **宽度不固定**——同一个人的书库里三种都有：
  //   「静静的顿河…  六」「学做工  制度形式」「中国特色社会主义保障制度论纲  第1章」→ 两个空格
  //   「大国大城：当代中国的统一、发展与平衡 1 欧洲正经历大考」        → **一个空格 + 章节号**
  // 原先只按「两个及以上空格」切，于是《大国大城》按章节碎成好几本"书"，同一本书的节点
  // 拿到两种调色板色（实测第 1 章 #3b82f6 / 第 4 章 #ec4899）——用户看到的就是"一本书两种颜色"。
  // 三条规则从窄到宽依次切：能少切就少切（切错会误伤真书名里本来就有的空格）。
  // 2026-12：本地 PDF 还会把文件名原样报成书名：文件扩展名（.pdf/.epub）、
  // 「-- 作者 -- 出版社 -- 16 位以上哈希 -- Anna's Archive」这类下载站尾巴都不属于书名，
  // 先去掉；同一本书的短名/长名再交给 bookGroups() 合成一个星系。
  function bookName(bookTitle) {
    return String(bookTitle || '').trim()
      .replace(/\s+\d+(?:\.\d+)?\s+\S.*$/, '')   // 「 1 欧洲正经历大考」：空格+纯数字章节号+空格+章节名
      .replace(/\s+第\s*\d+\s*[章节回].*$/, '')  // 「  第1章」
      .replace(/\s{2,}.*$/, '')                  // 「  六」「  制度形式」：没有数字的章节名
      .replace(/\s+--\s+.*?\s+--\s+[0-9a-f]{16,}\b.*$/i, '')  // 「-- 作者 -- 出版社 -- 哈希 -- Anna’s Archive」文件名尾巴
      .replace(/\.(pdf|epub|mobi|azw3?)$/i, '')                    // 本地文件名扩展名
      .trim()
  }
  // 同一本书的短名/长名认成一家人（只在画图侧用，不改写原始数据）：
  // 微读元数据书名常带副标题/推荐语（「置身事内 中国政府与经济发展【…】」），本地 PDF
  // 元数据取不到时回落文件名（「置身事内.pdf」→「置身事内」）。两者是前缀关系，截断处是
  // 空格/冒号/括号/破折号等分隔符 → 同一本书；「列宁：怎么办？」与「列宁：国家与革命」
  // 互相不是前缀，不会被误并。
  function sameBookTitle(a, b) {
    if (a === b) return true
    if (!a || !b) return false
    const [short, long] = a.length <= b.length ? [a, b] : [b, a]
    if (short.length < 2 || !long.startsWith(short)) return false
    return /^[\s:：·,，。;；、\-—\/（(【\[]/.test(long.slice(short.length))
  }
  // 把一批书名归成组：返回 Map(清理后的书名 → 组名)。组名取组内最短的名字（并列取字典序）——
  // 显示最干净，也不会因为后来多出一条更长的副标题写法就换名字。
  function bookGroups(titles) {
    const names = [...new Set((titles || []).map(bookName).filter(Boolean))]
    const parent = new Map(names.map((n) => [n, n]))
    const find = (x) => {
      let r = x
      while (parent.get(r) !== r) r = parent.get(r)
      while (parent.get(x) !== r) { const next = parent.get(x); parent.set(x, r); x = next }
      return r
    }
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        if (!sameBookTitle(names[i], names[j])) continue
        const a = find(names[i]), b = find(names[j])
        if (a !== b) parent.set(a < b ? b : a, a < b ? a : b)
      }
    }
    const best = new Map()
    for (const n of names) {
      const r = find(n), cur = best.get(r)
      if (!cur || n.length < cur.length || (n.length === cur.length && n < cur)) best.set(r, n)
    }
    return new Map(names.map((n) => [n, best.get(find(n))]))
  }
  // 书的稳定身份：去掉微信读书 k 会话后缀的 bookId（本地 PDF 是内容哈希 rd_…，微读是书号，
  // 文库是 mia_…）。同一本书的名字会随文件改名/元数据补全而变，bookId 不会——
  // 它才是「这是哪本书」的依据（与 extension/sidebar.js 的 baseBookId、agent 的 cleanBookId 同一规则）。
  function baseBookId(bookId) {
    return String(bookId || '').trim().replace(/k[0-9a-f]{16,}$/i, '')
  }
  // 把一组书目信息归成星系（2026-12 根治「《置身事内》裂成三个星系」）：
  //   item = { id: bookId（可空，老节点没有）, title: 原始书名（可空） }
  //   · 两个都有 bookId：相同 → 同一本（哪怕书名完全不同）；不同 → 绝不并（书名再像也不行）。
  //   · 至少一方没有 bookId（老数据）→ 退回 sameBookTitle() 的书名判据。
  //   · 并查集合并时禁止把两个不同 bookId 传递并进同一组（书名相似的老节点不能当桥）。
  // 返回与输入等长的数组，每项 { key, name }：
  //   key  = 稳定分组键（有 bookId 用 'id:'+bookId；老数据用书名；都没有为 ''）
  //   name = 组内最短的书名（并列取字典序）；整组没书名则为 ''
  function resolveBookGroups(items) {
    const list = Array.isArray(items) ? items : []
    const ids = list.map((it) => baseBookId(it && it.id))
    const titles = list.map((it) => bookName(it && it.title))
    const parent = list.map((_, i) => i)
    const compIds = list.map((_, i) => ids[i] || '')
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x] } return x }
    const tryUnion = (a, b) => {
      let ra = find(a), rb = find(b)
      if (ra === rb) return
      const ia = compIds[ra], ib = compIds[rb]
      if (ia && ib && ia !== ib) return   // 两本不同的书：书名再像也不许并
      if (ra > rb) { const t = ra; ra = rb; rb = t }
      parent[rb] = ra
      compIds[ra] = ia || ib
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (ids[i] && ids[j]) {
          if (ids[i] === ids[j]) tryUnion(i, j)
          continue
        }
        if (sameBookTitle(titles[i], titles[j])) tryUnion(i, j)
      }
    }
    const bestTitle = new Map()
    for (let i = 0; i < list.length; i++) {
      const r = find(i), t = titles[i]
      if (!t) continue
      const cur = bestTitle.get(r)
      if (!cur || t.length < cur.length || (t.length === cur.length && t < cur)) bestTitle.set(r, t)
    }
    return list.map((_, i) => {
      const r = find(i), name = bestTitle.get(r) || ''
      return { key: compIds[r] ? 'id:' + compIds[r] : name, name }
    })
  }
  function bookColor(bookTitle) {
    const t = bookName(bookTitle)
    if (!t) return COLORS.nodeDefault
    return PALETTE[hashStr(t) % PALETTE.length]
  }
  function hexToRgb(hex) {
    const h = String(hex || '').replace('#', '')
    if (h.length !== 6) return { r: 128, g: 128, b: 128 }
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }
  }
  function colorDist(c1, c2) {
    const a = hexToRgb(c1), b = hexToRgb(c2)
    return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b)
  }
  // 同图取色（AI-028）：哈希可能让两本书落到相近色（学做工/摩托日记曾同为靛蓝，RGB 距 18）。
  // 收集图中全部书名：讨论最多的书沿用哈希色（保持稳定），其余逐本贪心选「离已分配色最远」的调色板色；
  // 书数 ≤ 调色板长度时每本一色、互不相似；更多书时复用但尽量拉开。确定性、与节点顺序无关。
  function assignBookColors(books) {
    const counts = new Map()
    for (const b of books) counts.set(b, (counts.get(b) || 0) + 1)
    const sorted = [...counts.keys()].sort((a, b) => (counts.get(b) - counts.get(a)) || (a < b ? -1 : a > b ? 1 : 0))
    const map = new Map()
    let pool = PALETTE.slice()
    for (const b of sorted) {
      let pick
      if (map.size === 0) {
        pick = bookColor(b)
      } else {
        const usable = pool.length ? pool : PALETTE
        let best = null, bestD = -1
        for (const c of usable) {
          let minD = Infinity
          for (const used of map.values()) minD = Math.min(minD, colorDist(c, used))
          if (minD > bestD) { bestD = minD; best = c }
        }
        pick = best
      }
      map.set(b, pick)
      pool = pool.filter((c) => c !== pick)
    }
    return improveSpread(map)
  }
  // 贪心后再做局部交换优化：不动种子（讨论最多的书），逐个尝试换色，只要全局最小色距变大就保留。
  function improveSpread(map) {
    const keys = [...map.keys()]
    let cur = minPairDist(map)
    for (let pass = 0; pass < 10 && keys.length > 2; pass++) {
      let improved = false
      for (let i = 1; i < keys.length; i++) {
        const orig = map.get(keys[i])
        for (const c of PALETTE) {
          if (c === orig) continue
          map.set(keys[i], c)
          const d = minPairDist(map)
          if (d > cur + 1e-6) { cur = d; improved = true }
          else map.set(keys[i], orig)
        }
      }
      if (!improved) break
    }
    return map
  }
  function minPairDist(map) {
    const vals = [...map.values()]
    let m = Infinity
    for (let i = 0; i < vals.length; i++) for (let j = i + 1; j < vals.length; j++) {
      const d = colorDist(vals[i], vals[j])
      if (d < m) m = d
    }
    return m
  }
  function fmtTime(ts) {
    if (!ts) return ''
    const d = new Date(ts)
    const p = (x) => String(x).padStart(2, '0')
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }
  // ── 图视图 ──────────────────────────────────────────────────────────────
  class GraphView {
    /**
     * @param {object} opts
     *   receiver: string  receiver 地址（默认 http://127.0.0.1:7239）
     *   container: HTMLElement  #graph-overlay（CSS .on 控制显示，DOM 由本类构建）
     *   onPick: (node:{id,point,aliases,discussions})=>void  选择模式下双击节点回调
     *     （自由模式手动选取引用用，2026-09）
     */
    constructor(opts = {}) {
      this.recv = opts.receiver || 'http://127.0.0.1:7239'
      this.container = opts.container
      this.onPick = typeof opts.onPick === 'function' ? opts.onPick : null

      this.graph = null      // { nodes, edges, demo, updatedAt }
      this.run = null        // 运行时：{ nodes:[{id,point,aliases,discussions,books,r,x,y,vx,vy,pinned,color}], edges:[{from,to,kind}], byId }
      this.cam = { x: 0, y: 0, scale: 1 }   // 世界→屏幕：sx = (wx - cam.x)*scale + W/2
      this.hl = null         // 高亮态：{ mode:'hit'|'manual'|'search', ids:Set, edges:Set, weakEdges:Set, roots:[], recent:[], targets:[], reason, at, chains? }
      this._hlHidden = false // 当前讨论命中高亮是否被用户手动隐藏（横幅按钮切换；hl 数据保留，渲染跳过）
      this._focusChain = -1  // 聚焦的链下标（hl.chains 内）；**-1 = 全部**（2026-10：多链时"切哪条只看哪条"）
      this._activeHl = null  // 单链聚焦时的激活集 { ids, strong, weak, roots, recent }；null = 全部（见 _updateActiveHl）
      this._chainTimer = 0   // 多链轮播计时器（自动弹出动画：逐链展示横幅 + 聚焦）
      this._pickMode = false // 节点选取模式（自由模式手动选取引用）：单击看详情，双击选取
      this._pickSelectTimer = 0  // 选取模式下单击→详情打开的延迟计时器（防详情面板遮挡双击）
      this.hover = null      // 悬停节点 id
      this.sel = null        // 选中节点 id
      // 本轮命中攒批（2026-12 用户定：不再命中一次弹一次、也不渐隐关闭）：
      //   _turnKey = 这一轮提问的 timestamp；_turnHits = 本轮已通知的全部节点（并集）；
      //   回答结束时 finishTurnHits() 一次性亮出，停 2.5 秒后渐隐关闭（用户动手则取消自动关）。
      this._autoCloseTimer = 0
      this._fadeTimer = 0
      this._physics = { running: false, tick: 0 }
      this._anim = null      // 相机动画
      this._preFocusCam = null  // 聚焦前相机快照（取消聚焦/点空白时恢复，2026-09 用户定调——不回整体最小视图）
      this._savedState = null   // 单击预览暂存：{ hl, focusChain, hidden }——manual 覆盖消息级高亮前保存，点空白取消时原样恢复（2026-09 修复）
      this._bannerBtnKind = 'hl' // 横幅按钮类型：'hl' 高亮显隐切换 | 'clear' 清除搜索（2026-09）
      this._pulseUntil = 0
      this._turnKey = null     // 命中攒批的轮次身份证（replyToTs）：换一轮就重新攒
      this._turnReason = ''    // 本轮命中节点的名字（横幅用），攒批时拼接
      this._turnDismissed = false  // 用户在回答结束前自己关掉过图：结束时不替他再弹
      this._stackLagUntil = 0   // 栈数据滞后宽限窗口的截止时刻（本轮回答期间/刚结束，见 applyStackHits）
      this._pendingChainFit = false   // 物理收敛时的一次性命中聚焦校准挂起标记（2026-10）
      this._dragging = null
      // 悬停过渡（AI-027）：压暗和放大按帧缓动。
      this._nodeDim = new Map()   // 节点压暗强度 0..1（1 = 非邻接全暗）
      this._edgeDim = new Map()   // 边压暗强度 0..1
      this._mag = new Map()       // 放大强度 0..1
      this._raf = 0
      this._built = false
      this._bound = false
      this._loadPromise = null   // 加载中的 promise（防重入：open 与 applyHit 并发加载时复用）
      this._preparedLayouts = new Map()
      this._open = false
      this._autoOpened = false   // 窗口是"命中自动弹出"的（2026-02）：停止一轮时侧栏据此连窗口一起收
      this._demo = false
      this._free = false   // 自由模式沙盒图（/graph?free=1，测试固化产物）
      this._source = 'file'   // 图数据来源：file（固化图）| results（冒烟有效图）| demo（演示拓扑）| free（自由模式沙盒图）
      this._bookColors = null   // 同图取色表（AI-028）：buildRun 时按全部书名贪心分配
      this._detailFont = 15    // 详情正文基准字号（AI-032），A± 缩放 13~22px，localStorage 记忆
      this._detailFontMin = 13
      this._detailFontMax = 22
      try { const v = +localStorage.getItem('coread.graphDetailFont'); if (v >= this._detailFontMin && v <= this._detailFontMax) this._detailFont = v } catch {}
      this._w = 0
      this._h = 0
      this._ro = null
    }

    // ── 公开接口 ──────────────────────────────────────────────────────────
    // 打开遮罩的公共部分（open 与命中自动弹出共用）：显示容器、建 DOM、绑定事件、
    // 清残留渐隐态。不做数据加载（调用方各自决定拉图时机）。
    _openOverlay() {
      this._open = true
      if (!this.container) return
      this.container.classList.add('on')
      this.container.classList.remove('gv-fading')
      if (!this._built) this._build()
      this._bind()
      this._resize()
      // 双保险（AI-021）：display:none → flex 切换后 clientWidth/clientHeight 常要到
      // 下一帧才稳定，直接读可能是 0（canvas 按 0 尺寸渲染成空画布）。等一帧再测一次。
      requestAnimationFrame(() => { if (this._open) { this._resize(); this.render() } })
    }
    open() {
      this._cancelAutoDismiss()   // 用户手动打开：取消挂起的自动渐隐（命中动画让位）
      this._autoOpened = false    // 用户自己开的：停止一轮时不连窗口一起收（见 sidebar 停止收尾）
      this._turnDismissed = false // 用户主动打开 = 他想看，结束后可以继续刷新
      this._openOverlay()
      this.loadGraph(this._demo, this._free)   // 每次打开重拉一次，图文件更新即生效
    }
    close() {
      this._open = false
      this._cancelAutoDismiss()
      // 本轮命中还没到「回答结束一次性亮出」的时机、用户自己把图关了 → 结束时不再自动弹回来
      if (Array.isArray(this._turnHits) && this._turnHits.length) this._turnDismissed = true
      this.hover = null
      this._physics.running = false   // 关闭时停掉常驻物理/渲染循环，避免后台空转
      this._hideTooltip()
      this._savedState = null   // 关闭即丢弃 manual 暂存（下次打开重拉图，命中态按 targets 重算）
      if (this.container) this.container.classList.remove('on')
      // 关闭即退出选取模式（下次进入由侧栏重新 setPickMode(true)）
      if (this._pickMode) this.setPickMode(false)
    }
    isOpen() { return this._open }

    /**
     * SSE graph-hit 命中（无论自由模式还是读书模式，行为一致）：
     * - 只**攒清单**：同一轮的多条通知取并集（换一轮按 turnKey 清空），不弹窗、不重绘、不动画。
     *   回答结束时由侧栏调 finishTurnHits()，把这一轮全部命中节点一次性亮出；停 2.5 秒后渐隐关闭，
     *   用户点/拖/滚轮则不再自动关（2026-12 用户定：不要"闪一下马上消失"，也不要命中一次出现一次）。
     * @param {string} [source] 'turn'（这一轮真用到的，2026-10-27 起由 agent 判完后才发）|
     *   'stack'（本场讨论引用到的）。只影响横幅那句话，不影响画哪些节点。
     * @param {number|string} [turnKey] 这一轮提问的 timestamp（replyToTs）：同一轮的多次通知合并。
     */
    onHit(hits, reason, source, turnKey) {
      const ids = (Array.isArray(hits) ? hits : []).filter(Boolean)
      const key = (turnKey === undefined || turnKey === null || turnKey === '') ? this._turnKey : String(turnKey)
      if (key !== this._turnKey) {   // 新的一轮：上一轮攒的清掉（不管上一轮有没有被消费）
        this._turnKey = key
        this._turnHits = []
        this._turnReason = ''
        this._turnDismissed = false
      }
      console.log('[CoRead][gv] onHit', ids.length, String(reason || '').slice(0, 24), 'open=', this._open, 'turn=', key || '-')
      if (!ids.length) {   // 本轮全部拒绝 / 没命中：清掉旧高亮，但记住这一轮的身份证
        this.clearHighlight()
        this._turnHits = []
        this._turnKey = key
        return
      }
      const prev = Array.isArray(this._turnHits) ? this._turnHits : []
      this._turnHits = [...new Set([...prev, ...ids])]   // 同一轮多次通知取并集，最后一次性亮出
      if (reason) this._turnReason = this._turnReason ? (this._turnReason + '、' + String(reason)) : String(reason)
      this._turnSource = source === 'stack' ? 'stack' : 'turn'
      this._cancelAutoDismiss()
    }

    // 回答结束：把这一轮攒下的命中节点**一次性**亮出来（2026-12 用户定）。
    // 图没开着 → 此时打开一次，停 HIT_DWELL_MS 后自动渐隐关闭；已经在看（用户自己开的）→ 只刷新高亮，不自动关。
    // 用户在本轮结束前自己关过图 → 不替他再弹（之后点开会意图仍会按栈里的 used 高亮）。
    finishTurnHits() {
      const ids = Array.isArray(this._turnHits) ? this._turnHits.slice() : []
      if (!ids.length || this._turnDismissed) return
      this._cancelAutoDismiss()
      const same = !!(this.hl && this.hl.mode === 'hit' && Array.isArray(this.hl.targets) &&
        this.hl.targets.length === ids.length && ids.every((id) => this.hl.targets.includes(id)))
      if (same) {   // 已经是同一份高亮：不重播、不重设动画；图没开着就只把窗口打开
        if (!this._open) {
          this._autoOpened = true
          this._openOverlay()
          this._scheduleAutoDismiss()
        }
        return
      }
      const autoOpen = !this._open
      if (autoOpen) {
        this._autoOpened = true
        this._openOverlay()
      }
      const pending = this.applyHit(ids, this._turnReason || '', 'hit', false, this._turnSource || 'turn')
      if (autoOpen) {
        Promise.resolve(pending).then(() => {
          if (!this._open) return
          if (!this.graph) { this.close(); return }   // 图加载失败：不演动画，直接收起
          this._scheduleAutoDismiss()
        })
      }
      return pending
    }

    // 自动亮出后的停留计时：到点渐隐关闭。用户一动（打开/点/滚轮）就取消，不抢他正在看的图。
    // answer 结束自动打开才走这里（_autoOpened=true）；用户自己 open() 的不设这个计时。
    _scheduleAutoDismiss() {
      clearTimeout(this._autoCloseTimer)
      this._autoCloseTimer = setTimeout(() => {
        if (!this._open || !this._autoOpened) return
        this.fadeOutClose()
      }, HIT_DWELL_MS)
      if (this._autoCloseTimer && typeof this._autoCloseTimer.unref === 'function') this._autoCloseTimer.unref()
    }

    // 渐隐关闭：加 .gv-fading（opacity 0，transition 0.7s）→ 过渡结束后再真正 close（display:none）。
    fadeOutClose() {
      if (!this._open || !this.container) return
      this.container.classList.add('gv-fading')
      clearTimeout(this._fadeTimer)
      this._fadeTimer = setTimeout(() => {
        this.container.classList.remove('gv-fading')
        this.close()
      }, 700)
      if (this._fadeTimer && typeof this._fadeTimer.unref === 'function') this._fadeTimer.unref()
    }

    // 用户动手接管这张图（点/拖/滚轮）：取消自动关闭——他在看，就不替他收。
    _takeOverAutoDismiss() {
      if (!this._autoOpened) return
      this._autoOpened = false
      this._cancelAutoDismiss()
    }

    // 本轮是否还有"攒着、没亮出"的命中（侧栏 revealTurnHits 用来提前返回）。
    hasTurnHits() {
      return !!(Array.isArray(this._turnHits) && this._turnHits.length && !this._turnDismissed)
    }

    // 取消挂起的自动渐隐（新命中/用户手动打开时调用），并清残留渐隐态
    _cancelAutoDismiss() {
      clearTimeout(this._autoCloseTimer)
      clearTimeout(this._fadeTimer)
      clearTimeout(this._chainTimer)
      if (this.container) this.container.classList.remove('gv-fading')
    }

    /** 切换图数据来源：'formal'（正式固化图）| 'demo'（演示拓扑）| 'free'（自由模式沙盒图）。
     *  侧栏自由模式入口/退出时调用；开着时立即重拉，关着时下次打开生效。 */
    setMode(mode) {
      if (mode === 'free') { this._free = true; this._demo = false }
      else if (mode === 'demo') { this._demo = true; this._free = false }
      else { this._demo = false; this._free = false }
      this._cancelAutoDismiss()   // 用户主动切数据源：取消挂起的自动渐隐
      if (this._open) this.loadGraph(this._demo, this._free)
      else this.primeLayout()
    }

    /** 图文件更新：打开时保留上一份图直到排好，关闭时提前排。 */
    async reload() {
      if (this._loadPromise) await this._loadPromise
      if (this._open) return this.loadGraph(this._demo, this._free)
      return this.primeLayout()
    }

    /** 重新拉图并（重）布局。返回 Promise<graph|null>。
     *  打开与恢复命中可能同时请求同一张图，复用结果避免重复调整视野。
     *  切换图来源时允许新请求先跑，只发布最后一次请求的结果。 */
    async loadGraph(demo, free) {
      const mode = `${!!demo}:${free === undefined ? this._free : !!free}`
      if (this._loadPromise && this._loadMode === mode) return this._loadPromise
      const request = {}
      this._loadRequest = request
      this._loadMode = mode
      const pending = this._doLoad(demo, free, request)
      this._loadPromise = pending
      try { return await pending } finally {
        if (this._loadPromise === pending) this._loadPromise = null
      }
    }

    async _fetchGraph(query) {
      const res = await fetch(this.recv + '/graph' + query)
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    }

    async primeLayout() {
      const query = this._demo ? '?demo=1' : this._free ? '?free=1' : ''
      try {
        const g = await this._fetchGraph(query)
        if (Array.isArray(g.nodes) && g.nodes.length) await this._getPreparedLayout(g, query)
      } catch { /* 服务若还没启动，连接恢复时会再预排。 */ }
    }

    _getPreparedLayout(g, query) {
      const key = JSON.stringify([!!g.demo, !!g.free, g.nodes, g.edges])
      const cached = this._preparedLayouts.get(query)
      if (cached?.key === key) return cached.ready

      // 在独立的画布上计算。图打开时仍可看上一份布局，直到新图整张排好。
      const layout = new GraphView()
      layout.graph = {
        nodes: Array.isArray(g.nodes) ? g.nodes : [],
        edges: Array.isArray(g.edges) ? g.edges : [],
      }
      layout.canvas = document.createElement('canvas')
      layout.ctx = layout.canvas.getContext('2d')
      const viewport = document.documentElement
      layout._w = this._w || viewport.clientWidth
      layout._h = this._h || Math.max(1, viewport.clientHeight - 44)
      layout.buildRun()

      const oldNodes = this.graph?.demo === !!g.demo && this.graph?.free === !!g.free
        ? this.run?.byId
        : null
      const ready = (async () => {
        const previous = oldNodes || (await cached?.ready.catch(() => null))
        if (previous) for (const n of layout.run.nodes) {
          const old = previous.get(n.id)
          if (old) { n.x = old.x; n.y = old.y }
          else {
            const neighbor = [...layout.run.adj.get(n.id)].map(id => previous.get(id)).find(Boolean)
            if (neighbor) { n.x = neighbor.x + 40; n.y = neighbor.y + 40 }
          }
        }
        await layout._prepareLayout(true)
        return new Map(layout.run.nodes.map(({ id, x, y }) => [id, { x, y }]))
      })()
      const pending = { key, ready }
      this._preparedLayouts.set(query, pending)
      ready.catch(() => {
        if (this._preparedLayouts.get(query) === pending) this._preparedLayouts.delete(query)
      })
      return ready
    }

    async _doLoad(demo, free, request) {
      const previousSource = this.graph
      this._demo = !!demo
      if (free !== undefined) this._free = !!free
      const q = this._demo ? '?demo=1' : this._free ? '?free=1' : ''
      const sameSource = previousSource?.demo === this._demo && previousSource?.free === this._free
      if (!sameSource || !this.run?.nodes.length) this._setLoading('加载中…')
      try {
        const g = await this._fetchGraph(q)
        const layoutKey = JSON.stringify([!!g.demo, !!g.free, g.nodes, g.edges])
        const unchanged = layoutKey === this._layoutKey && !!this.run
        const positions = !unchanged && g.nodes?.length ? await this._getPreparedLayout(g, q) : null
        if (request && this._loadRequest !== request) return null
        this.graph = {
          nodes: Array.isArray(g.nodes) ? g.nodes : [],
          edges: Array.isArray(g.edges) ? g.edges : [],
          demo: !!g.demo,
          free: !!g.free,
          updatedAt: g.updatedAt || 0,
        }
        this._demo = this.graph.demo
        this._free = this.graph.free
        this._source = g.source || (this._demo ? 'demo' : this._free ? 'free' : 'file')
        this._updateSourceBadge()
        if (!unchanged) {
          this.buildRun()
          for (const n of this.run.nodes) {
            const position = positions?.get(n.id)
            if (position) { n.x = position.x; n.y = position.y }
          }
          if (!sameSource || !previousSource.nodes.length) {
            this.fitToNodes(this.run.nodes, false)
          }
          this._layoutKey = layoutKey
        }
        this._renderBookLegend()
        this._setLoading('')
        if (this.run.nodes.length === 0) {
          this._setEmpty(true, '会意图中暂无节点：尚无讨论收口固化。\n可先「载入演示拓扑」预览交互与命中高亮。')
          this.closeDetail()   // 空态时收起可能残留的详情面板
        }
        else this._setEmpty(false)
        // 保留高亮：按 targets 用新图重算
        if (this.hl && this.hl.targets && this.hl.targets.length) this.recomputeHighlight()
        this._settledOnce = true
        this._physics.running = false
        if (this._pendingChainFit) {
          this._pendingChainFit = false
          if (this.hl && !this._hlHidden && (this.hl.mode === 'hit' || this.hl.mode === 'picked')) this._fitToChain(true)
        }
        this._renderBanner()   // 重开图时搜索框残留旧词 → 恢复搜索横幅（2026-10）
        this.render()
        return this.graph
      } catch (e) {
        if (request && this._loadRequest !== request) return null
        this._setLoading('')
        this._setEmpty(true, '会意图加载失败：CoRead 本机服务未启动。可重试。', true)
        console.warn('[CoRead] graph load failed:', e)
        return null
      }
    }

    /** 命中应用：算高亮（**就画给的这些节点**，不展开上游）→ 高亮 + 横幅 + 适配相机
     *  （手动高亮不动相机）。
     *  noFit=true：不播聚焦动画（打开图场景用——物理未收敛时动画目标基于环形
     *  初始布局的瞬时坐标，位置不对；聚焦交给物理收敛后的 _pendingChainFit 落位）
     *  source：'turn'（这一轮用到的）| 'stack'（本场讨论引用到的）——只影响横幅措辞。
     *
     *  2026-10-27 用户定：命中态不再把"本轮命中 ∪ 栈引用"合并后取 user 闭包。图上亮的必须
     *  等于这一轮真读过、交了料的节点；几个来源混在一起就说不清"这一轮用了什么"了。 */
    async applyHit(hits, reason, mode, noFit, source) {
      console.log('[CoRead][gv] applyHit', mode, 'hits=', (hits || []).length, 'noFit=', !!noFit)
      if (!this.graph) {
        const g = await this.loadGraph(this._demo, this._free)
        if (!g) return
      }
      const m = mode || 'hit'
      const exact = this._isHitLikeHl({ mode: m })
      const seeds = [...new Set((Array.isArray(hits) ? hits : []).filter(Boolean))]
      const result = exact
        ? computeExactSet(this.run.nodes, this.run.edges, seeds)
        : computePath(this.run.nodes, this.run.edges, seeds)
      console.log('[CoRead][gv] applyHit 亮=', result.ordered.length, exact ? '（精确清单，不展开上游）' : '')
      if (!result.ordered.length) {
        return
      }
      this.setHighlight(result, m, reason || '', source)
      if (m !== 'manual' && !noFit) {
        this._fitToChain()
      }
    }

    /** 当前讨论命中（2026-09 用户定调；2026-10-27 第二次改口径，用户定）：
     *  打开图 / 收到 stack-updated / 切书时由侧栏调用。**图画的永远是"当前这一轮真读到、
     *  交了料"的节点**（`opts.used`，来自 /stack-hits 的最近一轮），不是这场讨论累积的 cites——
     *  用累积的会把前面几轮的引用一起堆上来（实测一轮用 2 个、累积 5 个）。
     *  没有 used（升级前写的栈 / 最近一轮没命中）时退回按 hits 画（旧行为）。
     *  回答期间（pending）优先本轮临时清单 _turnHits：栈里此刻还是上一轮那一份。
     *  opts.pending = 本轮回答还没结束（侧栏给：正在等回答 / 正在流式渲染）。
     *
     *  无论用哪一份，都只亮这些节点本身，不沿 user 边展开上游（见 computeExactSet）。 */
    applyStackHits(hits, opts) {
      const pending = !!(opts && opts.pending)
      const used = (opts && Array.isArray(opts.used)) ? opts.used.filter(Boolean) : null
      const cites = (Array.isArray(hits) ? hits : []).filter(Boolean)
      console.log('[CoRead][gv] applyStackHits hits=', cites.length, 'used=', used === null ? '-' : used.length,
        'pending=', pending, 'hl=', this.hl && this.hl.mode, 'at-ago=', this.hl ? Math.round((Date.now() - this.hl.at) / 1000) + 's' : '-')
      if (pending) {
        // 回答进行中：只记"数据还在路上"，**不应用高亮**（不在这里边命中边画、也不重新播动画）。
        // 本轮命中的显示统一等回答结束由 finishTurnHits() 一次性完成。
        this._stackLagUntil = Date.now() + STACK_LAG_GRACE_MS
        return
      }
      // 显示清单（2026-10-27 第二次改）：当前这一轮真读到的节点。
      //   ① 回答期间且 graph-hit 已到 → _turnHits（本轮那份，最准）；
      //   ② 否则 → 栈里记的 used（最近一轮；回答结束后/刷新/切书走这里）；
      //   ③ used 不存在（升级前的栈、或最近一轮没命中）→ 退回累积 cites（旧行为）。
      const turnSet = Array.isArray(this._turnHits) ? this._turnHits : null
      const display = (pending && turnSet) ? turnSet
        : (used !== null ? used : (turnSet || cites))
      // 横幅措辞跟着来源走：'turn' = 这一轮（graph-hit 刚下来/回答进行中），
      // 'last' = 最近一轮（从栈里的 used 恢复：回答结束后、刷新、切书回来），
      // 'stack' = 老栈没有 used 时的累积 cites 兜底。
      const source = (pending && turnSet) ? 'turn' : (used !== null ? 'last' : 'stack')
      // used 已经落到栈里（回答结束 / 刷新后）：本轮那份临时清单作废。下一轮开始到它的
      // graph-hit 到达之前，图按栈里的 used 画（同一份节点），横幅措辞也才说得准。
      if (used !== null && !pending) this._turnHits = null
      if (!display.length) {
        // 没有可画的：空结果不清高亮（2026-11 用户报"命中动画一结束就打开图，刚命中的节点没被高亮，
        // 要等回答完成才补上"）。成因：/stack-hits 读的是实时讨论栈的 cites，而本轮提问的
        // cites 要等**回答收口**才由 agent 写进栈（agent/index.js 的 applyStackTurn），
        // 回答期间它必然是空的。于是"空"有两种意思——"还没落栈"和"命中结束"——只能靠
        // 轮次状态区分：本轮回答还在跑（pending），或刚跑完、cites 还在路上
        //（receiver 3s 轮询 + 收口写盘的宽限窗口），都按"没有更新"处理，高亮与横幅留着。
        // 命中动画保护（2026-10）：同理，graph-hit 刚应用 4s 内的空结果也不清——动画还在播。
        if (pending && turnSet) {
          this.clearHighlight()
          this._turnHits = []
          return
        }
        const lagging = pending || Date.now() < this._stackLagUntil
        if (lagging) {
          // 高亮若已经丢了（切书回来 / 上一轮被清），就用**本轮命中**补回来：
          // 用户打开图想看的就是刚刚命中的那几个节点。
          if (this._open && !this.hl && turnSet) {
            this.applyHit(turnSet, '', 'hit', false, this._turnSource || 'turn')
          }
          return
        }
        if (this.hl && this.hl.mode === 'hit' && Date.now() - this.hl.at > 4000) this.clearHighlight()
        return
      }
      // 打开图（图还没加载）时 noFit：不播聚焦动画——物理刚从环形初始布局开始
      // 收敛，动画目标基于未稳定的瞬时坐标，聚焦位置不对；改为物理收敛后由
      // _pendingChainFit 一次性落位。图已加载的栈刷新/切书恢复保持动画聚焦。
      // 图关着、栈里也还没有数据（只有 _turnHits）：别偷偷把图拉起来（2026-11 的守卫）。
      if (!this._open && !this.graph && used === null && !cites.length) return
      // 已经亮着同一份命中：不重放（否则每次 stack-updated / 刷新都会重设高亮时间、重播镜头动画，
      // 用户看到的就是"同一份命中断断续续闪好几下"）。
      const shown = this.hl && this.hl.mode === 'hit' && Array.isArray(this.hl.targets) ? this.hl.targets : null
      if (shown && shown.length === display.length && display.every((id) => shown.includes(id))) return
      const needLoad = !this.graph
      if (needLoad) this._pendingChainFit = true   // 打开图场景：收敛后落位聚焦
      this._stackLagUntil = 0   // 栈已给到真数据：宽限窗口结束
      return this.applyHit(display, '', 'hit', needLoad, source)
    }

    // ── 多链聚焦（2026-10 用户定调：切到某条脉络就**只看那一条**，并新增「全部」） ──
    // 以前切换脉络只改横幅和相机，其它脉络的节点照样亮着，等于切换没生效（用户反馈"看不懂"）。
    // 现在：多链 + 指定了某条链 → 只激活该链的节点与边；「全部」(-1) 或单链 → 全部高亮。

    // 是否处于"单链隔离"状态（多链且指定了某条链）
    _isChainIsolated() {
      const chains = this.hl && this.hl.chains
      return !!(chains && chains.length > 1 && this._focusChain >= 0 && this._focusChain < chains.length)
    }
    // 重算激活集（只在 hl / _focusChain 变化时调用；render 不重算，避免逐帧分配）。
    // **恒非 null（hl 存在时）**——统一形状 { ids, strong, weak, roots, recent }：
    // 「全部」= 直接就是 hl 本身；单链隔离 = 只含该链。render/隐藏态/相机都读它，
    // 避免"某个渲染分支又去读 hl.ids 全量"这类漏（2026-10 就是漏在节点/环/脉冲上）。
    _updateActiveHl() {
      const hl = this.hl
      if (!hl) { this._activeHl = null; return }
      this._activeHl = this._isChainIsolated()
        ? chainActiveSet(this.run ? this.run.edges : [], hl.chains[this._focusChain], hl.roots, hl.recent)
        : { ids: hl.ids, strong: hl.edges, weak: hl.weakEdges, roots: hl.roots, recent: hl.recent }
    }

    // 聚焦某条链：相机适配到该链节点；「全部」(-1) 时适配全部高亮节点。
    // noAnim=true：直接落位（物理收敛后/动画结束时的校准用，不再播动画）
    _fitToChain(noAnim) {
      if (!this.run) return
      const isolate = this._isChainIsolated()
      const ids = isolate
        ? this.hl.chains[this._focusChain].nodes
        : (this.hl ? [...this.hl.ids] : [])
      const nodes = ids.map((id) => this.run.byId.get(id)).filter(Boolean)
      this.fitToNodes(nodes.length ? nodes : this.run.nodes, !noAnim)
    }

    // 切换聚焦链：i = 链下标，或 -1（全部）。取消自动轮播与渐隐（用户在看，不自动关闭）
    focusChain(i) {
      this._cancelChainCarousel()
      this._focusChain = i
      this._updateActiveHl()
      this._renderBanner()
      this._renderChainSwitch()
      this._fitToChain()
    }

    /**
     * 外部（侧栏）让图**指出某个点**：等图加载完 → 选中它。
     *
     * 为什么不用"聚焦到所在链"那套：它在"当前没有多链高亮"时是**空操作**
     *（以前的 focusNodeChain：`chains.length <= 1` 直接 return，那个方法已随命中态不再分链删掉）。
     * 而"刚收口出来的第一个知识点"打开图时根本没有命中链——用它等于什么都不发生
     *（2026-10-21 复查时发现的：卡片上写着"这个点会被圈出来"，而代码并没有做到，属于**界面在说空话**）。
     *
     * 为什么复用 selectNode 而不是自己算相机：`selectNode` 已经把该做的都做了——
     * 高亮这个点的来路（root→recent）、把相机对准它、打开右侧详情面板。
     *
     * @param {string} id 节点 id
     * @param {number} [waitMs] 等图加载的上限（图是异步拉的）
     * @returns {Promise<boolean>} 图里确实有这个点并已选中 → true
     */
    async revealNode(id, waitMs = 8000) {
      if (!id) return false
      const end = Date.now() + Math.max(1000, Number(waitMs) || 8000)
      while (Date.now() < end) {
        if (this.run && this.run.byId && this.run.byId.has(id)) break
        await new Promise((r) => setTimeout(r, 200))
      }
      if (!this._open) return false
      if (!this.run || !this.run.byId || !this.run.byId.has(id)) return false
      this.selectNode(id)
      return true
    }

    // 2026-12：命中不再自动弹出 / 轮播 / 渐隐，_startChainCarousel 已删。
    // 这里只保留取消计时器的入口（切链/隐藏高亮仍会调用）。
    _cancelChainCarousel() {
      clearTimeout(this._chainTimer)
      clearTimeout(this._autoCloseTimer)
    }

    /** 节点选取模式（2026-09，自由模式手动选取引用）：
     *  开启后提示条切换为「单击看详情 · 双击选取」，双击节点回调 opts.onPick。
     *  关闭图视图自动退出。 */
    setPickMode(on) {
      this._pickMode = !!on
      const hint = this.container && this.container.querySelector('.gv-hint')
      if (hint) {
        hint.textContent = this._pickMode
          ? '单击查看详情 · 双击设为引用'
          : '滚轮缩放 · 拖拽空白平移 · 悬停查看名称 · 单击查看详情'
      }
    }

    /** 手动：高亮某节点的 root→recent 路径（详情面板按钮，浏览这张网的语义）。
     *  simulate（演示命中）与真实命中同口径：只亮这一个节点（2026-10-27 起不再展开上游）。 */
    highlightFrom(nodeId, mode) {
      const n = this.run && this.run.byId.get(nodeId)
      if (!n) return
      const result = (mode === 'simulate')
        ? computeExactSet(this.run.nodes, this.run.edges, [nodeId])
        : computePath(this.run.nodes, this.run.edges, [nodeId])
      this.setHighlight(result, mode || 'manual', '')
      if (mode === 'simulate') this._fitToChain()   // 演示命中：按节点聚焦
    }

    // 命中态判定（2026-10；2026-10-27 换口径）：hit/picked/simulate 只亮**给的那批节点本身**
    // （computeExactSet，不展开上游）；manual（单击预览）/ search 走混合边路径（"浏览这张网"语义）。
    // 判据看 **mode**，不看数据形状——之前用 `hl.stackOnly instanceof Set` 判，而 setHighlight
    // 给 search/manual 也塞了空 Set，于是重算时它们会被误当命中态、把搜索结果换成闭包。
    _isHitLikeHl(hl) {
      return !!(hl && (hl.mode === 'hit' || hl.mode === 'picked' || hl.mode === 'simulate'))
    }
    setHighlight(result, mode, reason, source) {
      // 聚焦前相机快照：只在非 manual 时保存（2026-09 修复——manual 是临时预览，
      // 若覆盖快照，之后隐藏命中高亮会恢复到 manual 聚焦后的状态，而不是命中前的状态）
      if (mode !== 'manual') this._preFocusCam = { x: this.cam.x, y: this.cam.y, scale: this.cam.scale }
      // 新命中/选取（消息级状态）覆盖一切：清掉暂存的旧状态。
      // search 不清——搜索是临时定位，暂存由输入处负责，"清除搜索"时恢复。
      if (mode === 'hit' || mode === 'picked') this._savedState = null
      const hl = {
        mode: mode || 'manual',
        // ids = 高亮全集（命中态 = 给的那批节点；manual/search = 路径闭包），用于压暗判定
        ids: (result.ids instanceof Set) ? result.ids : new Set(result.ordered),
        edges: new Set(result.pathEdges),
        weakEdges: new Set(result.weakEdges || []),
        roots: result.roots,
        recent: result.recent,
        targets: result.recent,
        reason: reason || '',
        // 命中态标记（2026-10-27）：画的是"就这些节点"，不是路径闭包 → 横幅措辞不同。
        // source 说明这份清单从哪来：'turn' = 这一轮真用到的；'stack' = 本场讨论引用到的。
        exact: !!(mode === 'hit' || mode === 'picked' || mode === 'simulate'),
        source: source || '',
        at: Date.now(),
      }
      this.hl = hl
      this._hlHidden = false   // 新命中/搜索/手动高亮：总是先显示
      // 只有单击预览（manual）还按"路径"分组——命中态没有路径可分，不生成脉络
      // （右下角「全部 / 脉络 N」与多链轮播也就不会出现）。
      hl.chains = (mode === 'manual')
        ? computeChains(this.run ? this.run.nodes : [], this.run ? this.run.edges : [], result.recent)
        : null
      this._focusChain = -1   // 新命中：默认「全部」（manual 多链时用户再逐条切）
      this._updateActiveHl()
      this._pulseUntil = Date.now() + 1600
      this._renderBanner()
      this._renderChainSwitch()
      this._ensureLoop()
    }
    recomputeHighlight() {
      if (!this.hl || !this.hl.targets || !this.hl.targets.length) return
      // 命中态（hit/picked/simulate）只按目标节点重算：图文件变了也不许扩成上游闭包；
      // search / manual 保持混合边路径
      const isHitLike = this._isHitLikeHl(this.hl)
      const result = isHitLike
        ? computeExactSet(this.run.nodes, this.run.edges, this.hl.targets)
        : computePath(this.run.nodes, this.run.edges, this.hl.targets)
      if (!result.ordered.length) { this.clearHighlight(); return }
      this.hl.ids = (result.ids instanceof Set) ? result.ids : new Set(result.ordered)
      this.hl.edges = new Set(result.pathEdges)
      this.hl.weakEdges = new Set(result.weakEdges || [])
      this.hl.roots = result.roots
      this.hl.recent = result.recent
      this.hl.targets = result.recent
      // 图重载后链按新图重算（只有 manual 还有链）；聚焦下标越界则回「全部」
      this.hl.chains = this.hl.mode === 'manual'
        ? computeChains(this.run.nodes, this.run.edges, this.hl.targets)
        : null
      if (this._focusChain >= (this.hl.chains || []).length) this._focusChain = -1
      this._updateActiveHl()
      this._pendingChainFit = true   // 图重载后物理重跑，收敛时同样校准聚焦（2026-10）
      this._renderBanner()
      this._renderChainSwitch()
    }
    /**
     * 回退到"这一轮之前"的命中状态（2026-10-27 用户定）。
     *
     * 为什么不是 clearHighlight：用户停止一轮时，那一轮**没有入栈**——会意栈还停在
     * 上一轮的样子，上一轮用到的节点本来该原样亮着。一刀清空等于"停一轮顺手把这些
     * 痕迹也抹了"。正确做法是把本轮命中作废，再按栈重画。
     *
     * used（2026-10-27 第二次改）：栈里最近一轮"真用上"的节点；没有就退回 hits。
     * 和 applyStackHits 的区别只有两点：① 本轮命中（_turnHits）直接丢掉；
     * ② 空结果**立刻清**，不走"动画保护/滞后窗口"那套——停止是用户的明确动作，
     * 不需要再替他留住刚闪过的 4 秒高亮。
     */
    revertToStackHits(hits, used) {
      this._turnHits = null
      const ids = Array.isArray(hits) ? hits.filter(Boolean) : []
      const usedIds = Array.isArray(used) ? used.filter(Boolean) : null
      if (!ids.length && !(usedIds && usedIds.length)) { this.clearHighlight(); return null }
      this._stackLagUntil = 0
      return this.applyStackHits(ids, { pending: false, used: usedIds })
    }

    clearHighlight() {
      this.hl = null
      this._hlHidden = false
      this._focusChain = -1
      this._activeHl = null
      this._preFocusCam = null
      this._savedState = null
      this._pendingChainFit = false
      this._turnHits = null   // 本轮命中随命中态一起清（栈命中的恢复由 /stack-hits 重新喂）
      this._turnSource = ''   // 清单来源也跟着清（下次由 graph-hit / 栈恢复重新标）
      this._turnReason = ''
      this._turnKey = null
      this._turnDismissed = false
      this._stackLagUntil = 0   // 宽限窗口一并作废：清了高亮就没有"要保住的命中"了
      this._renderBanner()
      this._renderChainSwitch()
      this.render()
    }

    /** 横幅按钮：显示 / 隐藏当前讨论命中高亮（hl 数据保留，隐藏只是不渲染——恢复显示
     *  不依赖重新命中；下一次命中/搜索/手动高亮会自动回到显示态）。
     *  聚焦语义：显示 → 聚焦当前链；隐藏 → 取消聚焦（相机回到整体视图）。 */
    toggleHighlightHidden() {
      this._hlHidden = !this._hlHidden
      this._cancelChainCarousel()   // 用户主动操作：取消轮播与自动渐隐（图保持打开）
      this._renderBanner()
      this._renderChainSwitch()
      this.render()
      if (this._hlHidden) {
        // 取消聚焦：回到聚焦前用户的缩放状态（2026-09 用户定调，不再默认回整体最小视图）
        if (this._preFocusCam) this._animCam(this._preFocusCam)
        else if (this.run) this.fitToNodes(this.run.nodes, true)
      } else {
        this._fitToChain()   // 恢复显示：聚焦当前链
      }
    }

    selectNode(id) {
      // 单击预览（manual）：若当前有消息级高亮（hit / picked / search），整个暂存起来，
      // 点空白取消时原样恢复——单击聚焦是临时预览，不销毁命中态（2026-09 用户定调修复：
      // 否则取消聚焦后命中横幅与非聚焦标识会一起消失）
      if (!this._savedState && this.hl && this.hl.mode !== 'manual') {
        this._savedState = { hl: this.hl, focusChain: this._focusChain, hidden: this._hlHidden }
      }
      this.sel = id
      // 单击节点：高亮并聚焦它的临时讨论脉络（root→recent，2026-09 用户定调——
      // 替代详情面板里已删除的「高亮此节点路径」按钮）
      this.highlightFrom(id, 'manual')
      this._fitToChain()
      this._renderDetail()
      this.render()
    }
    // 关闭详情面板（✕ 按钮 / 点空白 / 空态收起）。**不只是清 sel**：单击节点预览会把
    // 高亮切成 manual（单节点混合路径），关详情时必须把这次预览一并退出——否则
    // _savedState 里暂存的消息级命中（hit/picked/search）永远回不来：图上留的是单节点
    // 路径、`hl.chains` 只剩 1 条 → 「全部 / 脉络 N」按钮消失（2026-10 用户报
    // "点开节点看详情，再退出时脉络选项不见了"）。
    // 退出规则与点空白一致：有暂存 → 原样恢复消息级命中（横幅 + 两层/链 + 相机）；
    // 没有暂存 → 真正清掉高亮并恢复聚焦前相机。
    closeDetail() {
      this.sel = null
      this._hideDetail()
      if (this.hl && this.hl.mode === 'manual') {
        if (this._savedState) {
          const st = this._savedState
          this._savedState = null
          this.hl = st.hl
          this._focusChain = st.focusChain
          this._hlHidden = st.hidden
          this.recomputeHighlight()   // 按当前图重算两层/链，并重渲染横幅与脉络按钮
          if (this._hlHidden) {
            if (this._preFocusCam) this._animCam(this._preFocusCam)
            else if (this.run) this.fitToNodes(this.run.nodes, true)
          } else {
            this._fitToChain()
          }
        } else {
          const back = this._preFocusCam
          this.clearHighlight()
          // 取消聚焦：恢复聚焦前用户的缩放状态（2026-09 用户定调）
          if (back) this._animCam(back)
          else if (this.run) this.fitToNodes(this.run.nodes, true)
        }
      }
      this.render()
    }

    // ── 运行时构建 / 物理 ──────────────────────────────────────────────────
    buildRun() {
      const g = this.graph
      const rnd = mulberry32(20260828)
      // 同图取色（AI-028）：先按 (bookId, 书名) 归组，整组共用一个名字、一种颜色。
      // 2026-12：书的身份以 bookId 为准——同一本改名/换元数据标题不会再被当成两本；
      // 老节点没有 bookId 才退回书名归一。
      const bookItems = []
      const bookRawKeys = []
      for (const n of g.nodes) for (const d of (n.discussions || [])) {
        if (!d) continue
        bookItems.push({ id: d.bookId || '', title: d.book || '' })
        bookRawKeys.push(String(d.bookId || '') + '\u0000' + String(d.book || ''))
      }
      const resolvedBooks = resolveBookGroups(bookItems)
      const bookNameByRaw = new Map()
      for (let k = 0; k < bookRawKeys.length; k++) bookNameByRaw.set(bookRawKeys[k], resolvedBooks[k].name)
      const bookNames = resolvedBooks.map((b) => b.name).filter(Boolean)
      const bookColors = assignBookColors(bookNames)
      this._bookColors = bookColors
      const nodes = g.nodes.map((n, i) => {
        const discussions = Array.isArray(n.discussions) ? n.discussions : []
        const books = [...new Set(discussions.map((d) => bookNameByRaw.get(String((d && d.bookId) || '') + '\u0000' + String((d && d.book) || '')) || '').filter(Boolean))]
        const ang = (i / Math.max(g.nodes.length, 1)) * Math.PI * 2 + rnd() * 0.5
        const rad = 260 + rnd() * 130
        return {
          id: n.id,
          point: String(n.point || n.id || ''),
          aliases: Array.isArray(n.aliases) ? n.aliases : [],
          discussions,
          books,
          r: clamp(8 + Math.log2(discussions.length + 1) * 4.5, 8, 23),
          x: rad * Math.cos(ang),
          y: rad * Math.sin(ang),
          vx: 0, vy: 0,
          pinned: false,
          color: bookColors.get(books[0]) || COLORS.nodeDefault,
          createdAt: n.createdAt || 0,
          updatedAt: n.updatedAt || 0,
        }
      })
      const edges = g.edges.map((e) => ({
        from: e.from, to: e.to,
        kind: e.kind === 'derived' ? 'derived' : 'user',
      }))
      const byId = new Map(nodes.map((n) => [n.id, n]))
      // 邻接表（角分辨率约束 AI-037 用）：nodeId → Set(邻居 nodeId)，忽略方向（无自环）
      const adj = new Map(nodes.map((n) => [n.id, new Set()]))
      for (const e of edges) { adj.get(e.from).add(e.to); adj.get(e.to).add(e.from) }
      this.run = { nodes, edges, byId, adj }
      this._nodeDim.clear(); this._edgeDim.clear(); this._mag.clear()   // 新图重置悬停过渡（AI-027）
    }

    startPhysics() {
      this._physics.running = true
      this._physics.tick = 0
      this._settledOnce = false   // 新布局：先让图长完，再接受 hover/详情定格（见 _motionFrozen）
      this._ensureLoop()
    }

    // 后台先把推拉计算做完，再避让文字。分批让出时间，侧栏仍能响应操作。
    async _prepareLayout(fit) {
      this._preparingLayout = true
      this._physics.running = false
      this._anim = null
      try {
        this._physics.tick = 0
        let moving
        do {
          const deadline = performance.now() + 8
          do { moving = this.tickPhysics() }
          while (moving && performance.now() < deadline)
          if (moving) await new Promise(resolve => setTimeout(resolve, 0))
        } while (moving)
        this._separateInitialCircles()
        if (fit) this._adjustInitialLabelSpacing()
        for (const n of this.run.nodes) { n.vx = 0; n.vy = 0 }
      } finally {
        this._preparingLayout = false
      }
    }

    _adjustInitialLabelSpacing() {
      if (!this.run.nodes.length || !this._w || !this._h) return
      this.fitToNodes(this.run.nodes, false)
      // 只为第一次显示的一行留位。若全图已经能看到字，也计入实际首屏的文字。
      const scale = LABEL_MIN_SCALE
      const placed = []
      for (const n of this.run.nodes) {
        const first = this._labelFootprint(n, scale)
        const initial = this.cam.scale > scale ? this._labelFootprint(n, this.cam.scale) : first
        const half = Math.max(first.half, initial.half)
        const bottom = Math.max(first.bottom, initial.bottom)
        const top = n.r + 0.7 / 0.12
        const horizontal = [], vertical = []
        for (const box of placed) {
          if (n.y - top < box.bottom && box.top < n.y + bottom) {
            horizontal.push([box.left - half, box.right + half])
          }
          if (n.x - half < box.right && box.left < n.x + half) {
            vertical.push([box.top - bottom, box.bottom + top])
          }
        }
        const x = nearestFree(n.x, horizontal), y = nearestFree(n.y, vertical)
        if (Math.abs(x - n.x) <= Math.abs(y - n.y)) n.x = x
        else n.y = y
        placed.push({ left: n.x - half, right: n.x + half, top: n.y - top, bottom: n.y + bottom })
      }
      this.fitToNodes(this.run.nodes, false)
    }

    _labelFootprint(n, scale) {
      const { w, h } = this._measureLabelBox(n, scale, false)
      return {
        half: Math.max(n.r + 0.7 / 0.12, w / (2 * scale)),
        bottom: n.r + (h + 1) / scale,
      }
    }

    _separateInitialCircles() {
      const placed = []
      // 为两道圆边合计 1.4 像素留空间，即使适配到最小缩放也不会相互盖住。
      const gap = 1.4 / 0.12
      for (const n of this.run.nodes) {
        const intervals = []
        for (const other of placed) {
          const distance = n.r + other.r + gap
          const dy = Math.abs(n.y - other.y)
          if (dy >= distance) continue
          const half = Math.sqrt(distance * distance - dy * dy)
          intervals.push([other.x - half, other.x + half])
        }
        n.x = nearestFree(n.x, intervals)
        placed.push(n)
      }
    }

    // 一帧物理（返回是否仍在运动）
    tickPhysics() {
      const run = this.run
      if (!run || !run.nodes.length) return false
      const t = this._physics.tick
      const heat = Math.max(0.25, 1 - t / TICKS)
      const ns = run.nodes
      // 弹性联动判定（AI-037）：仅在「真正拖动已移动过的节点」时才关闭静止摩擦，
      // 让相连子图随目标弹性联动；单纯按下/点击/平移不解除摩擦 → 图不漂、不聚拢。
      const elasticDragging = !!(this._dragging && this._dragging.kind === 'node' && this._dragging.moved)
      // 重心
      let cx = 0, cy = 0
      for (const n of ns) { cx += n.x; cy += n.y }
      cx /= ns.length; cy /= ns.length
      // 斥力（O(n²)，节点量级 <200 够用）
      for (let i = 0; i < ns.length; i++) {
        for (let j = i + 1; j < ns.length; j++) {
          const a = ns[i], b = ns[j]
          let dx = b.x - a.x, dy = b.y - a.y
          let d2 = dx * dx + dy * dy
          if (d2 < 1) { dx = (Math.random() - 0.5); dy = (Math.random() - 0.5); d2 = dx * dx + dy * dy || 1 }
          const d = Math.sqrt(d2)
          const f = Math.min(REPULSION / d2 * heat, 60)
          const fx = (dx / d) * f, fy = (dy / d) * f
          if (!a.pinned) { a.vx -= fx; a.vy -= fy }
          if (!b.pinned) { b.vx += fx; b.vy += fy }
        }
      }
      // 弹簧（沿边）
      for (const e of run.edges) {
        const a = run.byId.get(e.from), b = run.byId.get(e.to)
        if (!a || !b) continue
        const dx = b.x - a.x, dy = b.y - a.y
        const d = Math.sqrt(dx * dx + dy * dy) || 1
        const f = SPRING * (d - REST_LEN) * heat
        const fx = (dx / d) * f, fy = (dy / d) * f
        if (!a.pinned) { a.vx += fx; a.vy += fy }
        if (!b.pinned) { b.vx -= fx; b.vy -= fy }
      }
      // 角分辨率约束（AI-037）：节点处把「入射/出射射线夹角」约束进可读带 [ANG_MIN, π-ANG_MIN]。
      // 防两类退化：①近乎重合/折返（夹角≈0，两条边叠成一根）→ 掰开拉大；
      // ②链式直穿（三点共线单调链，夹角≈180）→ 仅在纯链节点（度=2）弯折。
      // 切向力与径向弹簧/斥力正交，不破坏边长；只推邻居节点、枢纽 B 不动；
      // 夹角入带即停（不再施力）→ 收敛为可读布局，静止期不抖。
      for (const b of ns) {
        const neigh = run.adj.get(b.id)
        if (!neigh || neigh.size < 2) continue
        const deg = neigh.size
        const angMin = Math.min(ANG_MIN, Math.PI / deg)   // 高自由度用更小最小角，保证可满足
        const isChain = deg === 2
        const list = [...neigh]
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            const u = run.byId.get(list[i]), v = run.byId.get(list[j])
            if (!u || !v || (u.pinned && v.pinned)) continue
            const duX = u.x - b.x, duY = u.y - b.y, dvX = v.x - b.x, dvY = v.y - b.y
            const lu = Math.hypot(duX, duY), lv = Math.hypot(dvX, dvY)
            if (lu < 1e-3 || lv < 1e-3) continue
            const dot = clamp((duX * dvX + duY * dvY) / (lu * lv), -1, 1)
            const ang = Math.acos(dot)
            if (ang >= angMin && ang <= Math.PI - ANG_MIN) continue   // 已可读
            if (ang > Math.PI - ANG_MIN && !isChain) continue          // 高自由度节点不纠直穿
            const cross = duX * dvY - duY * dvX
            const phi = Math.atan2(cross, dot)
            const sp = phi !== 0 ? Math.sign(phi) : (u.id < v.id ? 1 : -1)
            const tuX = -duY / lu, tuY = duX / lu, tvX = -dvY / lv, tvY = dvX / lv
            const dirU = ang < angMin ? -sp : sp
            const dirV = ang < angMin ? sp : -sp
            const deficit = ang < angMin ? (angMin - ang) : (ang - (Math.PI - ANG_MIN))
            const F = Math.min(deficit * ANG_GAIN, ANG_PUSH_MAX)
            if (!u.pinned) { u.vx += tuX * dirU * F; u.vy += tuY * dirU * F }
            if (!v.pinned) { v.vx += tvX * dirV * F; v.vy += tvY * dirV * F }
          }
        }
      }
      // 重心引力 + 积分
      let energy = 0
      for (const n of ns) {
        if (!n.pinned) {
          n.vx += (cx - n.x) * GRAVITY * heat
          n.vy += (cy - n.y) * GRAVITY * heat
          n.vx *= DAMPING; n.vy *= DAMPING
          const sp = Math.sqrt(n.vx * n.vx + n.vy * n.vy)
          if (sp > MAX_SPEED) { n.vx = n.vx / sp * MAX_SPEED; n.vy = n.vy / sp * MAX_SPEED }
          // 静止摩擦（AI-024）：未拖拽时低速额外耗散 → 静止安静不发飘；
          // 拖拽中不启用摩擦 → 即使慢慢拖动，邻接节点也能弹性联动。
          if (sp < FRICTION_V && !elasticDragging) { n.vx *= FRICTION_K; n.vy *= FRICTION_K }
          n.x += n.vx; n.y += n.vy
          energy += n.vx * n.vx + n.vy * n.vy
        }
      }
      this._physics.tick++
      return energy / ns.length > SETTLE_E && this._physics.tick < TICKS
    }
    // 标签屏幕盒子（AI-022）：与渲染同一套分级/换行/字号，返回屏幕像素矩形 {x,y,w,h}。
    // 屏幕坐标便于直接比较可见重叠；用 world 位移弹开时再除以 cam.scale。
    _labelBoxScreen(n) {
      const scale = this.cam.scale || 1
      // 视口剔除（2026-10 性能）：先算屏幕坐标（几次乘加，廉价），出界直接返回零盒 ——
      // 跳过下面 ctx.font 赋值 + wrapText + measureText（那三样是逐帧热点）。
      const px = (n.x - this.cam.x) * scale + this._w / 2
      const py = (n.y - this.cam.y) * scale + this._h / 2
      if (px < -LABEL_CULL_PAD || px > this._w + LABEL_CULL_PAD ||
          py < -LABEL_CULL_PAD || py > this._h + LABEL_CULL_PAD) {
        return { x: 0, y: 0, w: 0, h: 0 }
      }
      const emphasized = this.hover === n.id || this.sel === n.id
      const { w, h } = this._measureLabelBox(n, scale, emphasized)
      return { x: px - w / 2, y: py + n.r * scale + 1, w, h }
    }

    _measureLabelBox(n, scale, emphasized) {
      const fontPx = labelFontSize(scale)
      const ratio = labelRatio(scale)
      const shape = emphasized ? LABEL_SHAPE_FULL : labelShape(ratio)
      const chars = shape.chars, linesN = shape.lines
      this.ctx.font = labelFont(fontPx)
      const wrapped = wrapText(n.point, chars, linesN)
      let maxWpx = 0
      for (const l of wrapped) { const w = this.ctx.measureText(l).width; if (w > maxWpx) maxWpx = w }
      return { w: maxWpx + 12, h: wrapped.length * fontPx * 1.3 + 6 }
    }

    // 碰撞弹开（AI-023）：节点运动 / 相机动画 / 拖拽过程中，若「节点圆」或「标签盒子」在屏幕
    // 上重叠，就把节点推开，直到恰好分离。四类碰撞全部检测：圆-圆沿圆心连线弹开；标签-标签沿
    // 较小穿透轴（MTV）弹开；圆-标签/标签-圆沿圆心到矩形最近点连线弹开（圆不压字、字不压圆）。
    // 位置式修正，只作用于运动期，运动结束即收敛为 「不重叠」 的稳定布局；
    // 不运动时不动布局，避免干扰已读的图。
    _separateLabels() {
      const ns = this.run && this.run.nodes
      if (!ns || ns.length < 2) return false
      const scale = this.cam.scale || 1
      const cam = this.cam
      // 标签碰撞与渲染同门槛（AI-026）：低于 LABEL_MIN_SCALE 标签不画，也不参与碰撞，
      // 否则缩小时看不见的标签盒子会按 overlap/scale 疯狂推开节点（越小越剧烈）。
      const labelsActive = cam.scale >= LABEL_MIN_SCALE
      const boxes = ns.map((n) => labelsActive ? this._labelBoxScreen(n) : { x: 0, y: 0, w: 0, h: 0 })
      const sx = (wx) => (wx - cam.x) * scale + this._w / 2
      const sy = (wy) => (wy - cam.y) * scale + this._h / 2
      let moved = false
      // 单节点每帧位移预算（AI-026）：一次碰撞修正里每个节点最多移动 MAX_STEP 世界单位，
      // 需要大范围重排时逐帧渐进完成，避免缩放/拖拽时瞬间甩飞（乱碰）。
      const budget = new Map(ns.map((n) => [n, MAX_STEP]))
      const moveNode = (n, dx, dy, box) => {
        const rem = budget.get(n)
        if (!(rem > 0)) return
        const dist = Math.hypot(dx, dy)
        if (!(dist > 0)) return
        const use = Math.min(dist, rem)
        const k = use / dist
        n.x += dx * k; n.y += dy * k
        budget.set(n, rem - use)
        if (box) { box.x += dx * k * scale; box.y += dy * k * scale }
      }
      for (let iter = 0; iter < 12; iter++) {
        let any = false
        for (let i = 0; i < ns.length; i++) {
          for (let j = i + 1; j < ns.length; j++) {
            const a = ns[i], b = ns[j]
            const mi = a.pinned ? 0 : 1, mj = b.pinned ? 0 : 1
            if (mi + mj === 0) continue
            const A = boxes[i], B = boxes[j]
            // 1) 节点圆-圆重叠：沿圆心连线弹开
            const ax = sx(a.x), ay = sy(a.y), bx = sx(b.x), by = sy(b.y)
            let dx = bx - ax, dy = by - ay
            let d = Math.hypot(dx, dy)
            const minD = (a.r + b.r) * scale
            if (d < minD - COLLIDE_PAD) {
              const nx = d < 1e-6 ? 1 : dx / d
              const ny = d < 1e-6 ? 0 : dy / d
              const pen = Math.min((minD - d - COLLIDE_PAD) / scale, MAX_PUSH)
              const av = pen * (mi / (mi + mj)), bv = pen * (mj / (mi + mj))
              any = true; moved = true
              if (mi) moveNode(a, -nx * av, -ny * av, A)
              if (mj) moveNode(b, nx * bv, ny * bv, B)
            }
            // 2) 标签盒子重叠：沿较小穿透轴（MTV）弹开
            // 2~4 全是"标签盒子 vs 盒子/圆"：两个盒子都被视口剔除（w=0）时整对跳过——
            // 省掉每对 3 次 clamp + hypot（n=104、最多 12 轮迭代时这是每帧最大的一笔，
            // 2026-10 性能优化）。2~4 是本层循环体末尾，continue 等价于跳过它们。
            if (A.w <= 0 && B.w <= 0) continue
            const ox = Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x)
            const oy = Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y)
            const overPx = Math.min(ox, oy) - COLLIDE_PAD
            if (overPx > 0) {
              any = true; moved = true
              if (ox < oy) {
                const dir = (A.x + A.w / 2) < (B.x + B.w / 2) ? -1 : 1
                const pen = Math.min(overPx / scale, MAX_PUSH)
                const av = pen * (mi / (mi + mj)), bv = pen * (mj / (mi + mj))
                if (mi) moveNode(a, dir * av, 0, A)
                if (mj) moveNode(b, -dir * bv, 0, B)
              } else {
                const dir = (A.y + A.h / 2) < (B.y + B.h / 2) ? -1 : 1
                const pen = Math.min(overPx / scale, MAX_PUSH)
                const av = pen * (mi / (mi + mj)), bv = pen * (mj / (mi + mj))
                if (mi) moveNode(a, 0, dir * av, A)
                if (mj) moveNode(b, 0, -dir * bv, B)
              }
            }
            // 3) 节点 i 的标签 vs 节点 j 的圆：圆不能压住标签
            if (A.w > 0) {
              const ccx = clamp(bx, A.x, A.x + A.w), ccy = clamp(by, A.y, A.y + A.h)
              let ddx = bx - ccx, ddy = by - ccy
              let dist = Math.hypot(ddx, ddy)
              if (dist < b.r * scale - COLLIDE_PAD) {
                let nx, ny
                if (dist > 1e-6) { nx = ddx / dist; ny = ddy / dist }
                else {
                  const l = bx - A.x, rg = A.x + A.w - bx, tp = by - A.y, bt = A.y + A.h - by
                  const m = Math.min(l, rg, tp, bt)
                  if (m === l) { nx = -1; ny = 0 } else if (m === rg) { nx = 1; ny = 0 }
                  else if (m === tp) { nx = 0; ny = -1 } else { nx = 0; ny = 1 }
                }
                const pen = Math.min((b.r * scale - dist - COLLIDE_PAD) / scale, MAX_PUSH)
                const av = pen * (mi / (mi + mj)), bv = pen * (mj / (mi + mj))
                any = true; moved = true
                if (mi) moveNode(a, -nx * av, -ny * av, A)
                if (mj) moveNode(b, nx * bv, ny * bv, B)
              }
            }
            // 4) 节点 j 的标签 vs 节点 i 的圆：圆不能压住标签
            if (B.w > 0) {
              const ccx = clamp(ax, B.x, B.x + B.w), ccy = clamp(ay, B.y, B.y + B.h)
              let ddx = ax - ccx, ddy = ay - ccy
              let dist = Math.hypot(ddx, ddy)
              if (dist < a.r * scale - COLLIDE_PAD) {
                let nx, ny
                if (dist > 1e-6) { nx = ddx / dist; ny = ddy / dist }
                else {
                  const l = ax - B.x, rg = B.x + B.w - ax, tp = ay - B.y, bt = B.y + B.h - ay
                  const m = Math.min(l, rg, tp, bt)
                  if (m === l) { nx = -1; ny = 0 } else if (m === rg) { nx = 1; ny = 0 }
                  else if (m === tp) { nx = 0; ny = -1 } else { nx = 0; ny = 1 }
                }
                const pen = Math.min((a.r * scale - dist - COLLIDE_PAD) / scale, MAX_PUSH)
                const av = pen * (mi / (mi + mj)), bv = pen * (mj / (mi + mj))
                any = true; moved = true
                if (mi) moveNode(a, nx * av, ny * av, A)
                if (mj) moveNode(b, -nx * bv, -ny * bv, B)
              }
            }
          }
        }
        if (!any) break
      }
      return moved
    }

    // ── 渲染 ──────────────────────────────────────────────────────────────
    render() {
      if (this._preparingLayout) return
      const run = this.run
      const cv = this.canvas
      if (!cv || !this._w || !this._h) return
      const ctx = this.ctx
      const dpr = window.devicePixelRatio || 1
      if (cv.width !== Math.round(this._w * dpr) || cv.height !== Math.round(this._h * dpr)) {
        cv.width = Math.round(this._w * dpr)
        cv.height = Math.round(this._h * dpr)
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, this._w, this._h)
      if (!run || !run.nodes.length) return

      const W = this._w, H = this._h, cam = this.cam
      const labelFontPx = labelFontSize(cam.scale)
      const tx = (x) => (x - cam.x) * cam.scale + W / 2
      const ty = (y) => (y - cam.y) * cam.scale + H / 2

      const hl = this._hlHidden ? null : this.hl   // 手动隐藏：跳过高亮渲染（数据保留）
      // 激活集（隔离 or 全部）：节点/边/环/脉冲**一律读它**，不许再直接读 hl.ids ——
      // 2026-10 用户反馈"观察某条脉络时其它节点也高亮"，根因就是节点判定漏读了全量 hl.ids。
      const A = this.hl ? this._activeHl : null
      const hh = this._hlHidden ? A : null                 // 隐藏态残留标识数据源（同激活集）
      const hlIds = hl && A ? A.ids : null
      const hlEdges = hl && A ? A.strong : null
      const hlWeakEdges = hl && A ? A.weak : null
      const hlRoots = hl && A ? (A.roots || []) : []
      const hlRecent = hl && A ? (A.recent || []) : []
      // 悬停邻接子图（有路径高亮时不压暗，悬停只出标签/提示）；压暗强度走缓动值（AI-027）
      const hoverOn = !!this.hover && !hlIds

      // 边：线照旧先画；箭头只算几何收进 arrows，等节点/标签都画完再统一画——
      // 箭头贴目标圆外缘，先画会被节点自己的标签 pill（白底）或其他标签盖住（用户反馈：箭头被题目挡住）。
      const arrows = []
      for (const e of run.edges) {
        const a = run.byId.get(e.from), b = run.byId.get(e.to)
        if (!a || !b) continue
        let alpha = 0.75            // 常态边不透明度（曾 0.62 太淡；0.78+粗线又显笨，收回到 0.75）
        let onPath = false       // l3 内部的 user 边（AI 本轮走过的来路）→ accent 强调
        let onWeak = false       // 高亮集内部的其余边（同一条来路上节点之间的连接）→ 边色画满
        let onEdge = false       // 只有一端在高亮集里 → 半亮：交代"这个圈连到哪去了"，不宣称进了上下文
        let faintChain = false   // 隐藏模式：链内连接线标记
        if (hlIds) {
          onPath = hlEdges.has(e)
          onWeak = !onPath && !!(hlWeakEdges && hlWeakEdges.has(e))
          onEdge = !onPath && !onWeak && (hlIds.has(e.from) || hlIds.has(e.to))
          // 2026-10 修正（用户反馈"看不懂了"）：
          //   只画 l3 内部边时，橙圈节点成了无线孤点、本轮命中节点（它们的连线都通向
          //   未高亮的邻居）也成了孤点，整张图失去结构。现在按"边离高亮有多近"分三档：
          //   两端都在高亮集（强/弱）→ 画满；只有一端在 → 半亮；两端都不在 → 压暗但可见。
          alpha = onPath ? 1 : (onWeak ? 0.95 : (onEdge ? 0.5 : 0.3))
        } else if (hh) {
          // 隐藏态：激活集的边留细标（否则隐藏后看不出命中的圈连到哪）；同样走激活集，
          // 隔离某条脉络时隐藏，不该把别的脉络的边也标出来
          faintChain = hh.strong.has(e) || hh.weak.has(e)
          alpha = faintChain ? 0.9 : 0.75
        }
        else if (hoverOn) alpha = 0.75 - (this._edgeDim.get(e.from + '>' + e.to) || 0) * 0.63   // 压暗下限 ~0.12
        ctx.globalAlpha = alpha
        const kindColor = e.kind === 'user' ? COLORS.edgeUser : COLORS.edgeDerived
        const edgeColor = (onPath || faintChain) ? COLORS.pathAccent : kindColor
        ctx.strokeStyle = edgeColor
        ctx.lineWidth = (onPath || faintChain) ? 2 : (onWeak ? 1.9 : 1.6)
        const x1 = tx(a.x), y1 = ty(a.y), x2 = tx(b.x), y2 = ty(b.y)
        // 曲边（AI-034）：从圆心直线改成二次贝塞尔，控制点沿 from→to 方向的垂线偏移。
        // 关键：偏移只由「边的方向」决定（取一致的旋转侧）→ 同一对节点的正反向边
        // （X→Y 与 Y→X）、折返链（A→B→C 且近似共线）因方向反转而自动弯向相反侧，
        // 不再共用同一条线段「两条线重合」；单调链则轻微蛇形，读起来更顺。
        const ddx = x2 - x1, ddy = y2 - y1
        const segLen = Math.hypot(ddx, ddy) || 1
        const bendMag = EDGE_CURVE * Math.min(segLen, EDGE_CURVE_MAX)
        const cx = (x1 + x2) / 2 + (-ddy / segLen) * bendMag
        const cy = (y1 + y2) / 2 + ( ddx / segLen) * bendMag
        ctx.beginPath()
        ctx.moveTo(x1, y1)
        ctx.quadraticCurveTo(cx, cy, x2, y2)
        ctx.stroke()
        // 方向箭头（有向图：引用方向 from → to；低缩放/短边不画，防噪）。
        // 曲边下箭头沿曲线末端切线（控制点 → 端点），而非弦方向。
        // 这里只算几何入队：fillStyle 必须显式用边色——原来直接 ctx.fill() 会沿用
        // 上一帧残留的 fillStyle（通常是标签文字色/上一节点色），箭头颜色错乱、不显眼；
        // 绘制统一延后到节点/标签之后，保证箭头在最上层（详见下方收尾循环）。
        if (cam.scale > 0.45 && segLen > 44) {
          const ang = Math.atan2(y2 - cy, x2 - cx)
          // 箭头尺寸与 cam.scale 线性同步、不封顶：放大查看时箭头跟着节点一起长大，
          // 任何缩放级别都醒目（v39 封顶在 ~1.4 倍，深放大后箭头相对节点反而显小）。
          // v40 收敛：比 v39 小一档（v39 过大显笨），仍比最初的 ~7px 大一截。
          const S = cam.scale * 6.4    // scale≈1 时：全长 ~9px、宽 ~9px
          // 填充用比边色略深的同色（×0.85）：无描边也清晰，颜色语言与边保持一致
          const rgb = hexToRgb(edgeColor)
          arrows.push({
            x: x2 - Math.cos(ang) * (b.r * cam.scale + 4),   // 尖端与目标圆边留 4px
            y: y2 - Math.sin(ang) * (b.r * cam.scale + 4),
            ang,
            len: 1.45 * S,       // 尖端 → 底边
            half: 0.68 * S,      // 半宽
            color: 'rgb(' + Math.round(rgb.r * 0.85) + ',' + Math.round(rgb.g * 0.85) + ',' + Math.round(rgb.b * 0.85) + ')',
            alpha,
          })
        }
      }

      // 节点（命中态：**只亮清单里的这些节点**，2026-10-27 用户定，见 computeExactSet；
      //   manual / search 仍画路径。标识**一律读激活集**，不许直接读 hl.ids / hl.roots /
      //   hl.recent —— 那会让单链隔离漏成"其它脉络也亮"。非高亮节点保留 0.45 亮度（背景仍可见）。）
      for (const n of run.nodes) {
        let alpha = 1
        const onPath = !!(hlIds && hlIds.has(n.id))   // 激活集（命中清单 / 路径闭包）
        if (hl) alpha = onPath ? 1 : 0.45
        else if (hoverOn) alpha = 1 - (this._nodeDim.get(n.id) || 0) * 0.78   // 缓动压暗：1 → 0.22
        const px = tx(n.x), py = ty(n.y)
        const r = n.r * cam.scale
        const magnify = this.hover === n.id || this.sel === n.id
        const magAmt = this._mag.get(n.id) || 0
        const rDraw = r * (1 + 0.2 * magAmt)   // 放大也缓动，不跳变
        // ── 标识环：**每个节点每类只有一道环，颜色/粗细固定**（2026-10 用户反馈
        //    "recent 的标识和图例对不上"）。半径/画法：
        //     命中清单 r+3 深蓝 3px ／ 路径上游 r+2.5 靛 2px ／ 路径起点 r+6 浅蓝虚线 2px
        //   两条硬规则：
        //   ① 命中清单里的节点**只画深蓝环、不再叠靛环**——两道同色系环套在一起，用户没法判断
        //      哪个颜色才是"用到的那几个"。
        //   ② 深蓝**常驻环满不透明**：以前把脉冲的 0.45 淡出也套在常驻环上，图上那圈
        //      发灰，而图例是实心 #3f45cd —— 这就是"颜色对不上"。脉冲另画一道外扩环。
        const isRecent = !!(hl && hl.mode !== 'manual' && hlRecent.includes(n.id))
        const isRoot = !!(hl && hlRoots.includes(n.id))
        // 路径上游外圈（靛色）——命中态不会有这种节点（清单里每个都是 recent）；
        // manual / search 的路径闭包里才出现（见规则①）
        if (onPath && !isRecent) {
          ctx.globalAlpha = alpha
          ctx.strokeStyle = COLORS.pathAccent
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(px, py, r + 2.5, 0, Math.PI * 2)
          ctx.stroke()
        }
        // 路径起点（manual/search 的路径模式）浅蓝虚线环——命中态 roots 恒空（不展开上游），
        // 起点太多时不画（见 ROOT_MARK_MAX，防噪声）
        if (isRoot && hlRoots.length <= ROOT_MARK_MAX) {
          ctx.globalAlpha = alpha
          ctx.setLineDash([3, 3])
          ctx.strokeStyle = COLORS.rootMark
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.arc(px, py, r + 6, 0, Math.PI * 2)
          ctx.stroke()
          ctx.setLineDash([])
        }
        // recent 深蓝实环（图例色 recentMark，满不透明）+ 动画期外扩脉冲。
        // 单击选中（manual）不用 recent 表示——选中只是脉络标记 + sel 粗圈，不冒充命中（2026-09 用户定调）
        if (isRecent) {
          ctx.globalAlpha = alpha
          ctx.strokeStyle = COLORS.recentMark
          ctx.lineWidth = 3
          ctx.beginPath()
          ctx.arc(px, py, r + 3, 0, Math.PI * 2)
          ctx.stroke()
          // 2026-12 用户定：命中标识只留这道常驻实环——去掉"外扩一圈再渐隐"的脉冲
          //（用户原话：不要闪一下马上就消失；很多节点命中时最后一次性全部显示）。
        }
        // 隐藏（非聚焦）模式残留标识：引用节点（2026-09 定调加回——隐藏高亮后仍能看到它们在哪；
        // 连接线由上方 faintChain 标记）。**颜色/半径与显示态一致**：用 recentMark（原先误用了
        // pathAccent 的靛色，和图例里的深蓝对不上，用户反馈）。
        if (hh && hh.recent.includes(n.id)) {
          ctx.globalAlpha = alpha
          ctx.strokeStyle = COLORS.recentMark
          ctx.lineWidth = 3
          ctx.beginPath()
          ctx.arc(px, py, r + 3, 0, Math.PI * 2)
          ctx.stroke()
        }
        // 选中外圈（比普通路径描边更粗）
        if (this.sel === n.id) {
          ctx.globalAlpha = alpha
          ctx.strokeStyle = COLORS.pathAccent
          ctx.lineWidth = 3
          ctx.beginPath()
          ctx.arc(px, py, r + 3, 0, Math.PI * 2)
          ctx.stroke()
        }
        // 主体（显式设置透明度——否则非高亮节点会继承上一个节点的残留值，亮度错乱）
        ctx.globalAlpha = alpha
        ctx.fillStyle = n.color
        ctx.beginPath()
        ctx.arc(px, py, rDraw, 0, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = COLORS.nodeStroke
        ctx.lineWidth = 1.4
        ctx.stroke()
        // 标签（2026-10 用户反馈修正）：
        //   · **可见性只看缩放**（LABEL_MIN_SCALE）＋ 悬停/选中（单节点，不会互相压）。
        //     高亮节点不再"任何缩放都强制显示"——低于门槛时标签本来就不参与碰撞避让，
        //     十几个高亮标签会叠成一团白块（用户原话："不会根据视野缩放显示"）。
        //   · 字数/行数**只由缩放决定**（labelShape），高亮与非高亮在**同一缩放下完全一致**
        //     （用户定调：高亮不该让描述省略逻辑变样）。悬停/选中是唯一例外——那是
        //     "点开这一个看"的临时聚焦。
        //   · **白底 pill 只留给悬停/选中**；高亮节点走无底光晕，不再糊一块不透明白底
        //     盖住节点和边（用户原话："文本会有白色不透明的底"）。
        //   · **白底只按档位画一次**（2026-10 性能修正）：普通标签不画底、高亮标签半透明底、
        //     悬停/选中才是原来的白 pill。**不要用描边光晕**——strokeText 描字形是 canvas 最贵
        //     的操作之一，每帧 100+ 个标签各描一遍是"进图就卡"的成因之一。
        const onScreen = px > -LABEL_CULL_PAD && px < this._w + LABEL_CULL_PAD &&
          py > -LABEL_CULL_PAD && py < this._h + LABEL_CULL_PAD
        if (onScreen && (cam.scale >= LABEL_MIN_SCALE || magnify)) {
          const ratio = labelRatio(cam.scale)
          const shape = magnify ? LABEL_SHAPE_FULL : labelShape(ratio)
          const bgAlpha = magnify ? LABEL_BG_FOCUS : (onPath ? LABEL_BG_HIT : LABEL_BG_PLAIN)
          const pillFade = magnify ? magAmt : 1   // 悬停/选中的 pill 淡入淡出（AI-027）
          drawLabel(ctx, n.point, px, py + rDraw + 4, alpha, shape.chars, bgAlpha, labelFontPx, shape.lines, pillFade)
        }
      }

      // 方向箭头统一收尾画（最上层）：节点圆、标签文字与白底 pill 都在其下，
      // 箭头不会被「题目」/标签盖住。纯填充无描边（v39 的 1px 深描边轮廓感太硬、
      // 显糙）；略深于边色的同色系填充在浅底上轮廓自然清晰。
      for (const ar of arrows) {
        ctx.globalAlpha = ar.alpha
        ctx.fillStyle = ar.color
        ctx.save()
        ctx.translate(ar.x, ar.y)   // 尖端位置
        ctx.rotate(ar.ang)          // +x = 朝向目标圆心的切线方向
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.lineTo(-ar.len, -ar.half)
        ctx.lineTo(-ar.len, ar.half)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      }
      ctx.globalAlpha = 1
    }

    // ── 相机 / 适配 ────────────────────────────────────────────────────────
    _worldAt(sx, sy) {
      return {
        x: this.cam.x + (sx - this._w / 2) / this.cam.scale,
        y: this.cam.y + (sy - this._h / 2) / this.cam.scale,
      }
    }
    fitToNodes(nodes, animated) {
      if (!nodes || !nodes.length || !this._w || !this._h) return
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const n of nodes) {
        if (n.x < minX) minX = n.x
        if (n.y < minY) minY = n.y
        if (n.x > maxX) maxX = n.x
        if (n.y > maxY) maxY = n.y
      }
      const pad = 30
      const bw = Math.max(maxX - minX, 40), bh = Math.max(maxY - minY, 40)
      const scale = clamp(Math.min((this._w - pad * 2) / bw, (this._h - pad * 2) / bh), 0.12, 4)
      const target = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, scale }
      if (animated) this._animCam(target)
      else {
        this._anim = null   // 非动画适配直接落位：清掉可能挂起的相机动画，防残留插值乱跳（2026-10）
        this.cam = target
        this.render()
      }
    }
    _animCam(to) {
      // 2026-09 用户定调：聚焦/取消聚焦动画舒缓——时长 360 → 720ms，缓动 easeInOutCubic
      this._anim = { from: { ...this.cam }, to, t0: Date.now(), dur: 720 }
      this._ensureLoop()
    }
    _stepAnim() {
      const a = this._anim
      if (!a) return
      const k = clamp((Date.now() - a.t0) / a.dur, 0, 1)
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2   // easeInOutCubic：两端缓起缓收
      this.cam.x = a.from.x + (a.to.x - a.from.x) * e
      this.cam.y = a.from.y + (a.to.y - a.from.y) * e
      this.cam.scale = a.from.scale + (a.to.scale - a.from.scale) * e
      if (k >= 1) this._anim = null
      // 注：不做"动画结束即时校准"（2026-10 试过又去掉）——动画播完（720ms）
      // 时物理仍在收敛，节点还在移动，此刻直接落位只会造成突兀跳变且位置仍偏；
      // 校准统一交给物理收敛那一刻（_ensureLoop 的 _pendingChainFit 分支），
      // 收敛后节点基本静止，落位一次即准确稳定。
    }

    /** 定格判定（2026-11 用户定调）：鼠标悬停某个节点、或详情面板开着的时候，整张图
     *  **不许动**——布局物理与标签避让都停帧（连续帧位置一模一样）。
     *
     *  为什么：常驻弹性（AI-024）的本意是"拖任一节点整图跟着呼吸"，但用户盯着一个节点
     *  读它的详情时，其余节点还在缓慢漂移 —— 刚看清的位置几秒后就不是那个位置了，
     *  点起来也总在躲。定格把"看"和"动"分开：手一停、图就停。
     *  例外两条：
     *   · 正在**拖动**某个节点时不定格 —— 那是用户自己要看弹性联动（AI-037）；
     *   · **布局还没收敛过**（_settledOnce）时不定格 —— 打开图/重载图后的头几秒本来就是
     *     "图在长出来"，此刻定格会把半成品的环形布局冻在半路（一进图鼠标就落在某个节点上
     *     是常事，详情面板一开更是能把它冻到收敛前），等收敛过一次再谈"不许动"。 */
    _motionFrozen() {
      if (!this._settledOnce) return false
      if (this._dragging && this._dragging.kind === 'node' && this._dragging.moved) return false
      return !!(this.hover || this.sel)
    }

    _ensureLoop() {
      if (this._raf) return
      const frame = () => {
        this._raf = 0
        if (this._preparingLayout) return
        let busy = false
        let settling = false
        let tMark = PERF_ON ? performance.now() : 0
        // 定格：跳过物理与标签避让（位置一动不动），但**循环照跑**——悬停压暗/放大的
        // 缓动（_stepHoverFx）还要逐帧走完，停帧会让它卡在半明半暗上。
        const frozen = this._motionFrozen()
        if (this._physics.running && !frozen) {
          // 每帧 2 子步，加快收敛
          settling = !!(this.tickPhysics() | this.tickPhysics())
          if (settling) busy = true
          else {
            // 注意：收敛后不再自动 fitToNodes（2026-09 用户定调删掉）——
            // 否则打开图几秒后相机被强拉回初始整体缩放，打断用户正在进行的查看。
            // 例外（2026-10）：挂起的命中聚焦校准——新命中/打开图恢复命中时，
            // 物理收敛的这一刻用最终坐标把相机落位到链上（打开图聚焦错位的
            // 根因：动画目标取的是环形初始布局的瞬时坐标，收敛后节点已移动）
            if (this._pendingChainFit) {
              this._pendingChainFit = false
              // 2026-10-27：命中态不再有 chains（不展开上游、不分脉络），所以这里只看 mode——
              // 打开图时先按命中清单落位，不能因为"没有链"就停在整图最小视图上。
              if (this._open && this.hl && !this._hlHidden && (this.hl.mode === 'hit' || this.hl.mode === 'picked')) {
                this._anim = null   // 取消可能进行中的聚焦动画，直接落位（防动画插值打架）
                this._fitToChain(true)
              }
            }
            this._settledOnce = true   // 收敛过一次 → 此后 hover/详情才定格（见 _motionFrozen）
            busy = true
          }
        }
        if (this._anim) { this._stepAnim(); busy = true }
        if (Date.now() < this._pulseUntil) busy = true
        if (this._dragging) busy = true
        if (PERF_ON) { perf.phys += performance.now() - tMark; tMark = performance.now() }
        // 碰撞弹开（AI-023）：运动期自动推开重叠的节点圆/标签，收敛后不破坏已读布局。
        // 定格期一并停掉——它也会挪节点，是"图不许动"的一部分。
        if (!frozen && (this._physics.running || this._anim || this._dragging)) {
          const separating = this._separateLabels()
          if (separating) busy = true
          if (!settling && !separating && !this._dragging) this._physics.running = false
        }
        if (PERF_ON) { perf.sep += performance.now() - tMark; tMark = performance.now() }
        if (this._stepHoverFx()) busy = true
        this.render()
        if (PERF_ON) {
          // 性能日志（opt-in，localStorage.coreadGvPerf = '1'）：定位"进图卡"是物理、标签避让
          // 还是渲染占的——n=104 时三者量级都在 O(n²) 或逐标签文本测量上，不测就是猜。
          perf.render += performance.now() - tMark
          perf.frames++
          if (perf.frames >= 120) {
            const f = perf.frames
            console.log(`[CoRead][gv][perf] 近 ${f} 帧均值(ms)：物理/动画 ${(perf.phys / f).toFixed(2)} · 标签避让 ${(perf.sep / f).toFixed(2)} · 渲染 ${(perf.render / f).toFixed(2)}　节点 ${this.run ? this.run.nodes.length : 0} · 缩放 ${this.cam.scale.toFixed(2)} · 画布 ${this._w}×${this._h}`)
            perf.phys = 0; perf.sep = 0; perf.render = 0; perf.frames = 0
          }
        }
        if (busy) this._ensureLoop()
      }
      this._raf = requestAnimationFrame(frame)
    }

    // 悬停过渡（AI-027）：每帧把 压暗强度 / 放大强度 向目标缓动（指数趋近，约 200ms 内稳定）。
    // 进入/离开/在节点间快速扫过都是平滑渐变，不闪变。目标值与原行为一致：
    // 非邻接节点/边压暗（1→0.22 / 0.75→0.12），悬停/选中节点放大 1.2 倍。
    _stepHoverFx() {
      const run = this.run
      if (!run || !run.nodes.length) return
      const hlIds = !this._hlHidden && this.hl ? this.hl.ids : null
      const hoverOn = !!this.hover && !hlIds   // 有路径高亮时不压暗（只出标签）
      let neigh = null, edges = null
      if (hoverOn) {
        neigh = new Set([this.hover])
        edges = new Set()
        for (const e of run.edges) {
          if (e.from === this.hover) { neigh.add(e.to); edges.add(e) }
          if (e.to === this.hover) { neigh.add(e.from); edges.add(e) }
        }
      }
      const K = 0.18
      let moving = false
      const approach = (values, id, target) => {
        const current = values.get(id) || 0
        if (Math.abs(target - current) < 0.01) {
          if (target) values.set(id, target)
          else values.delete(id)
        } else {
          values.set(id, current + (target - current) * K)
          moving = true
        }
      }
      for (const n of run.nodes) {
        const dimT = hoverOn && !neigh.has(n.id) ? 1 : 0
        approach(this._nodeDim, n.id, dimT)
        const magT = this.hover === n.id || this.sel === n.id ? 1 : 0
        approach(this._mag, n.id, magT)
      }
      for (const e of run.edges) {
        const key = e.from + '>' + e.to
        const dimT = hoverOn && !edges.has(e) ? 1 : 0
        approach(this._edgeDim, key, dimT)
      }
      return moving
    }

    // ── DOM 构建 / 事件 ────────────────────────────────────────────────────
    _build() {
      const c = this.container
      c.innerHTML = ''
      c.insertAdjacentHTML('beforeend',
        '<div class="gv-toolbar">' +
          '<span class="gv-title">◎ 会意图<span class="gv-badge" id="gv-demo-badge" hidden>演示数据</span></span>' +
          '<input class="gv-search" id="gv-search" placeholder="搜索知识点…" spellcheck="false">' +
          '<button class="gv-btn" id="gv-legend-btn" title="图例">图例</button>' +
          '<button class="gv-btn gv-close" id="gv-close" title="关闭">✕</button>' +
        '</div>' +
        '<div class="gv-banner" id="gv-banner" hidden>' +
          '<span class="gv-banner-text" id="gv-banner-text"></span>' +
          '<button class="gv-btn gv-banner-clear" id="gv-banner-clear">隐藏本次命中高亮</button>' +
        '</div>' +
        '<div class="gv-canvas-wrap" id="gv-wrap">' +
          '<canvas id="gv-canvas"></canvas>' +
          '<div class="gv-hint">滚轮缩放 · 拖拽空白平移 · 悬停查看名称 · 单击查看详情</div>' +
          '<div class="gv-chain-switch" id="gv-chain-switch" hidden></div>' +
          '<div class="gv-legend" id="gv-legend" hidden>' +
            '<div><span class="sw" style="background:#6d72e8"></span>引用边 · 你引用过的</div>' +
            '<div><span class="sw" style="background:#8a92a6"></span>衍生边 · 讨论派生</div>' +
            // 图例只列两条（2026-10 用户定调：那两层的术语没必要占图例位置）。
            // 图例色**从 COLORS 取**，不写死十六进制 —— 用户报过"recent 标识和图例对不上"，
            // 一半是渲染漏读 COLORS（隐藏态用了 pathAccent），一半是图例里硬编码的色值会和
            // 渲染漂移。写死色值这条路直接堵掉：改 COLORS 图例自动跟着变。
            // 粗细与渲染一致：路径起点 2px 虚线 / 引用节点 3px（thick）。
            '<div class="gv-lg-title">命中高亮</div>' +
            '<div><span class="ring dashed" style="border-color:' + COLORS.rootMark + '"></span>脉络起点（无入边）</div>' +
            '<div><span class="ring thick" style="border-color:' + COLORS.recentMark + '"></span>引用到的知识点</div>' +
            '<div class="gv-lg-title">节点颜色 · 所属书籍</div>' +
            '<div id="gv-legend-books"></div>' +
          '</div>' +
          '<div class="gv-detail" id="gv-detail" hidden>' +
            '<div class="gd-head"><span class="gd-title" id="gv-d-point"></span>' +
              '<span class="gd-fsgroup"><button class="gd-fsbtn" id="gv-d-fs-down" title="缩小字号">A−</button><button class="gd-fsbtn" id="gv-d-fs-up" title="放大字号">A＋</button></span>' +
              '<button class="gd-close" id="gv-d-close" title="关闭">✕</button></div>' +
            '<div class="gd-body">' +
              '<div class="gd-label">相关说法</div>' +
              '<div id="gv-d-aliases"></div>' +
              '<div class="gd-discs-zone" id="gv-d-zone">' +
                '<div class="gd-label">专题化讨论</div>' +
                '<div id="gv-d-discs"></div>' +
              '</div>' +
              '<div class="gd-note" id="gv-d-note" hidden>演示数据：节点仅有知识点表述。相关说法与专题化讨论由收口固化生成，真实图写入后此处会显示。</div>' +
            '</div>' +
            '<div class="gd-pip-tip" id="gv-d-pip-tip"></div>' +   // 轮次 pip 详情 tooltip（AI-035）
          '</div>' +
          '<div class="gv-tooltip" id="gv-tooltip"></div>' +
          '<div class="gv-empty" id="gv-empty" hidden>' +
            '<div class="gv-empty-text" id="gv-empty-text"></div>' +
            '<div class="gv-empty-actions" id="gv-empty-actions">' +
              '<button class="gv-btn primary" id="gv-empty-demo">载入演示拓扑</button>' +
              '<button class="gv-btn" id="gv-empty-retry" hidden>重试</button>' +
            '</div>' +
          '</div>' +
        '</div>'
      )
      this.canvas = this.container.querySelector('#gv-canvas')
      this.ctx = this.canvas.getContext('2d')
      this.wrap = this.container.querySelector('#gv-wrap')
      this.banner = this.container.querySelector('#gv-banner')
      this.bannerText = this.container.querySelector('#gv-banner-text')
      this.bannerClearBtn = this.container.querySelector('#gv-banner-clear')
      this.tooltip = this.container.querySelector('#gv-tooltip')
      this.detail = this.container.querySelector('#gv-detail')
      this.emptyEl = this.container.querySelector('#gv-empty')
      this.emptyText = this.container.querySelector('#gv-empty-text')
      this._built = true
    }
    _bind() {
      if (this._bound) return
      this._bound = true
      const cv = this.canvas

      cv.addEventListener('pointerdown', (e) => {
        this._takeOverAutoDismiss()
        if (!this.run) return
        try { cv.setPointerCapture(e.pointerId) } catch {}
        const p = this._pos(e)
        const n = this._hitTest(p.x, p.y)
        this._dragging = n
          ? { kind: 'node', id: n.id, sx: p.x, sy: p.y, moved: false }
          : { kind: 'pan', sx: p.x, sy: p.y, moved: false }
        cv.classList.add('panning')
        this._hideTooltip()
      })
      cv.addEventListener('pointermove', (e) => {
        if (!this.run) return
        const p = this._pos(e)
        const d = this._dragging
        if (d) {
          d.moved = d.moved || Math.hypot(p.x - d.sx, p.y - d.sy) > 4
          if (d.kind === 'node' && d.moved) {
            const n = this.run.byId.get(d.id)
            if (n) {
              const w = this._worldAt(p.x, p.y)
              n.x = w.x; n.y = w.y
              n.pinned = true
              if (!this._physics.running) {
                this._physics.tick = 0
                this._physics.running = true
              }
            }
          } else if (d.kind === 'pan' && d.moved) {
            this.cam.x -= (p.x - d.sx) / this.cam.scale
            this.cam.y -= (p.y - d.sy) / this.cam.scale
            d.sx = p.x; d.sy = p.y
          }
          this._ensureLoop()
          return
        }
        const n = this._hitTest(p.x, p.y)
        if ((n ? n.id : null) !== this.hover) {
          this.hover = n ? n.id : null
          cv.style.cursor = n ? 'pointer' : 'grab'
          this._updateTooltip(p.x, p.y, n)
          this._ensureLoop()
        } else if (n) {
          this._updateTooltip(p.x, p.y, n)
        }
      })
      const endDrag = (e) => {
        const d = this._dragging
        this._dragging = null
        if (!this.canvas) return
        this.canvas.classList.remove('panning')
        if (d && d.kind === 'node') {
          const n = this.run && this.run.byId.get(d.id)
          if (n) n.pinned = false
          if (!d.moved) {
            if (this._pickMode) {
              // 选取模式：单击延迟 300ms 打开详情——给双击留出窗口。若双击发生，
              // dblclick 处理器会 clearTimeout 取消这次详情打开；否则双击的第二击
              // 会被右侧详情面板挡住（面板不跟随节点，宽度 360px，覆盖右侧区域），
              // 导致选取失效（2026-09 实测修复）。
              clearTimeout(this._pickSelectTimer)
              this._pickSelectTimer = setTimeout(() => {
                if (this._open) this.selectNode(d.id)
              }, 300)
            } else {
              this.selectNode(d.id)
            }
          } else this.render()
        } else if (d && d.kind === 'pan' && !d.moved) {
          // 点击空白（未拖动）→ 取消选中与手动聚焦，回到浏览态（2026-09 用户定调）。
          // 条件不依赖 sel：详情关闭（sel 置空）后，只要还有单击选中（manual）的
          // 高亮，点空白依然取消聚焦。
          // 退出 manual 预览的逻辑统一在 closeDetail() 里（✕ 按钮与点空白同一条路，
          // 2026-10 修：两处各写一份曾导致 ✕ 退出时脉络按钮回不来）。
          if (this.sel || (this.hl && this.hl.mode === 'manual')) {
            this.closeDetail()
          }
        }
      }
      cv.addEventListener('pointerup', endDrag)
      cv.addEventListener('pointercancel', endDrag)
      // 选择模式双击：选取节点为引用（自由模式手动选取，2026-09）。
      // 双击优先于单击：取消挂起的"单击打开详情"（否则双击后详情面板弹出干扰）。
      cv.addEventListener('dblclick', (e) => {
        if (!this._pickMode || !this.run) return
        clearTimeout(this._pickSelectTimer)
        const p = this._pos(e)
        const n = this._hitTest(p.x, p.y)
        if (n && this.onPick) {
          this.onPick({ id: n.id, point: n.point, aliases: n.aliases || [], discussions: n.discussions || [] })
        }
      })
      cv.addEventListener('pointerleave', () => {
        if (!this._dragging && this.hover) {
          this.hover = null
          this._hideTooltip()
          this._ensureLoop()
        }
      })
      cv.addEventListener('wheel', (e) => {
        this._takeOverAutoDismiss()
        e.preventDefault()
        const p = this._pos(e)
        const factor = Math.exp(-e.deltaY * 0.0012)
        const scale = clamp(this.cam.scale * factor, 0.12, 6)
        const w = this._worldAt(p.x, p.y)
        this.cam.scale = scale
        this.cam.x = w.x - (p.x - this._w / 2) / scale
        this.cam.y = w.y - (p.y - this._h / 2) / scale
        this.render()
      }, { passive: false })

      this.container.querySelector('#gv-close').addEventListener('click', () => this.close())
      const legendBtn = this.container.querySelector('#gv-legend-btn')
      legendBtn.addEventListener('click', () => {
        const el = this.container.querySelector('#gv-legend')
        const show = el.hidden
        el.hidden = !show
        legendBtn.textContent = show ? '图例 ✓' : '图例'
      })
      this.container.querySelector('#gv-banner-clear').addEventListener('click', () => this._onBannerBtn())
      this.container.querySelector('#gv-d-close').addEventListener('click', () => this.closeDetail())
      this._applyDetailFont()
      const fsUp = this.container.querySelector('#gv-d-fs-up')
      const fsDown = this.container.querySelector('#gv-d-fs-down')
      if (fsUp) fsUp.addEventListener('click', () => this._setDetailFont(1))
      if (fsDown) fsDown.addEventListener('click', () => this._setDetailFont(-1))
      this.container.querySelector('#gv-empty-demo').addEventListener('click', () => this.loadGraph(true, false))
      this.container.querySelector('#gv-empty-retry').addEventListener('click', () => this.loadGraph(this._demo, this._free))

      const search = this.container.querySelector('#gv-search')
      search.addEventListener('input', () => {
        const q = search.value.trim()
        if (!q) {
          // 手动清空搜索框 = 清除搜索（恢复搜索前状态 / 关无匹配横幅）
          this._clearSearch()
          return
        }
        const run = this.run
        if (!run) return
        const matches = this._searchMatches(q)
        if (!matches.length) {
          // 无匹配：只退出搜索高亮，不用 clearHighlight（它会把"清除搜索"要恢复的
          // 暂存一起清掉）；横幅 = 无匹配 + 清除搜索按钮
          if (this.hl && this.hl.mode === 'search') {
            this.hl = null
            this._hlHidden = false
            this._focusChain = -1
            this._activeHl = null
            this._renderBanner()
            this._renderChainSwitch()
          }
          this.render()
          this._setBanner('🔍 无匹配「' + q + '」', '')
          this._setBannerBtn('clear')   // 无匹配横幅按钮 = 清除搜索
          if (this.sel) this._renderDetail()   // 搜索词变化 → 详情高亮同步刷新
          return
        }
        const ids = matches.map((n) => n.id)
        const result = computePath(run.nodes, run.edges, ids)
        // 搜索是临时定位：暂存当前消息级高亮（hit/picked 等），"清除搜索"时原样恢复
        if (!this._savedState && this.hl && this.hl.mode !== 'search') {
          this._savedState = { hl: this.hl, focusChain: this._focusChain, hidden: this._hlHidden }
        }
        this.setHighlight(Object.assign({}, result, { recent: [] }), 'search', '🔍 搜索「' + q + '」命中 ' + ids.length + ' 个节点')
        this.fitToNodes(matches, true)
        if (this.sel) this._renderDetail()   // 详情开着：搜索词变化 → 高亮同步刷新
      })
      search.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const q = search.value.trim()
          if (!q || !this.run) return
          const hay = (n) => [n.point].concat(n.aliases, n.discussions.map((d) => d.question)).join(' ').toLowerCase()
          const hit = this.run.nodes.find((n) => hay(n).includes(q.toLowerCase()))
          if (hit) this.selectNode(hit.id)
        }
      })

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this._open) this.close()
      })

      // 尺寸跟随
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this._resize())
        this._ro.observe(this.wrap)
      }
      window.addEventListener('resize', () => this._resize())
    }

    _resize() {
      if (!this._built || !this._open) return
      const w = this.wrap.clientWidth
      const h = this.wrap.clientHeight
      if (!w || !h) return
      this._w = w
      this._h = h
      this.render()
    }

    _pos(e) {
      const r = this.canvas.getBoundingClientRect()
      return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    _hitTest(sx, sy) {
      const run = this.run
      if (!run) return null
      const w = this._worldAt(sx, sy)
      let best = null, bestD = Infinity
      for (const n of run.nodes) {
        const d = Math.hypot(n.x - w.x, n.y - w.y)
        if (d < n.r + 6 / this.cam.scale && d < bestD) { bestD = d; best = n }
      }
      return best
    }

    // ── 面板 / 横幅 / 空态 ────────────────────────────────────────────────
    // 搜索匹配：搜索词落在 节点名/相关说法/讨论问题 里即命中（与搜索框 input 逻辑一致）
    _searchMatches(q) {
      if (!q || !this.run) return []
      const low = q.toLowerCase()
      return this.run.nodes.filter((n) => {
        const hay = [n.point].concat(n.aliases, n.discussions.map((d) => d.question)).join(' ').toLowerCase()
        return hay.includes(low)
      })
    }
    _renderBanner() {
      const hl = this.hl
      // 图视图从未打开（DOM 未构建，this.banner 为空）时直接跳过横幅操作：
      // 退出自由模式会经 syncPickHighlight → clearHighlight 走到这里，
      // 若在未构建状态下访问 this.banner 会抛 TypeError，中断侧栏恢复流程（2026-09 修复）
      if (!this.banner) return
      // 搜索框非空 → 搜索横幅无条件接管（2026-10 用户定调）：只要搜索框还有词，
      // 横幅就显示"搜索命中/无匹配"，与 hl 处于什么态无关（manual 点详情不吞、
      // hit 命中也不压）——需求 2 的规则是"搜索框有词 → 横幅不消失"
      const search = this.container ? this.container.querySelector('#gv-search') : null
      const sq = search ? search.value.trim() : ''
      if (sq) {
        console.log('[CoRead][gv] banner: search-mode (sq=' + sq.slice(0, 10) + ')')
        const matches = this._searchMatches(sq)
        this._setBannerLines(['🔍 ' + (matches.length ? '搜索「' + sq + '」命中 ' + matches.length + ' 个节点' : '无匹配「' + sq + '」')], '')
        this._setBannerBtn('clear')   // 搜索横幅按钮 = 清除搜索
        return
      }
      console.log('[CoRead][gv] banner: hl-mode=', hl && hl.mode)
      if (!hl) {
        this.banner.hidden = true
        return
      }
      const hidden = this._hlHidden
      let text = ''
      if (hl.mode === 'search') {
        // 搜索是用户主动操作，无需解释
        text = (hidden ? '〔高亮已隐藏〕' : '') + (hl.reason || '搜索命中')
        this._setBannerLines([text], '')
        this._setBannerBtn('clear')   // 搜索横幅按钮 = 清除搜索
      } else if (hl.mode === 'simulate') {
        text = (hidden ? '〔高亮已隐藏〕' : '') + '🔗 模拟命中（演示）：高亮「' + nodePoint(this, hl.targets[0]) + '」（' + hl.ids.size + ' 节点）'
        this._setBannerLines([text], 'hit')
        this._setBannerBtn('hl')
      } else if (hl.mode === 'manual') {
        // 单击节点预览：manual 不显示自己的横幅，也不吞掉之前的横幅
        //（2026-10：预览前若有 hit/search 横幅，原样保留——点开详情不再让
        // 命中横幅消失；点空白恢复 _savedState 时会重渲染横幅回到原内容）
        return
      } else {
        // 会话命中（hit）/ 手动选取（picked）：横幅统一分行（2026-09 用户定调）——
        // 指示行 + 每个标题各占一行；不做单行省略。
        // 每行由 .gv-banner-line 强制单行（nowrap + ellipsis），标题行内部不再被拆断。
        // 2026-10-27：命中态不再展开上游，`chains` 恒为空（只有 manual 还按路径分链），
        // 所以下面这些"第 N 条 / 其余已压暗"的分支对命中态不再生效；保留是为了 manual 的兜底。
        const chains = hl.chains || []
        const isolated = this._isChainIsolated()
        const idx = isolated ? this._focusChain : -1
        const cur = isolated ? chains[idx] : null
        const hitIds = cur ? cur.hits : hl.targets
        const titles = hitIds.map((id) => {
          const n = this.run ? this.run.byId.get(id) : null
          const p = String(n && n.point ? n.point : id)
          return p.length > 30 ? p.slice(0, 30) + '…' : p
        })
        // 隐藏态前缀："高亮已隐藏"——隐藏的是高亮显示，命中事实不变；
        // 与横幅按钮文案"隐藏当前讨论命中高亮"用词一致，宾语明确（2026-09 用户定调）
        const prefix = (hidden ? '〔高亮已隐藏〕' : '')
        // 指示行统一主词"命中知识脉络"（2026-09 用户定调——不用"旧知识点"）；
        // 多链时标注当前是"第 N 条"还是"全部"（2026-10 加「全部」选项），
        // 与右下角"全部 / 脉络 N"悬浮按钮呼应。
        // 隐藏态不写（X/N）——隐藏时没有聚焦任何脉络，进度标注不成立（2026-09 修复）。
        const head = (!hidden && chains.length > 1
          ? '命中知识脉络（' + (isolated ? (idx + 1) + '/' + chains.length : '全部 ' + chains.length + ' 条') + '）'
          : '命中知识脉络')
        // 范围说明独立成行（2026-10）：只把计数塞在指示行尾部时，行宽不够会被省略号吃掉
        // 后半段——用户反馈"看不懂"。
        // 2026-10-27 改：命中态不再有"连同其上游共高亮 M 个"这句话（不再画上游），
        // 只说这份清单是什么、有几个；清单来源不同（这一轮真用到的 / 本场讨论引用到的），措辞也跟着换。
        const legendLine = isolated
          ? '这条脉络 ' + cur.nodes.length + ' 个节点'
            + (cur.nodes.length > 1 ? '' : '（没有上游）')
            + ' · 其余 ' + Math.max(0, chains.length - 1) + ' 条已压暗'
          : hl.exact
            ? (hl.mode === 'picked' ? '已选取 '
              : hl.source === 'stack' ? '本场讨论引用到 '
                : hl.source === 'last' ? '最近一轮读到 '
                  : '这一轮读到 ')
              + hl.recent.length + ' 个旧知识点'
            : '本场讨论引用到 ' + hl.recent.length + ' 个旧知识点'
        // 隐藏态只保留指示行（2026-09 修复：隐藏时没有聚焦任何脉络，
        // 标题行和（X/N）都没有着落，一并去掉）；显示态 = 指示行 + 配色行 + 标题分行
        this._setBannerLines(
          hidden
            ? [prefix + head, legendLine]
            : [prefix + head, legendLine, ...titles.map((t) => '「' + t + '」')],
          !hidden ? 'hit' : ''
        )
        // 横幅按钮：hit/picked 态 = 高亮显隐开关（不"清除"数据，只是渲染切换）
        this._setBannerBtn('hl')
      }
    }
    // 横幅按钮（2026-09 用户定调）：
    // - 'hl'：hit/picked/simulate 态——当前讨论命中高亮的显示/隐藏开关
    // - 'clear'：search / 无匹配——清除搜索（清空搜索框、退出搜索命中、恢复搜索前状态）
    _setBannerBtn(kind) {
      if (!this.bannerClearBtn) return
      this._bannerBtnKind = kind
      if (kind === 'clear') {
        this.bannerClearBtn.textContent = '清除搜索'
        this.bannerClearBtn.title = '清空搜索框并退出搜索命中'
      } else {
        const hidden = this._hlHidden
        this.bannerClearBtn.textContent = hidden ? '显示本次命中高亮' : '隐藏本次命中高亮'
        this.bannerClearBtn.title = hidden ? '恢复显示本次命中的路径高亮' : '暂时隐藏本次命中的路径高亮（数据保留，可随时恢复）'
      }
    }
    _onBannerBtn() {
      if (this._bannerBtnKind === 'clear') this._clearSearch()
      else this.toggleHighlightHidden()
    }
    // 清除搜索：清空搜索框 + 退出搜索命中。搜索前若有消息级高亮（hit/picked 等），
    // 原样恢复它（搜索输入时暂存）；否则清高亮并恢复搜索前相机。
    _clearSearch() {
      const search = this.container && this.container.querySelector('#gv-search')
      if (search) search.value = ''
      if (this._savedState) {
        const st = this._savedState
        this._savedState = null
        this.hl = st.hl
        this._focusChain = st.focusChain
        this._hlHidden = st.hidden
        this.recomputeHighlight()   // 按当前图重算路径/链并重渲染横幅
        if (this._hlHidden) {
          if (this._preFocusCam) this._animCam(this._preFocusCam)
          else if (this.run) this.fitToNodes(this.run.nodes, true)
        } else {
          this._fitToChain()
        }
      } else if (this.hl && this.hl.mode === 'search') {
        const back = this._preFocusCam
        this.clearHighlight()
        if (back) this._animCam(back)   // 恢复搜索前相机
        else if (this.run) this.fitToNodes(this.run.nodes, true)
      } else {
        this._setBannerLines(null, '')   // 无匹配横幅：只关横幅，不动其他高亮
        this.render()
      }
      if (this.sel) this._renderDetail()   // 清空搜索词 → 详情高亮同步消失（2026-10）
    }
    // 悬浮链切换按钮（2026-09；2026-10 加「全部」）：多链命中时显示在画布右下角。
    // 「全部」= 不隔离（两层照常渲染）；「脉络 N」= 只亮第 N 条（其它脉络压暗）。
    // 无链 / 单链 / 高亮隐藏时隐藏。
    _renderChainSwitch() {
      const el = this.container && this.container.querySelector('#gv-chain-switch')
      if (!el) return
      const chains = this.hl && this.hl.chains
      if (!chains || chains.length <= 1 || this._hlHidden) { el.hidden = true; return }
      el.hidden = false
      const allBtn = '<button class="gv-chain-btn' + (this._focusChain < 0 ? ' sel' : '') + '" data-chain="-1"'
        + ' title="显示全部 ' + chains.length + ' 条脉络（含本场已挂知识点）">全部</button>'
      el.innerHTML = allBtn + chains.map((c, i) =>
        '<button class="gv-chain-btn' + (i === this._focusChain ? ' sel' : '') + '" data-chain="' + i +
        '" title="只看第 ' + (i + 1) + ' 条脉络（' + c.hits.length + ' 个命中节点，' + c.nodes.length + ' 个节点），其它脉络压暗">脉络 ' + (i + 1) + '</button>'
      ).join('')
      for (const b of el.querySelectorAll('.gv-chain-btn')) {
        b.addEventListener('click', () => this.focusChain(Number(b.dataset.chain)))
      }
    }
    /** 按行渲染横幅：每行一个 <div class="gv-banner-line">（nowrap + ellipsis，
     *  2026-09 用户定调——命中横幅分行展示，且标题行内部不被 CSS 拆断）。 */
    _setBannerLines(lines, kind) {
      if (!lines || !lines.length || !lines.some(Boolean)) { this.banner.hidden = true; return }
      this.banner.hidden = false
      this.banner.className = 'gv-banner' + (kind === 'hit' ? ' hit' : '')
      this.bannerText.innerHTML = lines
        .filter(Boolean)
        .map((l) => '<div class="gv-banner-line">' + escHtml(l) + '</div>')
        .join('')
    }
    _setBanner(text, kind) {
      if (!text) { this.banner.hidden = true; return }
      this._setBannerLines([text], kind)
    }
    // 没有书的节点为什么是灰的？——只有**正式图**里"没有书"才等于"自由对话的节点"
    //（2026-11 用户定调：只有自由对话的节点才是灰的）。演示图 / 测试图里的
    // 节点本来就没有真实书籍归属，不能把它们的空当成"自由对话"。
    _booklessMeansFree() {
      const s = this._source
      return s !== 'demo' && s !== 'results' && s !== 'free'
    }
    // 书籍图例（AI-025）：按书名分组列出 书籍 → 颜色，随图数据更新
    _renderBookLegend() {
      const el = this.container && this.container.querySelector('#gv-legend-books')
      if (!el) return
      const run = this.run
      if (!run || !run.nodes.length) { el.innerHTML = ''; return }
      const byBook = new Map()
      for (const n of run.nodes) {
        for (const b of n.books) {
          if (!byBook.has(b)) byBook.set(b, (this._bookColors && this._bookColors.get(b)) || bookColor(b))
        }
      }
      const entries = [...byBook.entries()]
      // 灰这一行必须常驻：灰节点不在下面这份"有书名的书"清单里，没这一行就没人知道
      // 那个灰点是什么意思（2026-11 用户报"这本的节点怎么是灰的"）。
      const greyRow = this._booklessMeansFree()
        ? '<div class="gv-lg-row"><span class="sw" style="background:' + COLORS.nodeDefault + '"></span><span class="gv-lg-name" title="自由对话收出来的节点不归属任何书，图上涂默认灰">自由对话 · 无书籍归属</span></div>'
        : ''
      el.innerHTML = greyRow + (entries.length
        ? entries.map(([b, c]) => '<div class="gv-lg-row"><span class="sw" style="background:' + c + '"></span><span class="gv-lg-name" title="' + escHtml(b) + '">' + escHtml(b) + '</span></div>').join('')
        : '<div class="gv-lg-empty">（当前图无书籍归属）</div>')
    }
    _updateSourceBadge() {
      const badge = this.container && this.container.querySelector('#gv-demo-badge')
      if (!badge) return
      const s = this._source
      if (s === 'demo') { badge.hidden = false; badge.textContent = '演示数据'; badge.title = '演示图：由 knowledge-graph-demo.json 重建' }
      else if (s === 'results') { badge.hidden = false; badge.textContent = '测试数据'; badge.title = '测试图：由冒烟 / 派生脚本产出（knowledge-graph-results.json）' }
      else if (s === 'free') { badge.hidden = false; badge.textContent = '自由模式'; badge.title = '自由模式沙盒图：测试对话的固化产物，不写入正式会意图' }
      else { badge.hidden = true }
    }
    _setLoading(text) {
      if (!text) {
        if (this.emptyEl && !this.emptyEl.hidden && this.emptyEl.dataset.kind === 'loading') this.emptyEl.hidden = true
        return
      }
      this.emptyEl.hidden = false
      this.emptyEl.dataset.kind = 'loading'
      this.emptyText.textContent = text
      const actions = this.emptyEl.querySelector('#gv-empty-actions')
      if (actions) actions.hidden = true
    }
    _setEmpty(show, text, retry) {
      if (!show) { if (this.emptyEl) this.emptyEl.hidden = true; return }
      this.emptyEl.hidden = false
      this.emptyEl.dataset.kind = 'empty'
      this.emptyText.textContent = text || ''
      const actions = this.emptyEl.querySelector('#gv-empty-actions')
      if (actions) actions.hidden = false
      const demoBtn = this.emptyEl.querySelector('#gv-empty-demo')
      if (demoBtn) demoBtn.hidden = !!retry || !!this._demo
      const retryBtn = this.emptyEl.querySelector('#gv-empty-retry')
      if (retryBtn) retryBtn.hidden = !retry
    }
    _updateTooltip(sx, sy, n) {
      if (!n) { this._hideTooltip(); return }
      const discs = (n.discussions || []).length
      let html = '<b>' + escHtml(n.point) + '</b>'
      if (n.books.length) html += '<div style="color:#9fb0c3">' + escHtml(n.books.join(' · ')) + '</div>'
      // 没有书名的节点（图上涂默认灰）要说明为什么灰——不然只能看到一个灰点（2026-11）
      else if (this._booklessMeansFree()) html += '<div style="color:#9fb0c3">自由对话 · 无书籍归属</div>'
      html += '<div>' + discs + ' 次专题化讨论 · ' + (n.aliases || []).length + ' 条相关说法</div>'
      this.tooltip.innerHTML = html
      this.tooltip.classList.add('show')   // CSS 过渡淡入（AI-027）
      const tw = this.tooltip.offsetWidth || 200
      this.tooltip.style.left = Math.min(sx + 14, this._w - tw - 8) + 'px'
      this.tooltip.style.top = Math.min(sy + 14, this._h - 60) + 'px'
    }
    _hideTooltip() {
      if (this.tooltip) this.tooltip.classList.remove('show')   // CSS 过渡淡出（AI-027）
    }
    _renderDetail() {
      const run = this.run
      const n = this.sel && run ? run.byId.get(this.sel) : null
      if (!n) { this.detail.hidden = true; return }
      this.detail.hidden = false
      this._applyDetailFont()   // 详情正文缩放变量（AI-032）
      // 搜索命中高亮（2026-10）：搜索框有词时，详情里出现的命中关键词包 <mark>；
      // 点开详情/换节点时按当前搜索词重算（搜索词变化 → 详情同步更新）
      const search = this.container ? this.container.querySelector('#gv-search') : null
      const q = search ? search.value.trim().toLowerCase() : ''
      const isDemo = !!(this.graph && this.graph.demo)
      this.detail.querySelector('#gv-d-point').innerHTML = hlText(n.point, q)
      const aliasEl = this.detail.querySelector('#gv-d-aliases')
      aliasEl.innerHTML = (n.aliases && n.aliases.length)
        ? n.aliases.map((a) => '<div class="gd-alias">' + hlText(a, q) + '</div>').join('')
        : '<div class="gd-none">' + (isDemo ? '（演示数据无相关说法）' : '（无相关说法）') + '</div>'
      // 专题化讨论：每个 question 是一个可折叠条目（默认折叠，点开看书/章/交锋原文）。
      // AI-034：每条讨论自带轮次导航（>1 轮显示序号），几条讨论就是几个独立导航，
      // 无需再做「哪根条对应哪条讨论」的跨讨论映射。
      const discEl = this.detail.querySelector('#gv-d-discs')
      discEl.innerHTML = (n.discussions && n.discussions.length)
        ? n.discussions.map((d) => {
          // 没有书名的讨论 = 自由对话收出来的节点（图上涂默认灰）。这里必须写出来，
          // 不能像以前那样"空就整段不显示"——用户看到的会是一个没法解释的灰点。
          const book = d.book
            ? '《' + escHtml(bookName(d.book)) + '》'
            : (this._booklessMeansFree() ? '自由对话 · 无书籍归属' : '')
          const chapter = d.chapter ? escHtml(d.chapter) : ''
          const excerpts = Array.isArray(d.excerpts) ? d.excerpts : []
          const meta = [book, chapter, excerpts.length ? excerpts.length + ' 轮讨论' : ''].filter(Boolean).join(' · ')
          // AI-038：每张讨论卡片都显示轮次排号（即使只有 1 轮也显示「1」），保证导航必然可见
          const pipHtml = excerpts.length
            ? '<div class="gd-round-nav">' + excerpts.map((e, i) => '<span class="gd-pip" data-r="' + i + '">' + (i + 1) + '</span>').join('') + '</div>'
            : ''
          const exHtml = excerpts.map((e) => {
            const qq = e && e.q ? '<div class="gd-ex"><span class="gxl">问</span><span class="gd-ext">' + hlText(String(e.q), q) + '</span></div>' : ''
            const aa = e && e.a ? '<div class="gd-ex gd-ex-a"><span class="gxl">答</span><span class="gd-ext">' + hlText(String(e.a), q) + '</span></div>' : ''
            return '<div class="gd-round">' + qq + aa + '</div>'
          }).join('')
          return '<div class="gd-disc">' +
            '<div class="gd-q"><span class="gd-caret">▸</span><span class="gd-qtext">' + hlText(d.question || '', q) + '</span></div>' +
            pipHtml +   // AI-036：标题下方始终可见（不藏在可折叠体里，选中即可看到排号）
            '<div class="gd-qbody" hidden>' + (meta ? '<div class="meta">' + meta + '</div>' : '') + exHtml + '</div>' +
            '</div>'
        }).join('')
        : '<div class="gd-none">' + (isDemo ? '（演示数据无讨论记录）' : '（无讨论记录）') + '</div>'
      // 每条讨论内部的轮次导航（始终可见）：点序号——若讨论折叠先展开，再滚到该轮并高亮；
      // 悬停序号显示该轮「提问内容」（AI-036）
      const pipTip = this.detail.querySelector('#gv-d-pip-tip')
      discEl.querySelectorAll('.gd-disc').forEach((disc) => {
        const q = disc.querySelector('.gd-q')
        const body = disc.querySelector('.gd-qbody')
        const rounds = disc.querySelectorAll('.gd-round')
        const pips = disc.querySelectorAll('.gd-round-nav .gd-pip')
        q.addEventListener('click', () => {
          const open = !body.hidden
          body.hidden = open
          q.classList.toggle('open', !open)
        })
        pips.forEach((pip) => {
          const round = rounds[+pip.dataset.r]
          pip.addEventListener('click', () => {
            if (!round) return
            if (body.hidden) { body.hidden = false; q.classList.add('open') }   // 折叠中：先展开再跳
            // 精确跳转（AI-039）：只滚正文小滚动区，让目标轮顶部对齐滚动区顶部（留 8px），
            // 不滚整个面板、导航保持不动——避免 scrollIntoView(nearest) 只露出半截
            const bRect = body.getBoundingClientRect()
            const rRect = round.getBoundingClientRect()
            const target = Math.max(0, body.scrollTop + (rRect.top - bRect.top) - 8)
            if (Math.abs(target - body.scrollTop) > 1) {
              if (typeof requestAnimationFrame === 'function') {
                const start = body.scrollTop
                const delta = target - start
                const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()
                let frames = 0
                const step = (now) => {
                  const k = Math.min(1, (now - t0) / 150)
                  body.scrollTop = start + delta * (1 - Math.pow(1 - k, 3))   // easeOutCubic，终点精确
                  if (k < 1 && ++frames < 30) requestAnimationFrame(step)   // 兜底：最多 30 帧
                }
                requestAnimationFrame(step)
              } else body.scrollTop = target
            }
            pips.forEach((p) => p.classList.toggle('active', p === pip))
          })
          pip.addEventListener('mouseenter', () => { if (round) this._showPipTip(pipTip, round, pip) })
          pip.addEventListener('mouseleave', () => { if (pipTip) pipTip.classList.remove('on') })
        })
      })
      const note = this.detail.querySelector('#gv-d-note')
      note.hidden = !isDemo
    }
    // 轮次 pip 详情 tooltip（AI-036）：悬停序号只显示该轮「提问内容」（问）
    _showPipTip(tipEl, round, pip) {
      if (!tipEl) return
      const exs = round.querySelectorAll('.gd-ex')
      let text = ''
      if (exs[0]) {
        const body = exs[0].querySelector('.gd-ext')
        text = (body && body.textContent) || ''
      }
      tipEl.textContent = text || '（该轮暂无详情）'
      tipEl.classList.add('on')
      const pr = pip.getBoundingClientRect()
      const vw = window.innerWidth || document.documentElement.clientWidth || 0
      const vh = window.innerHeight || document.documentElement.clientHeight || 0
      const w = tipEl.offsetWidth || 220
      const h = tipEl.offsetHeight || 80
      let left = pr.left + pr.width / 2 - w / 2
      left = Math.max(8, Math.min(left, vw - w - 8))
      tipEl.style.left = Math.round(left) + 'px'
      let top = pr.bottom + 6
      if (top + h > vh - 8) top = pr.top - h - 6
      top = Math.max(8, top)
      tipEl.style.top = Math.round(top) + 'px'
    }
    _hideDetail() {
      if (this.detail) this.detail.hidden = true
    }
    // 详情正文缩放（AI-032）：基准字号变量 --gd-fs（子元素全用 em 跟随缩放）
    _applyDetailFont() {
      if (!this.detail) return
      this.detail.style.setProperty('--gd-fs', this._detailFont + 'px')
      const up = this.detail.querySelector('#gv-d-fs-up')
      const down = this.detail.querySelector('#gv-d-fs-down')
      if (up) up.disabled = this._detailFont >= this._detailFontMax
      if (down) down.disabled = this._detailFont <= this._detailFontMin
    }
    _setDetailFont(delta) {
      const n = Math.max(this._detailFontMin, Math.min(this._detailFontMax, this._detailFont + delta))
      if (n === this._detailFont) return
      this._detailFont = n
      try { localStorage.setItem('coread.graphDetailFont', String(n)) } catch {}
      this._applyDetailFont()
    }
  }

  function nodePoint(view, id) {
    const n = view.run && view.run.byId.get(id)
    return n ? n.point : id
  }
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }
  // 搜索命中高亮（详情面板用，2026-10）：把文本按查询切分，命中的片段包 <mark>。
  // 分段后各自 esc，避免先整体转义再套标签时把 &lt; 等实体的中间部分误当命中打坏。
  function hlText(text, q) {
    if (!q) return escHtml(text)
    const safeQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp('(' + safeQ + ')', 'i')
    return String(text).split(re).map((p) => {
      if (p && p.toLowerCase() === q.toLowerCase()) return '<mark>' + escHtml(p) + '</mark>'
      return escHtml(p)
    }).join('')
  }
  /**
   * 按「固定字符数」分行——折行点只由字符数决定，与字号/缩放完全解耦。
   * 这样缩放图时文字只改变大小、每行内容与折行点始终保持不变（稳定排版）。
   * 中文知识点近似等宽，按字符数分行简洁稳定；超过 maxLines 才在末行加 …。
   */
  function wrapText(text, charsPerLine, maxLines) {
    const src = String(text || '').replace(/\s+/g, ' ').trim()
    if (!src) return [' ']
    charsPerLine = Math.max(1, charsPerLine || 16)
    maxLines = maxLines || 3
    const all = []
    for (let i = 0; i < src.length; i += charsPerLine) all.push(src.slice(i, i + charsPerLine))
    if (all.length <= maxLines) return all
    const head = all.slice(0, maxLines - 1)
    let rem = all.slice(maxLines - 1).join('')
    if (rem.length > charsPerLine) rem = rem.slice(0, Math.max(charsPerLine - 1, 1)) + '…'
    head.push(rem)
    return head
  }
  function drawLabel(ctx, text, x, y, alpha, charsPerLine, bgAlpha, fontPx, maxLines, fade) {
    fontPx = fontPx || 12
    if (fade == null) fade = 1
    bgAlpha = bgAlpha || 0
    ctx.font = labelFont(fontPx)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    const lines = wrapText(text, charsPerLine, maxLines || 3)
    let maxW = 0
    for (const l of lines) { const w = ctx.measureText(l).width; if (w > maxW) maxW = w }
    const lineH = fontPx * 1.3
    // 底色：一次圆角矩形（O(1) 次绘制）。**不要改回"描边光晕"**——strokeText 描字形是 canvas
    // 最贵的操作之一，逐行描一遍会让每帧成本翻倍（2026-10 用户反馈进图卡顿的成因之一）。
    // 普通标签 bgAlpha = 0 → 完全不画底，与加光晕之前的表现一致（近白画布上深字本就清楚）。
    if (bgAlpha > 0) {
      ctx.fillStyle = 'rgba(255, 255, 255, ' + (bgAlpha * fade).toFixed(3) + ')'
      const bw = maxW + 12, bh = lines.length * lineH + 6
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x - bw / 2, y - 3, bw, bh, 6); ctx.fill() }
      else ctx.fillRect(x - bw / 2, y - 3, bw, bh)
    }
    ctx.fillStyle = 'rgba(30, 34, 40, ' + (0.96 * alpha * fade).toFixed(3) + ')'
    for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], x, y + i * lineH)
  }
  console.log('[CoRead] graph-view v55 已加载：命中态只亮"当前这一轮真读到、交了料的节点"（不展开上游；回答结束后也按这一份，不按累积引用）；灰色 = 自由对话的节点（无书籍归属）（2026-10-27）')
  global.CoReadGraphView = { GraphView, COLORS, utils: { computePath, computeChains, computeExactSet, chainActiveSet, labelShape, labelTier, drawLabel, topoSort, hashStr, mulberry32, clamp, wrapText, bookName, sameBookTitle, bookGroups, baseBookId, resolveBookGroups, colorDist, assignBookColors } }
})(typeof window !== 'undefined' ? window : globalThis)
