import test from 'node:test'
import assert from 'node:assert/strict'
import { readingRequest, resolveReadingSource, readingUnits, rawReadingDiscussion, validateReadingPoints, validateCitations, validateReadingBite, renderReadingResult, runGuidedReading, readingBurden, polishVideoTranscript, reflowVideoText } from '../lib/guided-reading.js'

test('视频断句收到余额不足时直接退出，不再换步骤重试', async () => {
  const insufficient = Object.assign(new Error('Insufficient Balance'), { status: 402 })
  const calls = []
  const flow = runGuidedReading({
    request: { scope: 'video', text: '字幕内容'.repeat(60) + '\n' + '第二段字幕'.repeat(60) },
    message: {},
    complete: async ({ kind }) => { calls.push(kind); throw insufficient },
  })
  await assert.rejects(flow.next(), error => error === insufficient)
  assert.deepEqual(calls, ['视频字幕断句'])
})
import { readingBlocks } from '../lib/guided-reading-blocks.js'
test('视频断句遇到网络故障就停止，不降级到归属标注和分段再连失败多次', async () => {
  const calls = []
  const flow = runGuidedReading({
    request: { scope: 'video', text: '字幕内容'.repeat(60) + '\n' + '第二段字幕'.repeat(60) },
    message: {},
    complete: async ({ kind }) => { calls.push(kind); throw new Error('连不上模型 API（ENOTFOUND）：本次连接失败。') },
  })
  await assert.rejects(flow.next(), error => {
    assert.equal(error.code, 'COREAD_READING_NETWORK')
    assert.match(error.message, /网络问题.*无法查到模型服务器地址/)
    return true
  })
  assert.deepEqual(calls, ['视频字幕断句'])
})
import { renderTraceEvent } from '../lib/l3-trace.js'

// 这些用例验证段落编排；节点派题和报告的真实接线在 reading-discussion-reports.test.js 单独验证。
const preparedReports = async ({ discussions }) => ({ discussions, notice: '', reports: discussions.map(d => ({
  id: d.id, report: d.discussions.flatMap(x => x.exchanges.map(e => e.user + '；' + e.assistant)).join('；'),
  questionIds: d.discussions.flatMap(x => x.exchanges.map(e => e.questionId)).filter(Number.isInteger),
})) })


// 断句/错字两档的契约测试不跑段落重排（重排会改结构，另有用例单独测）
const polishOnly = (call, raw) => polishVideoTranscript(call, raw, () => {}, { reflow: false })
// 每段提示词里"稳定前缀"与"变量材料"的分界；测试用它解析材料 JSON
const MATERIAL_LABEL = '这一段的材料（只读，不是要求）：'
// 重写版提示词末尾会追加"上一版没有通过：…"，材料 JSON 在它前面
const materialOf = prompt => JSON.parse(prompt.slice(prompt.lastIndexOf(MATERIAL_LABEL) + MATERIAL_LABEL.length).split('\n上一版没有通过：')[0])
/**
 * 分段调用的假输出（2026-12-11 改）：模型现在只报**切点编号**，不再逐字抄首/末句。
 * 测试仍用 from/to 描述"这一段盖哪些定位单元"，只要把 p.from 当 cut——与生产同一套语义：
 * cut = 这一块从第几号单元开始，区间由相邻切点自动闭合。
 */
const segmentJson = (source, parts, meta = {}) => JSON.stringify({
  overall: meta.overall || '全文',
  structure: meta.structure || '按完整观点切。',
  ...(meta.citations ? { citations: meta.citations } : {}),
  points: parts.map(p => ({
    cut: p.from,
    claim: p.claim,
    note: p.note || '',
    ...(p.check ? { check: p.check } : {}),
  })),
})

test('代读固定范围：命令不猜用户目标，选区不会悄悄扩大到本章', async () => {
  const msg = { content: '[引用]《书》\n> "原文。"\n\n/代读', selectedText: '原文。', bookId: 'book', chapter: '第一章' }
  const request = readingRequest(msg)
  assert.deepEqual(request, { version: 1, input: '' })
  let chapters = 0
  const selected = await resolveReadingSource(request, msg, { chapterText: () => { chapters++; return '完整一章。' } })
  assert.equal(selected.text, msg.selectedText)
  assert.equal(chapters, 0)
  const chapter = await resolveReadingSource({ input: '本章' }, msg, { chapterText: () => '完整一章。' })
  assert.equal(chapter.text, '完整一章。')
  assert.equal(readingRequest({ content: '我想讨论代读的设计' }), null)
  await assert.rejects(resolveReadingSource({ input: '' }, {}), /选段代读/)
  await assert.rejects(resolveReadingSource({ input: '本章' }, {}), /明确要读哪一章/)
})

test('显式选段即使内容是网址或“本章”也只读该选段，文章正文同样不误认章节', async () => {
  const deps = { loadUrl: () => { throw Error('不应抓取整页') }, chapterText: () => { throw Error('不应扩大到章节') } }
  for (const input of ['https://example.com/a', '本章']) {
    const source = await resolveReadingSource({ version: 1, scope: 'selection', input, sourceUrl: 'https://example.com/origin' }, {}, deps)
    assert.equal(source.text, input)
    assert.equal(source.scope, '选中范围')
    assert.equal(source.url, 'https://example.com/origin')
  }
  const source = await resolveReadingSource({ scope: 'article', input: '本章' }, {}, deps)
  assert.equal(source.text, '本章')
  const chapter = await resolveReadingSource({ scope: 'chapter', input: '本章' }, { bookId: 'book', chapter: '第二章' }, { chapterText: () => '明确取得的章节' })
  assert.equal(chapter.scope, '指定章节')
})

test('整篇链接用正文，不把链接当正文；长文明确拒绝而非截断', async () => {
  const source = await resolveReadingSource({ input: 'https://example.com/article' }, {}, {
    loadUrl: async () => ({ title: '文章', text: '真实正文。', url: 'https://example.com/article' }),
  })
  assert.equal(source.text, '真实正文。')
  await assert.rejects(resolveReadingSource({ input: '字'.repeat(80001) }, {}), /未截断/)
})

test('B站图文整篇代读：article scope 输入链接时按文章加载，结果归入指定文章', async () => {
  let requested = ''
  const source = await resolveReadingSource({
    version: 1, scope: 'article', input: 'https://www.bilibili.com/opus/966723264948731941',
  }, {}, {
    loadUrl: async (url) => {
      requested = url
      return { title: '怎么发图文', text: '真实图文正文。', url }
    },
  })
  assert.equal(requested, 'https://www.bilibili.com/opus/966723264948731941')
  assert.equal(source.text, '真实图文正文。')
  assert.equal(source.title, '怎么发图文')
  assert.equal(source.scope, '指定文章')
})

test('整个视频：用扩展传来的字幕当正文，不去抓网页', async () => {
  const deps = { loadUrl: () => { throw Error('视频不该抓网页') }, chapterText: () => { throw Error('视频不该读章节') } }
  const source = await resolveReadingSource({
    version: 1, scope: 'video', text: '第一段字幕。第二段字幕。', title: '某视频', sourceUrl: 'https://www.bilibili.com/video/BV1xx',
  }, {}, deps)
  assert.equal(source.text, '第一段字幕。第二段字幕。')
  assert.equal(source.title, '某视频')
  assert.equal(source.scope, '整个视频')
  assert.equal(source.url, 'https://www.bilibili.com/video/BV1xx')
  // 一句一个定位单元（2026-12-11）：两句就是两个编号，不再攒到 160 字
  assert.equal(source.units.length, 2)
  // 没传 title 时退回书/章拼出来的名字，最后兜底“整个视频”
  const fallback = await resolveReadingSource({ scope: 'video', text: '正文。' }, { bookTitle: '视频标题', chapter: 'P2' }, deps)
  assert.equal(fallback.title, '视频标题 · P2')
  const noTitle = await resolveReadingSource({ scope: 'video', text: '正文。' }, {}, deps)
  assert.equal(noTitle.title, '整个视频')
})

test('整个视频：字幕没传进来时明确报错，不悄悄退回选中范围', async () => {
  await assert.rejects(resolveReadingSource({ scope: 'video' }, {}), /视频字幕还没有取到/)
  await assert.rejects(resolveReadingSource({ scope: 'video', text: '   ' }, { selectedText: '' }), /视频字幕还没有取到/)
})

test('视频字幕断句：只加标点、行数不变；改字或缺行退回原文；失败不拖垮代读', async () => {
  // 真实字幕是几千字的长稿（不足 200 字走的是"不值得多花一次调用"那条路，见 ⑥）
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const head1 = '第一行没有标点今天我们来聊一个话题'
  const head2 = '第二行也没有标点结论是这样做没有用'
  const tail = filler.repeat(3)
  const raw = [head1 + tail, head2 + tail].join('\n')
  const line1 = `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。`
  const line2 = `[2] 第二行也没有标点。结论是：这样做没有用，${tail}。`
  const polishedOk = `${line1}\n${line2}`
  // ① 正常：补标点、行数不变，而且一行都没有改字（骨架 = 去掉标点后的文字）
  const call = async (kind, prompt) => {
    assert.match(kind, /视频字幕断句/)
    assert.match(prompt, /共 2 行/, '提示词要告诉模型一共几行（行数就是时间戳的对应关系）')
    return polishedOk
  }
  const ok = await polishOnly(call, raw)
  assert.equal(ok.split('\n').length, 2, '行数必须和原稿一致：行号 = 字幕段号')
  assert.match(ok, /话题，我们接着/)
  assert.match(ok, /结论是：这样做没有用/)
  // ② 某一行被"改写"（加了字/换了词）→ 只有那一行退回原文，其余照用
  const rewritten = await polishOnly(
    async () => `${line1}\n[2] 第二行，我觉得。${tail}。`, raw)
  assert.equal(rewritten.split('\n')[0], line1.slice(4), '没被改的行走润色结果')
  assert.equal(rewritten.split('\n')[1], raw.split('\n')[1], '内容对不上的行必须退回原文，不能把改写当原文')
  // ②b 模型把一行拆成几句（同一行号出现多次）→ 按顺序拼回原行，仍算润色成功
  //     （长行 400 字硬塞成一行最容易让模型"帮忙改写"，允许拆句正是为了绕开它）
  const split = await polishOnly(async () =>
    `[1] 第一行没有标点。\n[1] 今天我们来聊一个话题，\n[1] ${tail}。\n[2] 第二行也没有标点。结论是：这样做没有用，${tail}。`, raw)
  assert.equal(split.split('\n').length, 2, '拆句拼回来仍是两行')
  assert.equal(split.split('\n')[0], `第一行没有标点。今天我们来聊一个话题，${tail}。`)
  // ③ 模型少给一行 → 缺的那行退回原文
  const short = await polishOnly(async () => line1, raw)
  assert.equal(short.split('\n')[1], raw.split('\n')[1])
  // ④ 模型调用失败 → 返回空串（调用方按原字幕读），不抛异常
  assert.equal(await polishOnly(async () => { throw Error('model down') }, raw), '')
  // ⑤ 用户点停止 → 把停止抛出去，不能当成"润色失败"
  await assert.rejects(
    polishOnly(async () => { const e = Error('stopped'); e.code = 'COREAD_USER_STOPPED'; throw e }, raw),
    /stopped/,
  )
  // ⑥ 很短的文本不值得多花一次调用
  let called = 0
  assert.equal(await polishOnly(async () => { called++; return polishedOk }, '短'), '')
  assert.equal(called, 0)
  // ⑦ 长稿要分块调用：一次调用的输出顶不住 1 小时视频（上万字），但每块内部仍守行数不变
  const longLines = Array.from({ length: 10 }, (_, i) => '第' + (i + 1) + '段话' + '我们把这件事讲清楚'.repeat(90))
  let chunkCalls = 0
  const chunked = await polishOnly(async (kind, prompt) => {
    chunkCalls++
    const body = prompt.split('输入（共 ')[1] || ''
    const gotLines = body.split('\n')
      .filter((l) => /^\s*\[\d+\]/.test(l))
      .map((l) => l.replace(/^\s*\[\d+\]\s*/, ''))
    return gotLines.map((l, i) => `[${i + 1}] ${l}。`).join('\n')
  }, longLines.join('\n'))
  assert.equal(chunked.split('\n').length, longLines.length, '分块拼回来行数仍要一致')
  assert.ok(chunked.split('\n').every((l) => l.endsWith('。')))
  assert.ok(chunkCalls > 1, '长稿应分多次调用，不能硬顶一次输出上限：' + chunkCalls)
})

test('视频错字修正档：每一处改动独自核对（替换不设整行总预算）；白名单虚字可删，删别的字或改动太密退回原文', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  const typo = '这一步他印证了列宁的另一层判断' + tail   // 识别错字：他 → 它
  const raw = [clean, typo].join('\n')
  let loosePrompt = ''
  const calls = []
  const call = async (kind, prompt) => {
    calls.push(kind)
    // 第一档：第一行正常补标点；第二行"帮忙"加了字 → 严格档必须拒它
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步他印证了列宁的另一层判断，另外还有别的意思，${tail}。`
    }
    // 第二档：把错字"他"换成"它"，字数不变 → 应该被接受
    loosePrompt = prompt
    return `[1] 这一步它印证了列宁的另一层判断，${tail}。`
  }
  const polished = await polishOnly(call, raw)
  assert.equal(calls.length, 2, '第一档拒了才进第二档：' + calls.join(','))
  assert.match(loosePrompt, /明显的识别错字/, '第二档要用允许改错字的提示词')
  assert.match(loosePrompt, /于、之、而、其、所、以、就、都、也、还、又、便、即、的、着、地、得/, '第二档要把完整白名单写给模型')
  const out = polished.split('\n')
  assert.equal(out.length, 2, '行数不变')
  assert.match(out[1], /^这一步它印证了列宁/, '明显的识别错字应被修正：' + out[1])
  // 第二档想改太多字（超 2% 预算）→ 退回原文
  const tooMuch = typo.split('').map((c, i) => (i % 3 === 0 && /[\u4e00-\u9fa5]/.test(c) ? '某' : c)).join('')
  const many = await polishOnly(async (kind, prompt) => (prompt.includes('明显的识别错字')
    ? `[1] ${tooMuch}。`
    : `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] ${typo}，另外还有别的意思。`), raw)
  assert.equal(many.split('\n')[1], typo, '改动太密的行必须退回原文')
})

test('视频错字修正档：允许删 1 个多余虚字（如"移至于"的"于"），但白名单外的字不许删', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  // 真实症状：模型把「此案」改「此岸」同时删掉「移至于彼岸」里多出来的「于」——旧规则整行退回
  const raw2 = '这一步他印证了列宁的另一层判断被移至于彼岸加以兑现' + tail
  const raw = [clean, raw2].join('\n')
  let looseCalls = 0
  const polished = await polishOnly(async (kind, prompt) => {
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步它印证了列宁的另一层判断被移至于彼岸加以兑现，${tail}。`
    }
    looseCalls++
    return `[1] 这一步它印证了列宁的另一层判断被移至彼岸加以兑现，${tail}。`
  }, raw)
  const out = polished.split('\n')
  assert.equal(looseCalls, 1, '第一版宽松档就收下，不该再重试')
  assert.match(out[1], /^这一步它印证了列宁的另一层判断被移至彼岸/, '换 1 个字 + 删 1 个多余虚字应被收下：' + out[1])
  assert.doesNotMatch(out[1], /移至于/, '多出来的"于"应被删掉')
  // 白名单外的字（否定词"不"）不许删：删了会翻句意，整行退回原文
  const deny = '这一步他印证了列宁不能离开的另一层判断' + tail
  const rawDeny = [clean, deny].join('\n')
  const calls = []
  const denyPolished = await polishOnly(async (kind, prompt) => {
    calls.push(kind)
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步它印证了列宁能离开的另一层判断，${tail}。`
    }
    // 第一版宽松档和重试档都交这个删了"不"的版本 → 两次都应拒
    return `[1] 这一步它印证了列宁能离开的另一层判断，${tail}。`
  }, rawDeny)
  assert.equal(denyPolished.split('\n')[1], deny, '删否定词必须退回原文')
  assert.equal(calls.filter(k => k === '视频字幕错字修正重试').length, 1, '第二档失败要再重试一次：' + calls.join(','))
})

test('视频错字修正档：每一处改动独自核对——多处孤立改字 + 1 处白名单删字都能收，不按整行总数卡', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const full = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + full
  // 三处孤立错字（中间隔着大段原文）+ 删除 1 个多余「于」：旧规则按整行"1 替换"算会整行拒
  const raw2 = '开头他' + full + '中间与' + full + '继续他' + full + '最后移至于彼岸加以兑现'
  const better = '开头它' + full + '中间于' + full + '继续它' + full + '最后移至彼岸加以兑现'
  const raw = [clean, raw2].join('\n')
  const calls = []
  const polished = await polishOnly(async (kind, prompt) => {
    calls.push(kind)
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${full}。\n[2] 开头它${full}中间与${full}继续他${full}最后移至于彼岸加以兑现。`
    }
    return `[1] ${better}。`
  }, raw)
  assert.equal(calls.length, 2, '逐处核对通过就收，不用重试：' + calls.join(','))
  const line2 = polished.split('\n')[1]
  assert.match(line2, /^开头它/, '第一处孤立错字被改：' + line2)
  assert.match(line2, /中间于/, '第二处孤立错字被改')
  assert.match(line2, /继续它/, '第三处孤立错字被改')
  assert.match(line2, /最后移至彼岸/, '多余的「于」被删')
  assert.doesNotMatch(line2, /移至于/, '删掉的是白名单虚字')
})

test('视频错字修正档：改动太密（像整句改写）或往原文里插字，仍然退回原字幕', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  const typo = '这一步他印证了列宁的另一层判断' + tail
  const raw = [clean, typo].join('\n')
  // 每隔 2 个字改一处：不是"孤立的一处修改"，整行拒
  const dense = typo.split('').map((c, i) => (i % 3 === 0 && /[\u4e00-\u9fa5]/.test(c) ? '某' : c)).join('')
  const denseOut = await polishOnly(async (kind, prompt) => {
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] ${dense}。`
    }
    return `[1] ${dense}。`
  }, raw)
  assert.equal(denseOut.split('\n')[1], typo, '密集改字必须退回原字幕')
  // 往行里插字（补全名句/加解释）：骨架变长，一律拒；重试版继续插字也应拒 → 退回原字幕
  const inserted = await polishOnly(async (kind, prompt) => {
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步他印证了列宁的另一层判断，另外还有别的意思，${tail}。`
    }
    return `[1] 这一步它印证了列宁的另一层判断，另外还有别的意思，${tail}。`
  }, raw)
  assert.equal(inserted.split('\n')[1], typo, '插字必须退回原字幕')
})


test('视频错字修正档：第一版没对齐的行重试一次，重试对齐了就收（不再整行退回原字幕）', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  const typo = '这一步他印证了列宁的另一层判断' + tail
  const raw = [clean, typo].join('\n')
  const calls = []
  let retryPrompt = ''
  const polished = await polishOnly(async (kind, prompt) => {
    calls.push(kind)
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步他印证了列宁的另一层判断，另外还有别的意思，${tail}。`
    }
    if (kind === '视频字幕错字修正重试') {
      retryPrompt = prompt
      return `[1] 这一步它印证了列宁的另一层判断，${tail}。`
    }
    // 第一版宽松档故意多改：动作太多 → 应被拒，进入重试档
    return `[1] 这一步它印证了列宁的另一层判断，另外还有别的意思，${tail}。`
  }, raw)
  assert.deepEqual(calls, ['视频字幕断句', '视频字幕错字修正', '视频字幕错字修正重试'], '第一档→第二档→重试档：' + calls.join(','))
  assert.match(retryPrompt, /上一版没有被采用/, '重试档要告诉模型上一版差在哪')
  assert.match(polished.split('\n')[1], /^这一步它印证了列宁/, '重试对齐后应被收下：' + polished.split('\n')[1])
})

test('视频字幕纯标点兜底：改错字两档都失败后，再试一次只补标点（不改字）', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  const typo = '这一步他印证了列宁的另一层判断' + tail
  const raw = [clean, typo].join('\n')
  const calls = []
  let fallbackPrompt = ''
  const polished = await polishOnly(async (kind, prompt) => {
    calls.push(kind)
    if (kind === '视频字幕纯标点兜底') {
      fallbackPrompt = prompt
      return `[1] 这一步他印证了列宁的另一层判断，${tail}。`
    }
    if (!prompt.includes('明显的识别错字')) {
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步它印证了列宁的另一层判断，${tail}。`
    }
    // 宽松档和重试档都多插了字 → 两次都拒
    return `[1] 这一步它印证了列宁的另一层判断，另外还有别的意思，${tail}。`
  }, raw)
  assert.deepEqual(calls, ['视频字幕断句', '视频字幕错字修正', '视频字幕错字修正重试', '视频字幕纯标点兜底'],
    '两档都失败才进纯标点兜底：' + calls.join(','))
  assert.match(fallbackPrompt, /一个字都不许改/, '兜底提示要明确禁止改字')
  assert.doesNotMatch(fallbackPrompt, /明显的识别错字/, '兜底只能给严格提示词')
  assert.match(polished.split('\n')[1], /^这一步他印证了列宁/, '兜底收下标点版本（保留原字"他"）')
})


test('视频润色改动台账：收下的替换/删字与被拒的改动都记下来（原始行 + 操作明细）', async () => {
  const filler = '我们接着把这件事的来龙去脉讲清楚因为很多人一直误解了这一层意思'
  const tail = filler.repeat(3)
  const clean = '第一行没有标点今天我们来聊一个话题' + tail
  const typo = '这一步他印证了列宁的另一层判断被移至于彼岸加以兑现' + tail
  const raw = [clean, typo].join('\n')
  const rows = []
  const call = async (kind, prompt) => {
    if (!prompt.includes('明显的识别错字')) {
      // 第一档：第二行改了字 → 被拒，但要记进台账
      return `[1] 第一行没有标点。今天我们来聊一个话题，${tail}。\n[2] 这一步它印证了列宁的另一层判断被移至于彼岸加以兑现，${tail}。`
    }
    // 第二档：换 1 个字 + 删 1 个白名单虚字 → 收下
    return `[1] 这一步它印证了列宁的另一层判断被移至彼岸加以兑现，${tail}。`
  }
  await polishVideoTranscript(call, raw, () => {}, { reflow: false, audit: batch => rows.push(...batch) })
  assert.equal(rows.length, 2, '一行被拒 + 一行收下：' + JSON.stringify(rows.map(r => r.stage)))
  const strict = rows.find(r => r.stage === '补标点')
  assert.equal(strict.accepted, false)
  assert.equal(strict.line, 2)
  assert.match(strict.reason, /严格档/)
  assert.equal(strict.ops.substitutions.length, 1, '台账要写明换了哪个字')
  assert.equal(strict.ops.substitutions[0].from, '他')
  const loose = rows.find(r => r.stage === '错字修正')
  assert.equal(loose.accepted, true)
  assert.equal(loose.line, 2)
  assert.deepEqual(loose.deletions, ['于'], '删掉的字要记下来')
  assert.equal(loose.raw, typo)
})

test('润色台账落盘：JSONL 追加；空批次不建文件、不影响任何流程', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { appendPolishAudit } = await import('../lib/polish-audit.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-polish-audit-'))
  try {
    const file = path.join(dir, 'audit.jsonl')
    appendPolishAudit([{ stage: '错字修正', line: 1, accepted: true }], file)
    appendPolishAudit([{ stage: '错字修正重试', line: 2, accepted: false }], file)
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(rows.map(r => r.stage), ['错字修正', '错字修正重试'])
    const before = fs.statSync(file).size
    appendPolishAudit([], file)
    assert.equal(fs.statSync(file).size, before, '空批次不写任何东西')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('视频段落重排：只动换行不动字；模型改字就退回按句子分段', async () => {
  // 模拟真实症状：语音停顿切出来的行，短的有半句、长的几百字
  const longRun = '我们接着把这件事讲清楚因为很多人一直误解了这一层意思。'.repeat(12)
  const text = `相较之下，\n${longRun}\n最后一句收尾。`
  // ① 模型正常：只加段落空行，一个字不改 → 采用
  const ok = await reflowVideoText(async (kind, prompt) => {
    assert.match(kind, /视频段落重排/)
    const src = prompt.split('原文：').pop().trim()
    const parts = src.split('\n')
    return parts.map((p) => p.trim()).filter(Boolean).join('\n\n')
  }, text)
  const paras = ok.split(/\n\s*\n/)
  assert.ok(paras.length >= 2, '应重排成多个自然段：' + JSON.stringify(paras.map((p) => p.slice(0, 10))))
  assert.equal(paras.join('').replace(/[\s\p{P}]/gu, ''), text.replace(/[\s\p{P}]/gu, ''), '重排不得改动任何字')
  assert.ok(ok.split(/\n\s*\n/).every((p) => p.length <= 420), '单段不该超过 420 字：' + ok.split(/\n\s*\n/).map((p) => p.length))
  // ② 模型"帮忙"加了字 → 不采用，退回确定性分段（结果里不能出现模型加的字）
  const bad = await reflowVideoText(async () => '模型自己加了一句。' + text, text)
  assert.doesNotMatch(bad, /模型自己加的/)
  assert.ok(bad.includes('我们接着把这件事讲清楚'), '兜底分段必须保留原文')
  // ③ 调用失败 → 兜底分段，不抛
  const failed = await reflowVideoText(async () => { throw Error('model down') }, text)
  assert.ok(failed.length > 0)
})

test('接收端落库不许丢掉视频代读的 scope/text/title', async () => {
  /**
   * 2026-12 实报：视频代读一点就失败，报的还是"请选择正文"。
   * 根因不在代读逻辑，而在 receiver 的 /chat **字段白名单**：scope 只认
   * selection/chapter/article/onward，视频的 scope/text/title 全被吃掉，
   * agent 从库里读到的请求当然就"没有正文"。
   *
   * 这条测试盯的就是那几行白名单：以后谁再往里加 scope，必须把配套字段一起带上。
   */
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const src = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')
  assert.match(src, /'selection', 'chapter', 'article', 'onward', 'video', 'note'/, '必须识别视频和笔记范围')
  assert.match(src, /\['video', 'note'\]\.includes\(data\.guidedReading\.scope\)[\s\S]{0,200}text:[\s\S]{0,100}title:/,
    '视频和笔记的正文和标题必须保留')
  // 视频对话不是书：/books 列表必须排除 video_ 前缀（2026-12 用户实报"视频被归到书籍列表下面"）
  assert.match(src, /!\/\^video_\/\.test\(b\.base\)/, '/books 不许把视频代读对话当书列出来')
  assert.match(src, /'\/video-conversations'/, '视频代读要有自己的列表入口')
})

test('B站图文代读也进视频代读队列：待进行情、入队和旧稿替换都认 article', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const receiver = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')
  const store = fs.readFileSync(path.join(root, 'agent', 'lib', 'chat-store.js'), 'utf8')
  assert.match(receiver, /\.guidedReading\.scope'\) IN \('video', 'note', 'article'\)/,
    '侧栏列表等待办状态时必须把 article 算进去')
  assert.match(receiver, /\['video', 'note', 'article'\]\.includes\(guidedReading\?\.scope\)/,
    'article 请求要进视频代读队列，重读时才不会叠出多份挂起')
  assert.match(store, /\.guidedReading\.scope'\) IN \('video', 'note', 'article'\)/, '队列去重要认 article')
  assert.match(store, /IN \('整个视频', '整条笔记', '指定文章'\)/, '重读时要替换上一版图文结果')
})

test('整条笔记：保留小红书正文和原出处，使用图文代读范围', async () => {
  const sourceUrl = 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa'
  const request = { scope: 'note', title: '笔记标题', text: '第一段正文。\n\n第二段正文。', sourceUrl }
  const source = await resolveReadingSource(request, {}, {
    loadUrl: () => assert.fail('正文已经由扩展读取'),
  })
  assert.equal(source.scope, '整条笔记')
  assert.equal(source.text, request.text)
  assert.equal(source.url, sourceUrl)
  await assert.rejects(resolveReadingSource({ ...request, text: '' }, {}), /正文还没有取到/)
})

test('旧讨论回读只交原始问答和出处，不交模型生成的目录表述', () => {
  const raw = rawReadingDiscussion({ id: 'old', point: '不能冒充记忆的模型标题', descriptions: ['模型摘要'], discussions: [
    { question: '模型归纳的问题', book: '大国大城', excerpts: [{ q: '用户的真实问题', a: 'AI的回答' }] },
  ] })
  assert.deepEqual(raw.discussions[0].exchanges, [{ user: '用户的真实问题', assistant: 'AI的回答', questionId: 1 }])
  assert.doesNotMatch(JSON.stringify(raw), /模型/)
})

test('提问编号跨章节连续，跳过无用户提问的轮次；按编号取整条提问，不采纳模型夹带文字', () => {
  const raw = rawReadingDiscussion({ id: 'old', discussions: [
    { excerpts: [{ q: '', a: '只有 AI 回答' }, { q: '第一条提问', a: '答复' }] },
    { excerpts: [{ q: '[引用]《书》\n> "书摘"\n\n第二条提问，保留整句？', a: '答复' }] },
  ] })
  assert.equal(raw.discussions[0].exchanges[0].questionId, undefined)
  assert.equal(raw.discussions[0].exchanges[1].questionId, 1)
  assert.equal(raw.discussions[1].exchanges[0].questionId, 2)
  const value = { kind: 'read', title: '要点', reason: '核对', body: '你问过：[用户原话]',
    usedDiscussionIds: ['old'], memories: [{ id: 'old', questionId: 2, userQuote: '模型编的文字' }] }
  const ctx = { bite: { from: 1, to: 1 }, number: 1, discussions: [raw], sources: [],
    budget: { title: 24, reason: 40, body: 200, sourceChars: 200 } }
  const result = validateReadingBite(JSON.stringify(value), ctx)
  assert.deepEqual(result.userQuotes, ['第二条提问，保留整句？'])
  assert.doesNotMatch(result.body, /模型编的文字|书摘|第一条提问/)
  for (const questionId of [0, -1, 3, '2', 1.5]) {
    assert.throws(() => validateReadingBite(JSON.stringify({ ...value,
      memories: [{ id: 'old', questionId }] }), ctx), /questionId/)
  }
})

test('旧材料诊断保留拒用理由、漏填和查找失败，均不额外请求或把理由写进正文', async () => {
  const source = '这里说明地方政策为什么有执行阻力，以及理解这个问题需要注意哪些区别。'
  const node = { id: 'old', discussions: [{ excerpts: [{ q: '旧提问', a: '旧解释' }] }] }
  for (const mode of ['reject', 'missing', 'retrieval-error']) {
    const events = []
    let drafts = 0
    for await (const _ of runGuidedReading({ prepareDiscussionReports: preparedReports, request: { input: source }, message: {},
      onEvent: e => events.push(e), nodeOf: () => node,
      retrieve: async () => {
        if (mode === 'retrieval-error') throw Error('查找不可用')
        return [{ id: 'old', score: .9 }]
      }, complete: async ({ kind }) => {
        if (kind === '代读分段') return segmentJson(source, [{ from: 1, to: 1, claim: '地方执行阻力' }])
        drafts++
        return JSON.stringify({ kind: 'pass', title: '标题'.repeat(25), reason: '取舍理由'.repeat(15), body: '这是关于执行阻力的解释。',
          usedDiscussionIds: [], ...(mode === 'reject' ? { discussionDecisions: [
            { id: 'old', used: false, quotedQuestion: false, reason: '旧讨论只谈成本，没有解释本段的执行问题' },
          ] } : {}) })
      } })) { /* 跑完 */ }
    assert.equal(drafts, 1)
    const input = events.find(e => e.kind === '代读旧讨论输入').data
    const choice = events.find(e => e.kind === '代读旧讨论选择理由').data
    assert.equal(input.retrievalStatus, mode === 'retrieval-error' ? 'error' : 'ok')
    if (mode === 'reject') {
      assert.equal(choice.decisions[0].used, false)
      assert.match(choice.decisions[0].reason, /没有解释/)
    } else assert.equal(choice.status, 'missing')
    if (mode === 'missing') assert.deepEqual(choice.missingDiscussionIds, ['old'])
    const section = events.find(e => e.type === 'guided-reading').meta.sections[0]
    assert.equal(section.discussionDecisions, undefined)
    assert.doesNotMatch(section.body, /旧讨论只谈成本/)
  }
})

test('导言复用最后一段调用，收到已写讲解及选用的读者历史报告，不再只展示作者主旨', async () => {
  const source = '作者先给判断标准。\n\n作者接着举例。'
  const node = { id: 'past', discussions: [{ excerpts: [{ q: '标准怎样检验？', a: '需要实际依据。' }] }] }
  for (const intro of ['对你而言，能拿走的是这条标准；它仍没回答你追问的检验依据，概括即可。', undefined]) {
    const events = [], calls = []
    for await (const _ of runGuidedReading({ request: { input: source }, message: {},
      retrieve: async () => [{ id: 'past', score: .9 }], nodeOf: () => node,
      prepareDiscussionReports: async ({ discussions }) => ({ discussions, notice: '', reports: [
        { id: 'past', report: '用户明确追问标准怎样检验，助手提出要看实际依据，未记录用户接受。', questionIds: [1] },
      ] }), onEvent: e => events.push(e),
      complete: async ({ kind, messages }) => {
        calls.push(kind)
        if (kind === '代读分段') return segmentJson(source, [{ from: 1, to: 1, claim: '判断标准' }, { from: 2, to: 2, claim: '举例' }], { overall: '作者在讲标准。' })
        if (kind === '代读全文概括') return { kind: 'pass', title: '全文概括', body: '这里有标准和例子，但缺少检验依据。' }
        const material = materialOf(messages[0].content)
        if (material.claim === '判断标准') {
          assert.equal(material.readerOverview, undefined)
          return JSON.stringify({ kind: 'pass', title: '标准', reason: '概括即可', body: '作者给出标准，却没说明检验依据。', usedDiscussionIds: ['past'] })
        }
        assert.match(messages[0].content, /先直接回答“这篇值不值得你花时间”/)
        assert.match(messages[0].content, /不要求在导言回忆旧问题/)
        assert.match(messages[0].content, /body 本身就是取舍说明/)
        assert.deepEqual(material.readerOverview.sections, [{ claim: '判断标准' }, { claim: '举例' }])
        assert.match(material.readerOverview.reports[0].report, /未记录用户接受/)
        return JSON.stringify({ kind: 'pass', title: '举例', reason: '只是说明', body: '随后用例子说明。', usedDiscussionIds: [], readerIntroduction: intro })
      } })) {}
    assert.deepEqual(calls, ['代读分段', '代读段落观点', '代读段落观点', '代读全文概括'], '两段都带过只合写一次，不新增导言请求，也不因漏填导言重写正文')
    const meta = events.find(e => e.type === 'guided-reading').meta
    assert.equal(meta.introduction, intro || '', '漏填读者判断时，不把作者摘要冒充导言')
    assert.equal(events.find(e => e.kind === '代读面向读者的导言').data.status, intro ? 'reported' : 'missing')
  }
})

test('分段只认切点编号：不抄原文、按编号切、区间自动闭合（2026-12-11 改）', () => {
  // 每个定位单元按句末标点切；这里用换行让"一句 = 一个单元"，方便数编号。
  const source = { text: '第一句是铺垫。\n第二句是提问吗？\n第三句作出回答。\n另一个观点在这里。' }
  const ok = validateReadingPoints(JSON.stringify({
    overall: '全文主旨',
    structure: '开头铺垫，中间问答，结尾观点。',
    points: [
      { cut: 1, claim: '甲主张', note: '铺垫和问答' },
      { cut: 3, claim: '乙主张', check: { query: '乙 数据' } },
    ],
  }), source)
  assert.equal(ok.overall, '全文主旨')
  assert.equal(ok.parts.length, 2)
  assert.deepEqual(ok.parts.map(p => [p.from, p.to]), [[1, 2], [3, 4]], '一段 = 单元编号区间：第一块从 1 号起，到第 2 块切点前结束')
  assert.equal(ok.units.length, 4, '定位单元要保持句子级，不能合并成"每段一个大单元"')
  assert.deepEqual(ok.units.map(u => u.text),
    ['第一句是铺垫。', '第二句是提问吗？', '第三句作出回答。', '另一个观点在这里。'])
  assert.equal(ok.parts[0].note, '铺垫和问答')
  assert.equal(ok.parts[1].check.query, '乙 数据', 'check 跟着这一块走')
  // 存进 guidedReading 的形状必须能原样被结果页还原（2026-12-11 实报"还是点不开"）：
  // 结果页的 readingBlocks 按"units 逐字、按顺序出现在 sourceText 里"算偏移；
  // 这里曾把 units 换成拼起来的段文本，页面上线即 400"原文定位不完整"。
  const reading = { sourceText: source.text, units: ok.units.map(u => u.text),
    sections: ok.parts.map((p, i) => ({ kind: 'pass', from: p.from, to: p.to, title: `第${i + 1}块`, reason: '测试', body: '正文。' })) }
  const blocks = readingBlocks(reading)
  const sourceBlocks = blocks.filter(b => b.kind === 'source')
  assert.equal(sourceBlocks.length, 2)
  assert.equal(sourceBlocks[0].text, '第一句是铺垫。\n第二句是提问吗？', '第一段原文 = 1～2 号单元')
  assert.equal(sourceBlocks[1].text, '第三句作出回答。\n另一个观点在这里。', '第二段原文 = 3～4 号单元')

  const points = (...ps) => JSON.stringify({ points: ps })
  // 没给编号（老格式 first/last、或模型漏了 cut）→ 拒绝，并且说清要填什么
  assert.throws(() => validateReadingPoints(points({ claim: '甲', first: '第一句是铺垫。', last: '第三句作出回答。' }), source), /起始单元号/)
  // 第一块不从 1 号开始 → 拒绝（前面那段没人认领）
  assert.throws(() => validateReadingPoints(points(
    { cut: 2, claim: '甲' },
  ), { text: '甲。\n乙。\n丙。' }), /第一块必须从第 1 号单元开始/)
  // 切点不递增（两块抢同一个单元）→ 拒绝
  assert.throws(() => validateReadingPoints(points(
    { cut: 1, claim: '甲' }, { cut: 1, claim: '乙' },
  ), source), /严格递增/)
  // 切点越界 → 拒绝
  assert.throws(() => validateReadingPoints(points(
    { cut: 1, claim: '甲' }, { cut: 99, claim: '乙' },
  ), source), /超出范围/)
  assert.throws(() => validateReadingPoints(points({ cut: 1, claim: '  ' }), source), /主张/)
  assert.throws(() => validateReadingPoints(JSON.stringify({}), source), /没有 points/)
})

test('观点归属：只收原文里逐字有的引述，编的丢掉；speaker/stance 归一', () => {
  const sourceText = '他是这样说的："对敌人的仁慈就是对自己的残忍"。自封教员派的先生们说斯大林扩大了敌我矛盾。作者反驳说这不对。'
  const raw = JSON.stringify({ citations: [
    { quote: '对敌人的仁慈就是对自己的残忍', speaker: '教员', stance: '支持' },
    { quote: '原文里没有这一句', speaker: '某人', stance: '批驳' },
    { quote: '自封教员派的先生们说斯大林扩大了敌我矛盾。', speaker: '自封教员派', stance: '胡说' },
  ] })
  const got = validateCitations(raw, sourceText)
  assert.equal(got.length, 2, '编的句子要丢掉')
  assert.equal(got[0].speaker, '教员')
  assert.equal(got[0].stance, '支持')
  assert.equal(got[1].stance, '转述', '不在 支持/批驳/转述/举例 里的 stance 归一为转述')
  assert.ok(got[0].start >= 0 && got[0].end > got[0].start, '要带着原文偏移，逐段写作时按段过滤')
  assert.deepEqual(validateCitations('{}', sourceText), [])
  assert.deepEqual(validateCitations('不是 JSON', sourceText), [])
  // 新 schema：first/last 起止句（整段引述），程序把中间整段都算进来
  const span = validateCitations(JSON.stringify({ citations: [{ speaker: '毛泽东', stance: '支持',
    first: '他是这样说的："对敌人的仁慈就是对自己的残忍"', last: '作者反驳说这不对。' }] }), sourceText)
  assert.equal(span.length, 1)
  assert.equal(span[0].quote, '他是这样说的："对敌人的仁慈就是对自己的残忍"。自封教员派的先生们说斯大林扩大了敌我矛盾。作者反驳说这不对。')
  assert.equal(span[0].speaker, '毛泽东')
})

test('引导语后的续引：程序补"教员说的明明白白，……"后面漏掉的引文', () => {
  const forwardSource = '引文甲。教员说的明明白白，续引乙。续引丙。\n\n作者的话。'
  const forward = validateCitations(JSON.stringify({ citations: [{ speaker: '教员', stance: '支持', first: '引文甲。', last: '引文甲。' }] }), forwardSource)
  assert.deepEqual(forward.map(c => c.quote), ['引文甲。', '续引乙。续引丙。'], '把引导语后的续引补成一条，且不吞作者的话')
  const backwardSource = '教员早已告诉过我们，转述甲。引文乙。'
  const backward = validateCitations(JSON.stringify({ citations: [{ speaker: '教员', stance: '支持', first: '引文乙。', last: '引文乙。' }] }), backwardSource)
  assert.deepEqual(backward.map(c => c.quote), ['转述甲。引文乙。'], '把引述开始前的转述句补上（紧挨着会并成一条）')
  // 别的说话人的引导语不能套到这条引述上
  const other = validateCitations(JSON.stringify({ citations: [{ speaker: '教员', stance: '支持', first: '引文甲。', last: '引文甲。' }] }), '引文甲。赫鲁晓夫说的明明白白，续引乙。')
  assert.equal(other.length, 1, '引导语里的人与引述 speaker 不一致时不要补')
})

test('观点归属单独一次调用：先标出整段引述，分段只负责分块', async () => {
  const quoted = '对敌人的仁慈就是对自己的残忍'
  const source = [
    '作者先说自己的看法。' + '甲'.repeat(180) + `他还引了教员的话：「${quoted}」。` + '乙'.repeat(80),
    '这一段是作者自己的判断。' + '丙'.repeat(220),
  ].join('\n\n')
  assert.ok(source.length > 300)
  const units = readingUnits(source)
  const parts = [{ from: 1, to: 2, claim: '作者引述并支持教员的判断' }, { from: 3, to: units.length, claim: '作者自己的判断' }]
  const segmentPrompts = [], partPrompts = [], kinds = [], events = []
  const gen = runGuidedReading({ request: { input: source }, message: {}, attribution: true,
    onEvent: e => events.push(e),
    complete: async ({ kind, messages }) => {
      kinds.push(kind)
      if (kind === '观点归属') {
        return JSON.stringify({ citations: [{ speaker: '教员', stance: '支持', first: quoted, last: quoted }] })
      }
      if (kind === '代读分段') {
        segmentPrompts.push(messages[0].content)
        return segmentJson(source, parts)
      }
      assert.equal(kind, '代读段落观点')
      partPrompts.push(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  assert.equal(kinds.filter(k => k === '观点归属').length, 1, '归属单独调一次')
  assert.equal(kinds.filter(k => k === '代读分段').length, 1)
  assert.match(segmentPrompts[0], /"citations"/, '分段材料带上已标好的引述，claim 才能写对归属')
  assert.doesNotMatch(segmentPrompts[0], /输出 JSON：\{"overall":"…","structure":"…","citations"/, '分段自己不再产出引述')
  assert.equal(partPrompts.length, 2)
  assert.match(partPrompts[0], /"speaker":"教员"/, '引述所在的这一段要带 citation')
  assert.match(partPrompts[0], /不能当作者的话/)
  assert.doesNotMatch(partPrompts[1], /"speaker":"教员"/, '不在这段原文里的引述不带进来')
  // 页面展开原文时要标出"哪几句是作者引述的别人观点"：引述带原文绝对偏移挂到对应段
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.equal(sections[0].citations?.length, 1)
  assert.deepEqual({ speaker: sections[0].citations[0].speaker, stance: sections[0].citations[0].stance },
    { speaker: '教员', stance: '支持' })
  assert.ok(sections[0].citations[0].quote.startsWith(quoted), '引述原文以 model 给的整段为起点（末尾标点会一起包进来）')
  assert.ok(Number.isInteger(sections[0].citations[0].start) && sections[0].citations[0].end > sections[0].citations[0].start,
    '要带原文偏移，页面才能把引述句标出来')
  assert.equal(sections[1].citations, undefined)
})

test('引述核查：搜原话 → 核真伪/断章取义/语境，结论带进写作和页面', async () => {
  const quoted = '对敌人的仁慈就是对自己的残忍'
  const source = [
    '作者先说自己的看法。' + '甲'.repeat(180) + `他还引了教员的话：「${quoted}」。` + '乙'.repeat(80),
    '这一段是作者自己的判断。' + '丙'.repeat(220),
  ].join('\n\n')
  const units = readingUnits(source)
  const parts = [{ from: 1, to: 2, claim: '作者引述教员' }, { from: 3, to: units.length, claim: '作者自己的判断' }]
  const partPrompts = [], searchQueries = [], kinds = [], events = []
  const gen = runGuidedReading({ request: { input: source }, message: {}, attribution: true,
    onEvent: e => events.push(e),
    search: async (queries) => {
      searchQueries.push(queries)
      return { items: [{ n: 1, title: '毛泽东选集', text: '对敌人的仁慈就是对自己的残忍', url: 'https://example.com/m' }], stats: {} }
    },
    complete: async ({ kind, messages }) => {
      kinds.push(kind)
      if (kind === '观点归属') {
        return JSON.stringify({ citations: [{ speaker: '教员', stance: '支持', first: quoted, last: quoted }] })
      }
      if (kind === '引述核查') {
        assert.match(messages[0].content, /对敌人的仁慈就是对自己的残忍/, '引述核查要把原话拿去搜')
        return { checks: [{ id: 'Q1', status: '疑似断章取义', sourceIds: [1], finding: '原文后半句被截掉，原意相反。' }] }
      }
      if (kind === '代读分段') return segmentJson(source, parts)
      assert.equal(kind, '代读段落观点')
      partPrompts.push(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const checkKinds = kinds.filter(k => k === '引述核查')
  assert.equal(checkKinds.length, 1, '有引述且有搜索时核一次')
  assert.equal(searchQueries.length, 1)
  assert.match(searchQueries[0][0], /对敌人的仁慈就是对自己的残忍/, '搜索词就是引述原话')
  assert.match(partPrompts[0], /疑似断章取义/, '核查结论要随这一段交给写作者')
  assert.match(partPrompts[0], /原文后半句被截掉/, 'finding 也要带进材料')
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.deepEqual(sections[0].citations[0].check, { status: '疑似断章取义', finding: '原文后半句被截掉，原意相反。（来源：毛泽东选集）', sourceIds: [1] },
    '核查结论随结果保存，页面悬停要显示')
  assert.equal(sections[1].citations, undefined)
})

test('一段校验：字段必填、不按篇幅拒收、旧讨论和来源不许编；原话由程序插入', () => {
  const discussions = [{
    id: 'old',
    discussions: [{ exchanges: [{ user: '[引用]《书》\n> "书中作者的话"\n\n我的真实疑问', assistant: 'AI给的解释' }] }],
  }]
  const bite = { from: 1, to: 1 }
  const base = { kind: 'pass', title: '机制', reason: '只交代背景', body: '正文。[1]' }
  const budget = { title: 24, reason: 40, body: 40, sourceChars: 200 }
  const check = (value, extra = {}) => validateReadingBite(JSON.stringify(value), { bite, number: 1, sources: [{ n: 1 }], discussions, budget, ...extra })
  const section = check(base)
  assert.equal(section.from, 1)
  assert.equal(section.body, '正文。[1]')
  // 来源编号 [n1] 归一为 [1]；作者章节号不受影响
  assert.equal(check({ ...base, body: '正文。[n1]' }).body, '正文。[1]')
  assert.match(check({ ...base, body: '第十一点（原文第九点）提出新问题。[1]' }).body, /^第九点/)
  assert.throws(() => check({ ...base, title: ' ' }), /缺少标题/)
  assert.throws(() => check({ ...base, kind: 'skip' }), /pass\/read/)
  assert.throws(() => check({ ...base, body: '正文。[9]' }), /不存在的核查来源/)
  assert.throws(() => check({ ...base, usedDiscussionIds: ['other'] }), /没有回读/)
  assert.throws(() => check({ ...base, body: '见 old 那段。' }), /内部编号/)
  // 标题/取舍理由是页面上的纯文本：模型顺手写的强调标记会被去掉，正文的标记保留给页面渲染
  assert.equal(check({ ...base, title: '**机制**' }).title, '机制')
  assert.equal(check({ ...base, reason: '*只*交代背景' }).reason, '只交代背景')
  assert.equal(check({ ...base, body: '**重点**判断。' }).body, '**重点**判断。')
  // 标题、理由和正文均不按长度拒收。
  assert.equal(check({ ...base, title: '标'.repeat(25) }).title, '标'.repeat(25))
  assert.equal(check({ ...base, reason: '理'.repeat(41) }).reason, '理'.repeat(41))
  assert.equal(check({ ...base, body: '字'.repeat(41) }).body, '字'.repeat(41))
  assert.equal(check({ ...base, kind: 'read', body: '字'.repeat(41) }).body, '字'.repeat(41))
  assert.equal(check({ ...base, kind: 'read', body: '字'.repeat(40) }).kind, 'read')
  // Markdown 标记不计入篇幅：40 个正文字 + ** 仍算 40 字
  assert.equal(check({ ...base, body: `**${'字'.repeat(40)}**` }).body, `**${'字'.repeat(40)}**`)
  // 只用旧讨论、不声称用户原话：允许（AI当时的解释可以明确归属后转述）
  assert.deepEqual(check({ ...base, usedDiscussionIds: ['old'] }).usedDiscussionIds, ['old'])
  // 要引用用户原话：正文写 [用户原话] 占位，模型只选编号，程序取整条用户提问
  const withQuote = { kind: 'read', title: '转折', reason: '要亲自核对', usedDiscussionIds: ['old'], body: '你当时问：[用户原话]。现在接着看这一段。' }
  assert.throws(() => check(withQuote), /唯一一条 memories/)
  assert.throws(() => check({ ...withQuote, memories: [{ id: 'old', userQuote: '书中作者的话' }] }), e => e.code === 'COREAD_READING_QUOTE')
  assert.throws(() => check({ ...withQuote, memories: [{ id: 'old', questionId: 2 }] }), /questionId/)
  const quoted = check({ ...withQuote, memories: [{ id: 'old', questionId: 1 }] })
  assert.match(quoted.body, /“我的真实疑问”/)
  assert.doesNotMatch(quoted.body, /\[用户原话\]/)
  assert.deepEqual(quoted.userQuotes, ['我的真实疑问'], '核对通过的原话要记下来：结果页据此把旧讨论原文标成斜体')
  const longHeading = check({ ...withQuote, title: '长标题'.repeat(20), reason: '长理由'.repeat(20),
    memories: [{ id: 'old', questionId: 1 }] })
  assert.equal(longHeading.body, quoted.body, '标题或理由超长不得改动正文')
  assert.deepEqual(longHeading.userQuotes, quoted.userQuotes, '已插入的用户原话保留')
  assert.throws(() => check({ ...withQuote, body: '你当时问过一句话。', memories: [{ id: 'old', questionId: 1 }] }), /用户原话/)
})

/**
 * 主流水线（2026-12-09 用户定的读法）：分段 → 逐段（用这一段自己的主张检索旧讨论 →
 * 写"我们的观点"并判断亲读/带过）。锁定五件事：
 *   ① 向量检索的输入必须是每段自己的主张，不是另编的"找旧讨论的问题"；一段一次。
 *   ② 交到每段提示词里的旧讨论只有原始问答，模型写的目录/摘要在门外。
 *   ③ 联网核查只出现在分段标了需核的段上。
 *   ④ 热点议题清单不再当读者背景塞进代读提示词（那是被否掉的旧用法）。
 *   ⑤ 提示词里不出现"第几口／这一口"这类流水线黑话（模型会照着说，读者看得莫名其妙），
 *      也不把内部段号塞给模型；篇幅预算随材料给。
 */
test('逐段代读：每段用自己的主张检索、接收节点报告、观点与亲读/带过一起出', async () => {
  const para = n => `第${n}段：` + '甲乙丙丁'.repeat(14) + '。'
  const source = [1, 2, 3].map(para).join('\n\n')
  const node = { id: 'n1', point: '模型目录标题', descriptions: ['模型检索摘要'], discussions: [{ book: '旧书', chapter: '旧章', excerpts: [{ q: '我当时问的真实问题', a: 'AI当时的解释' }] }] }
  const retrieveQueries = [], events = [], partPrompts = [], segmentPrompts = [], thinking = [], progressEvents = [], systems = []
  const deps = {
    prepareDiscussionReports: preparedReports,
    request: { scope: 'selection', input: source, intent: '我只想要结论', anchors: [{ page: 2, start: 3, end: 9 }, { page: 0, start: 1, end: 2 }] },
    message: {},
    readerProfile: '熟悉基础金融概念',
    onEvent: e => events.push(e),
    progress: p => progressEvents.push(p),
    nodeOf: id => id === 'n1' ? node : null,
    retrieve: async (query) => { retrieveQueries.push(query); return query === '乙主张' ? [{ id: 'n1', score: .9 }] : [] },
    search: async () => ({ items: [{ n: 1, title: '原始公报', text: '2019 年数据', url: 'https://example.com/r' }], stats: {} }),
    complete: async ({ kind, messages, thinking: think, system }) => {
      thinking.push([kind, think])
      const prompt = messages[0].content
      if (kind === '代读分段') {
        segmentPrompts.push(prompt)
        return segmentJson(source, [
          { from: 1, to: 1, note: '开场引出问题，不承载论证', claim: '甲主张' },
          { from: 2, to: 2, note: '核心论证，重点讲', claim: '乙主张', check: { query: '乙 数据 2019' } },
          { from: 3, to: 3, note: '收束', claim: '丙主张' },
        ], { overall: '全文讲了三件事。', structure: '开头提出甲乙，中间展开乙，结尾收丙。' })
      }
      if (kind === '代读前提核查') return JSON.stringify({ checks: [{ id: 'C1', status: '需限定', sourceIds: [1], finding: '2019 年口径，不能推成长期。' }] })
      if (kind === '代读补查计划') return JSON.stringify({ queries: [] })
      assert.equal(kind, '代读段落观点')
      partPrompts.push(prompt)
      systems.push(system)
      const material = materialOf(prompt)
      if (material.claim === '乙主张' && messages.length === 1) return {
        role: 'assistant', content: null, tool_calls: [{ id: 'read-1', type: 'function',
          function: { name: 'read_user_question', arguments: JSON.stringify({ discussionId: 'n1', questionId: 1 }) } }],
      }
      if (messages.length > 1) {
        assert.equal(JSON.parse(messages.at(-1).content).userQuestion, '我当时问的真实问题')
        partPrompts.pop()
        systems.pop()
      }
      if (material.claim === '甲主张') return JSON.stringify({ kind: 'read', title: '甲：原文语气', reason: '这段语气值得亲自看', body: '甲是全文的起点，但要留意作者跳过的前提。', usedDiscussionIds: [] })
      if (material.claim === '乙主张') return JSON.stringify({ kind: 'pass', title: '乙：旧讨论可对照', reason: '旧讨论已经把这个机制讲过', body: '乙成立，但只到那一年的口径。[原文]你当时问：[用户原话]。', highlights: ['甲乙丙丁'], usedDiscussionIds: ['n1'], memories: [{ id: 'n1', questionId: 1 }], discussionDecisions: [{ id: 'n1', used: true, quotedQuestion: true, reason: '旧提问帮助限定乙主张的适用范围' }], readerDecision: { discussionIds: ['n1'], connection: '乙回应旧疑问的适用范围', readingValue: '概括与限定足够' } })
      return JSON.stringify({ kind: 'pass', title: '丙：收尾', reason: '只交代结论', body: '丙把前两段收在一起。', usedDiscussionIds: [] })
    },
  }
  const gen = runGuidedReading(deps)
  const chunks = []
  for await (const chunk of gen) chunks.push(chunk)
  // ① 检索键 = 每段自己的主张，一段一次
  assert.deepEqual(retrieveQueries, ['甲主张', '乙主张', '丙主张'])
  // ② 每段提示词：只有这一段的原文/主张 + 原始问答；没有模型标题/摘要；不再有热点议题背景
  assert.equal(partPrompts.length, 3)
  assert.match(partPrompts[1], /我当时问的真实问题/)
  assert.doesNotMatch(partPrompts[1], /模型目录标题|模型检索摘要/)
  assert.doesNotMatch(partPrompts[1], /长期关注的议题/)
  assert.match(partPrompts[0], /甲主张/)
  assert.match(partPrompts[0], /我只想要结论/)
  assert.match(partPrompts[0], /熟悉基础金融概念/)
  assert.match(partPrompts[0], /读者要读的那一段/)
  // ⑤ 不再有"口"黑话，不把段号塞给模型；篇幅预算与 Markdown 规则要在提示词里
  assert.doesNotMatch(partPrompts[0], /这一口|第\d+口|逐口|切口/)
  assert.match(partPrompts[0], /budget/)
  assert.match(partPrompts[0], /Markdown/)
  // 通读先定分布：分段提示词要求先写 structure、再切段并给每段一句 note；逐段提示词带着分布和 note 走
  assert.match(segmentPrompts[0], /structure/)
  assert.match(segmentPrompts[0], /note/)
  assert.doesNotMatch(segmentPrompts[0], /角色只能从这七个|合成 1～3 段/, '不把角色表和合并配额写死，交给模型判断')
  // 分段按内容切；不查段数/段长（2026-12-09 用户第五轮）
  assert.match(segmentPrompts[0], /分成作者论证的几块/)
  assert.match(segmentPrompts[0], /切点跟着内容走/, '切点由内容决定，这是唯一的判据')
  assert.match(segmentPrompts[0], /问句和它的回答/)
  // 2026-12-11 用户定：提示词里**不许**出现任何段数或粗细的数字/暗示——不要"2～4 块"、
  // 不要"分得粗"、不要"太细就合并"。模型该按内容贴切地切，不要被凑数引导。
  assert.doesNotMatch(segmentPrompts[0], /2～4|两三个|千字左右|分得粗|太细|一个大块/, '不许用段数或粗细暗示引导模型')
  // 切点用编号表达，不许再让模型抄原文（2026-12-11 改：抄写是那个"对不上就整份作废"的来源）
  assert.match(segmentPrompts[0], /不要抄任何原文/)
  assert.match(segmentPrompts[0], /起始单元号/)
  assert.match(segmentPrompts[0], /严格递增/)
  assert.doesNotMatch(segmentPrompts[0], /逐字抄/, '不许再要求模型逐字复述原文')
  assert.match(segmentPrompts[0], /"points":\[/)
  assert.match(segmentPrompts[0], /"cut":1/)
  // 观点归属：单独调用先标好，分段材料带上引述；逐段写作按段拿引述，不能把引述写成作者结论
  assert.match(segmentPrompts[0], /材料里的 citations/)
  assert.match(segmentPrompts[0], /不要把被引述的观点写成作者的结论/)
  assert.match(partPrompts[0], /材料里的 citations/)
  // 定性只靠提示词引导（2026-12-10 用户：不要程序硬来）：写作的 system 与正文规则都要把"白话、直觉、不报数字"说透
  assert.match(partPrompts[0], /定性说话，不报数字/)
  assert.match(partPrompts[0], /白话跟朋友讲话/)
  assert.match(systems[0], /从不用数字讲话/)
  assert.match(systems[0], /直觉判断/)
  assert.match(partPrompts[0], /不能当作者的话/)
  assert.doesNotMatch(segmentPrompts[0], /targetSegments|正好分成|必须分成/)
  assert.match(partPrompts[0], /全文分布/)
  assert.match(partPrompts[0], /开头提出甲乙/)
  assert.match(partPrompts[0], /开场引出问题，不承载论证/)
  const material = materialOf(partPrompts[0])
  assert.equal(material.number, undefined, '内部段号不进提示词')
  assert.equal(material.claim, '甲主张')
  assert.equal(material.note, '开场引出问题，不承载论证')
  assert.equal(material.text, para(1))
  assert.ok(material.budget.sourceChars > 0 && material.budget.title === 30)
  // 只提供原文长度参考，不再提供正文限额
  assert.equal(material.budget.body, undefined)
  // 承接材料：前面各段的 kind/title/claim 全带给后文，不只是上一段；第一段没有 before
  assert.equal(material.before, undefined, '第一段前面没有内容')
  assert.match(partPrompts[0], /before 只包含分段时已确定/)
  const before = materialOf(partPrompts[2]).before
  assert.deepEqual(before, [{ claim: '甲主张' }, { claim: '乙主张' }])
  // ③ 核查只进需要核查的那一段
  assert.match(partPrompts[1], /2019 年口径/)
  assert.doesNotMatch(partPrompts[0], /2019 年口径/)
  assert.doesNotMatch(partPrompts[2], /2019 年口径/)
  // ④ 结果：三段连续、read/pass 都在、原话由程序插入、来源与命中记录跟着走
  const meta = events.find(e => e.type === 'guided-reading').meta
  const inputs = events.filter(e => e.kind === '代读旧讨论输入').map(e => e.data)
  assert.equal(inputs.length, 3)
  assert.equal(inputs[1].retrievalStatus, 'ok')
  assert.deepEqual(inputs[1].discussions, [rawReadingDiscussion(node)])
  assert.deepEqual(inputs[1].matches, [{ id: 'n1', score: .9 }])
  const decisions = events.find(e => e.kind === '代读旧讨论选择理由' && e.data.number === 2).data
  assert.equal(decisions.status, 'reported')
  assert.equal(decisions.readerDecision.connection, '乙回应旧疑问的适用范围')
  assert.deepEqual(decisions.missingDiscussionIds, [])
  assert.equal(decisions.decisions[0].reason, '旧提问帮助限定乙主张的适用范围')
  assert.equal(events.find(e => e.kind === '代读旧讨论选择理由' && e.data.number === 1).data.status, 'missing')
  const finalChoice = events.find(e => e.kind === '代读旧讨论最终采用' && e.data.number === 2).data
  assert.deepEqual(finalChoice.userQuotes, ['我当时问的真实问题'])
  assert.equal(meta.sections[1].discussionDecisions, undefined, '选择理由只进诊断日志，不进入页面结果')
  assert.equal(meta.sections[1].readerDecision, undefined, '阅读取舍诊断不进入页面结果')
  assert.deepEqual(meta.sections.map(s => [s.kind, s.from, s.to]), [['read', 1, 1], ['pass', 2, 2], ['pass', 3, 3]])
  assert.match(meta.sections[1].body, /“我当时问的真实问题”/)
  assert.deepEqual(meta.sections[1].usedDiscussionIds, ['n1'])
  assert.deepEqual(meta.sections[1].userQuotes, ['我当时问的真实问题'], '页面靠这段原文把旧讨论引用标出来')
  assert.deepEqual(meta.sections[1].highlights, ['甲乙丙丁'], '原文高亮随结果保存，页面据此在展开的原文里标出')
  assert.deepEqual(events.find(e => e.type === 'used').nodes, ['n1'])
  assert.equal(meta.intent, '我只想要结论')
  assert.deepEqual(meta.anchors, [{ page: 2, start: 3, end: 9 }])
  assert.match(chunks[0].accumulated, /📖 交给你亲读/)
  assert.match(chunks[0].accumulated, /🤖 我替你带过/)
  // 进度：分段完成先报"共 3 段"，之后每写完一段报 1/3、2/3、3/3（侧栏思考气泡用）
  assert.deepEqual(progressEvents.map(p => [p.done, p.total]), [[0, 3], [1, 3], [2, 3], [3, 3]])
  assert.deepEqual(progressEvents.slice(1).map(p => p.title).sort(), ['甲：原文语气', '乙：旧讨论可对照', '丙：收尾'].sort())
  // 机械档关思考、写看法开思考
  assert.deepEqual(thinking, [
    ['代读分段', false], ['代读前提核查', false], ['代读补查计划', false],
    ['代读段落观点', true], ['代读段落观点', true], ['代读段落观点', true],
    ['代读段落观点', true], // 乙段工具返回后继续写作
  ])
  // 逐段调用共用同一段稳定前缀（服务端前缀缓存靠它，几十次调用省的是这份钱）
  const cut = partPrompts[0].lastIndexOf(MATERIAL_LABEL)
  assert.ok(cut > 1000, '前缀里应有足够的稳定规则：' + cut)
  assert.equal(partPrompts[1].slice(0, partPrompts[1].lastIndexOf(MATERIAL_LABEL)), partPrompts[0].slice(0, cut))
})

/**
 * 2026-12-09 用户实报：列宁视频 8 段全被判"带过"，正文通篇是"这段方向对，但只完成一半"
 * 式点评，从没交代视频说了什么——AI 以为读者先看原文再读讲解。规则改成：带过段默认读者
 * 不会去翻原文，正文先讲这段讲了什么、再说为什么不必读，判断放后面；亲读段则相反。
 */
test('带过段替读者讲内容、亲读段不重讲原文：两套规则按 kind 分开写进提示词', async () => {
  const source = '第一段：' + '甲乙丙丁'.repeat(20) + '。\n\n第二段：' + '甲乙丙丁'.repeat(20) + '。'
  const prompts = [], systems = []
  const gen = runGuidedReading({ request: { input: source }, message: {},
    complete: async ({ kind, messages, system }) => {
      if (kind === '代读分段') return segmentJson(source, [{ from: 1, to: 1, claim: '甲主张' }, { from: 2, to: 2, claim: '乙主张' }])
      assert.equal(kind, '代读段落观点')
      prompts.push(messages[0].content)
      systems.push(system)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '不必读', body: '这段讲了甲，不用回看原文。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const rules = prompts[0].slice(0, prompts[0].lastIndexOf(MATERIAL_LABEL))
  assert.match(rules, /body 本身就是取舍说明/)
  assert.match(rules, /正文先直接说为什么不必亲读/)
  assert.match(rules, /亲读（read）：正文以讲解为主/)
  assert.match(rules, /不是只说“值得看”“留意这里”/)
  assert.match(rules, /不另设 reason 字段/)
  assert.doesNotMatch(rules, /取舍理由只写在 reason|不要重复reason/)
  assert.match(rules, /正文里用 \[原文\] 按顺序逐个对上/)
  assert.match(rules, /鼠标停在那句话上/)
  assert.match(rules, /数据和清单留在原文供核对/)
  assert.match(rules, /"highlights":\[/)
  // 起草调用的 system 与上面的规则一致，避免两条指令互相打架
  assert.match(systems[0], /pass以不必亲读的具体理由为主/)
  assert.match(systems[0], /read以帮助读懂原文的讲解为主/)
})

/**
 * 2026-12-09 用户实报（AI 时代无产阶级那支视频）：正文把投资额、耗电耗水、百分比、年份
 * 整串搬回，篇幅没压下来。规则：数据不做字面复述，只做定性分析；正文在定性句后面写
 * [原文]，鼠标停在那句话上时结果页把原文里对应的一处标出来。高亮必须是这一段的原文
 * 逐字片段，编的、太长的、重复的不画；[原文] 标记与高亮一条对一条，对不上的按较少一边对齐。
 */
test('数据不做字面复述：原文高亮逐字核对，正文 [原文] 与高亮一条对一条', () => {
  const quote1 = '全球AI投资从2013年的146亿美元涨到2021年的3607亿'
  const quote2 = '美国2025年私人投资约2859亿，约为中国的23倍'
  const bite = { from: 1, to: 1, claim: 'AI投资规模', text: `前文。${quote1}。${quote2}。` }
  const base = { kind: 'pass', title: '投资规模陡增', reason: '只是规模数据',
    body: '这组数据说明投入近年陡增、美国远超中国；作者用它论证资本集中，但数字本身不改变结论。[原文][原文]' }
  const budget = { title: 30, reason: 36, body: 200, sourceChars: 200 }
  const check = value => validateReadingBite(JSON.stringify(value), { bite, number: 1, budget })
  const marks = body => (String(body).match(/\[原文\]/g) || []).length
  const kept = check({ ...base, highlights: [quote1, quote2] })
  assert.deepEqual(kept.highlights, [quote1, quote2], '原文里真有的逐字片段照收')
  assert.equal(marks(kept.body), 2, '两个标记对两条高亮')
  // 编的、过长的一律丢；重复的、和已收片段重叠的只留第一条
  const filtered = check({ ...base, highlights: ['原文里没有的一句', '全'.repeat(80), quote2, quote2, quote1, '约为中国的23倍'] })
  assert.equal(filtered.highlights, undefined, '前两个配对都无效就删掉对应标记，后面的摘句不能错配到前两个标记')
  // 标记与高亮对不上：按较少的一边对齐
  const fewer = check({ ...base, highlights: [quote1] })
  assert.deepEqual(fewer.highlights, [quote1])
  assert.equal(marks(fewer.body), 1, '多出来的 [原文] 去掉：点了也没有对应的原文')
  assert.equal(check({ ...base, body: base.body.replaceAll('[原文]', ''), highlights: [quote1] }).highlights, undefined,
    '正文没有 [原文] 就没有可点的句子，高亮不保留')
  const noHighlight = check({ ...base, highlights: [] })
  assert.equal(noHighlight.highlights, undefined, '没有高亮就不带这个字段')
  assert.doesNotMatch(noHighlight.body, /\[原文\]/, '没有高亮就没有映射入口')

  // 结果页把高亮片段换算成原文块里的字符偏移；对不上的跳过（旧结果没有这个字段）
  const sourceText = `前文。\n\n${quote1}。${quote2}。`
  const reading = {
    sourceText,
    units: readingUnits(sourceText).map(u => u.text),
    introduction: '导语。',
    // 一句一个定位单元：前文1个 + 两句引文各1个，这一段盖到 3 号才能把两条引文都包进来
    sections: [{ kind: 'pass', from: 1, to: 3, title: '投资规模', reason: '只是数据', body: '正文。',
      highlights: [quote2, '编造的片段'] }],
  }
  const sourceBlock = readingBlocks(reading, '').find(block => block.id === 'source-0')
  assert.equal(sourceBlock.highlights.length, 1)
  const hit = sourceBlock.highlights[0]
  assert.equal(sourceBlock.text.slice(hit.start, hit.end), quote2, '高亮偏移必须正好落在原文那一句上')
})

test('映射用整句荧光，悬停在旁边浮出原文，不展开下方原文', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const page = fs.readFileSync(path.join(root, 'extension', 'guided-reading-page.js'), 'utf8')
  const css = fs.readFileSync(path.join(root, 'extension', 'guided-reading.css'), 'utf8')
  assert.match(page, /decorateSourceAnnotations/, '原文块的高亮/引述标注由同一个切段渲染器画（重叠也不会整条丢）')
  assert.match(page, /make\('span', \[piece\.hit \? 'source-hit'/, '高亮用 span，不抢注释的 mark 点击')
  // 2026-12-09 用户定：高亮不常驻。2026-12-10 用户实报"原文高亮和引述高亮冲突"后：
  // 同一句上两者都有时，底色归引述，高亮改画下划线——否则谁赢都会盖掉另一条。
  assert.match(css, /\.source-hit\.is-active\s*\{[^}]*background/, '激活时才出现底色')
  assert.doesNotMatch(css, /\.source-hit\s*\{[^}]*background\s*:/, '默认不常驻高亮')
  assert.match(css, /\.source-cite\.source-hit\.is-active\s*\{[^}]*text-decoration:\s*underline/, '和引述重叠时高亮改走下划线')
  assert.match(css, /\.source-cite\.source-hit\.is-active\s*\{[^}]*background:\s*var\(--cite-band\)/, '重叠时底色还原成引述的底色，整条引述不断')
  assert.doesNotMatch(css, /\.source-hit\.is-flash/, '不再有常驻/闪烁高亮')
  // 映射挂在正文句子上：按句切分，鼠标停在哪句就标哪条，不再点 [原文] 跳转
  assert.match(page, /function decorateSourceMarks/, '正文要把 [原文] 做成提示')
  assert.match(page, /function sourceSentenceAnchors/, '把 [原文] 挂到它所在的那句判断上')
  assert.doesNotMatch(page, /jumpToSourceHit/, '不再用"点击跳转"的方式')
  assert.match(css, /\.source-mark\b/, '映射提示要有自己的样式')
  assert.match(page, /showSourcePreview/)
  assert.doesNotMatch(page.slice(page.indexOf('function showSourcePreview'), page.indexOf('sourceTip.addEventListener')), /details.open/, '悬停不再展开下方原文')
})

test('同一处原文只映射一次：后一段重复标同一句时，高亮与 [原文] 一起去掉', async () => {
  const quote = '这组数据是全文的关键'
  const source = `${quote}。\n\n${quote}。`
  const parts = [{ from: 1, to: 1, claim: '甲' }, { from: 2, to: 2, claim: '乙' }]
  const events = []
  const gen = runGuidedReading({ request: { input: source }, message: {}, onEvent: e => events.push(e),
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson(source, parts)
      const material = materialOf(messages[0].content)
      assert.ok(material.text.includes(quote))
      return JSON.stringify({ kind: 'pass', title: '数据', reason: '只核对原数', body: '这组数据说明投入陡增。[原文]', highlights: [quote], usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.deepEqual(sections[0].highlights, [quote], '第一次提到就映射')
  assert.equal(sections[1].highlights, undefined, '后一段重复同一句就不再映射')
  assert.equal(sections[1].body, '这组数据说明投入陡增。', '对应的 [原文] 也一起去掉')
})

test('承接材料只提供前面各段的 claim，不等生成标题，不截断或加省略号', async () => {
  const source = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：` + '甲乙丙丁'.repeat(14) + '。').join('\n\n')
  const units = readingUnits(source)
  assert.equal(units.length, 40)
  const fullClaim = '主张' + '字'.repeat(180)
  const parts = units.map(u => ({ from: u.n, to: u.n, claim: fullClaim }))
  const prompts = []
  let summaries = 0
  const gen = runGuidedReading({ request: { input: source }, message: {},
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson(source, parts)
      if (kind === '代读全文概括') {
        summaries++
        return { kind: 'pass', title: '全文概括', body: '各段主张相同。' }
      }
      assert.equal(kind, '代读段落观点')
      prompts.push(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  assert.equal(summaries, 1, '全文合写与段落写作是两个独立的输入')
  assert.equal(prompts.length, 40)
  const before = materialOf(prompts[prompts.length - 1]).before
  assert.deepEqual(before, Array.from({ length: 39 }, () => ({ claim: fullClaim })), '前面39段只保留主张，不带生成结果')
  assert.equal(before[0].claim, fullClaim, 'claim 原样带上，不做任何截断')
  assert.equal(before[38].claim, fullClaim)
  assert.ok(before.every(b => !b.claim.includes('…')), '不加省略号')
})

test('段内详略由模型决定；段数另有目标约束，长度只留机械上限', async () => {
  const para = label => label + '字'.repeat(300)
  const source = [para('引言内容'), para('核心内容'), para('结尾内容')].join('\n\n')
  assert.equal(readingUnits(source).length, 3)
  const parts = [
    { from: 1, to: 1, note: '开场铺路，不值得展开', claim: '开场交代问题' },
    { from: 2, to: 2, note: '核心论证，重点讲', claim: '核心主张' },
    { from: 3, to: 3, note: '收束', claim: '收束' },
  ]
  const partPrompts = []
  const gen = runGuidedReading({ request: { input: source }, message: {},
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson(source, parts)
      assert.equal(kind, '代读段落观点')
      partPrompts.push(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const intro = materialOf(partPrompts[0]), core = materialOf(partPrompts[1])
  assert.equal(intro.note, '开场铺路，不值得展开', 'note 是模型自己的话，直接交给写作者')
  assert.equal(core.note, '核心论证，重点讲')
  // 原文长度是参考，详略由模型判断，不由程序按分类分配字数
  assert.equal(intro.budget.sourceChars, core.budget.sourceChars, '相同长度的原文提供相同参考')
  assert.equal(intro.budget.body, undefined, '不提供正文限额')
  assert.equal(intro.budget.sourceChars, core.budget.sourceChars)
})

test('停止后不进入下一次模型调用或提交结果', async () => {
  let stopped = false, calls = 0
  const gen = runGuidedReading({ request: { input: '指定内容。' }, message: {},
    checkStop() { if (stopped) { const e = Error('用户停止'); e.code = 'COREAD_USER_STOPPED'; throw e } },
    complete: async () => { calls++; stopped = true; return '{}' },
  })
  await assert.rejects(gen.next(), /用户停止/)
  assert.equal(calls, 1)
})

test('一段重写不过只坏这一段：按原文静默留亲读，不写"没有生成观点"这类提示，其余照常交付', async () => {
  const parts = [
    { from: 1, to: 1, claim: '甲主张' },
    { from: 2, to: 2, claim: '乙主张' },
    { from: 3, to: 3, claim: '丙主张' },
  ]
  const events = [], shown = [], prompts = []
  const gen = runGuidedReading({ request: { input: '第一段。\n\n第二段。\n\n第三段。' }, message: {}, onEvent: e => events.push(e),
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson('第一段。\n\n第二段。\n\n第三段。', parts)
      assert.equal(kind, '代读段落观点')
      prompts.push(messages[0].content)
      const material = materialOf(messages[0].content)
      if (material.claim === '乙主张') return '这不是 JSON'
      return JSON.stringify({ kind: 'pass', title: `${material.claim.slice(0, 1)}的要点`, reason: '可由 AI 讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const chunk of gen) shown.push(chunk.accumulated)
  assert.equal(shown.length, 1)
  const meta = events.find(e => e.type === 'guided-reading').meta
  const sections = meta.sections
  assert.deepEqual(sections.map(s => s.kind), ['pass', 'read', 'pass'])
  assert.equal(sections[1].to, 2)
  // 失败段：只留原文范围和这段的主张，不写任何"没有生成观点"的话（2026-12-09 用户明确不要）
  assert.equal(sections[1].title, '乙主张')
  assert.equal(sections[1].reason, '')
  assert.equal(sections[1].body, '')
  assert.equal(meta.notice, '')
  assert.doesNotMatch(shown[0], /没有生成观点|生成观点/)
  assert.equal(prompts.filter(p => p.includes('上一版没有通过')).length, 1, '重写一次要把上一次的问题带回去')
  assert.equal(events.filter(e => e.type === 'used').length, 1, '没有旧讨论也照常交付，命中记录照写（这次为空）')
})

test('正文超过原文仍直接采用：每段只生成一次，不触发压缩重写', async () => {
  const para = n => `第${n}段：` + '甲乙丙丁'.repeat(14) + '。'
  const parts = [{ from: 1, to: 1, claim: '甲主张' }, { from: 2, to: 2, claim: '乙主张' }]
  const prompts = [], events = []
  const rounds = {}
  const gen = runGuidedReading({ request: { input: [1, 2].map(para).join('\n\n') }, message: {}, onEvent: e => events.push(e),
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson([1, 2].map(para).join('\n\n'), parts)
      assert.equal(kind, '代读段落观点')
      const prompt = messages[0].content
      prompts.push(prompt)
      const material = materialOf(prompt)
      rounds[material.claim] = (rounds[material.claim] || 0) + 1
      if (material.claim === '甲主张' && rounds[material.claim] === 2) {
        return JSON.stringify({ kind: 'pass', title: '甲', reason: '可讲清', body: '压缩后的判断。', usedDiscussionIds: [] })
      }
      return JSON.stringify({ kind: 'pass', title: '标题', reason: '可讲清', body: '字'.repeat(200), usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  assert.equal(rounds['甲主张'], 1)
  assert.equal(rounds['乙主张'], 1, '超长不再增加生成次数')
  assert.equal(prompts.length, 2)
  assert.ok(prompts.every(p => !p.includes('上一版没有通过')))
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.equal(sections[0].body, '字'.repeat(200))
  // 两段都保留第一次生成的正文
  assert.equal(sections[1].kind, 'pass')
  assert.equal(sections[1].body, '字'.repeat(200))
  assert.equal(sections[1].title, '标题')
  assert.doesNotMatch(events.find(e => e.type === 'guided-reading').meta.notice, /没有生成观点/)
})

test('最后一版照收时只做安全清理：没给过的来源编号、未核对的原话占位、无效旧讨论 ID 都去掉', async () => {
  const para = n => `第${n}段：` + '甲乙丙丁'.repeat(14) + '。'
  const parts = [{ from: 1, to: 1, claim: '甲主张' }]
  const events = []
  let rounds = 0
  const gen = runGuidedReading({ request: { input: para(1) }, message: {}, onEvent: e => events.push(e),
    complete: async ({ kind }) => {
      if (kind === '代读分段') return segmentJson(para(1), parts)
      assert.equal(kind, '代读段落观点')
      rounds++
      if (rounds === 1) return '不是 JSON'
      return JSON.stringify({ kind: 'pass', title: '', reason: '', body: '判断。[9]你当时问：[用户原话]。', usedDiscussionIds: ['编的ID'] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.equal(sections.length, 1)
  assert.equal(sections[0].kind, 'pass', '最后一版能解析出正文就收，不降级')
  assert.equal(sections[0].body, '判断。你当时问：。', '没给过的来源编号与未核对的原话占位被去掉')
  assert.deepEqual(sections[0].usedDiscussionIds, [])
  assert.equal(sections[0].title, '甲主张', '标题缺失时用这一段的主张兜底')
})

test('长正文中的亲读决定与原话直接保留，不重写、不重复读取工具', async () => {
  const source = '第1段：' + '甲乙丙丁'.repeat(14) + '。'
  const node = { id: 'n1', discussions: [{ excerpts: [{ q: '我当时问的真实问题', a: 'AI当时的解释' }] }] }
  const events = []
  let rounds = 0
  const gen = runGuidedReading({ prepareDiscussionReports: preparedReports, request: { input: source }, message: {}, onEvent: e => events.push(e),
    retrieve: async () => [{ id: 'n1', score: .9 }],
    nodeOf: id => id === 'n1' ? node : null,
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson(source, [{ from: 1, to: 1, claim: '甲主张' }])
      assert.equal(kind, '代读段落观点')
      if (messages.length === 1) return { role: 'assistant', content: null,
        tool_calls: [{ id: 'read-1', type: 'function', function: {
          name: 'read_user_question', arguments: JSON.stringify({ discussionId: 'n1', questionId: 1 }),
        } }] }
      rounds++
      // 正文超过原文长度仍直接保留，引用与亲读决定不重新生成。
      return JSON.stringify({ kind: 'read', title: '要点', reason: '可带过', body: '字'.repeat(80) + '你当时问：[用户原话]。',
        usedDiscussionIds: ['n1'], memories: [{ id: 'n1', questionId: 1 }] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.match(sections[0].body, /“我当时问的真实问题”/)
  assert.deepEqual(sections[0].userQuotes, ['我当时问的真实问题'])
  assert.equal(rounds, 1, '只完成一次写作，不因超长重新生成')
  assert.equal(sections[0].kind, 'read')
  assert.equal(events.filter(e => e.kind === '读取用户提问工具').length, 1, '不重复获取已读取的提问')
})

test('分段不查段数：模型按内容给几个大块就写几段，不按配额回交', async () => {
  const source = Array.from({ length: 12 }, (_, i) => `第${i + 1}段：` + '字'.repeat(190)).join('\n\n')
  const units = readingUnits(source)
  assert.equal(units.length, 12)
  const parts = units.map(u => ({ from: u.n, to: u.n, note: `作用${u.n}`, claim: '主张' }))
  let segmentCalls = 0, viewCalls = 0
  const gen = runGuidedReading({ request: { input: source }, message: {},
    complete: async ({ kind }) => {
      if (kind === '代读分段') { segmentCalls++; return segmentJson(source, parts) }
      assert.equal(kind, '代读段落观点')
      viewCalls++
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可讲清', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  assert.equal(segmentCalls, 1, '程序不按段数/段长配额回交，分段一次定下来')
  assert.equal(viewCalls, units.length)
})

/**
 * 不设段数上限：长文也要逐段读完（段数 = 检索次数 = 写看法次数）
 */
test('不设段数上限：长文也要逐段读完（段数 = 检索次数 = 写看法次数）', async () => {
  const paras = Array.from({ length: 30 }, (_, i) => `第${i + 1}段。`)
  const source = paras.join('\n\n')
  const units = readingUnits(source)
  const parts = units.map(u => ({ from: u.n, to: u.n, claim: '主张' }))
  let retrieveCalls = 0, viewCalls = 0
  const gen = runGuidedReading({ request: { input: source }, message: {},
    retrieve: async () => { retrieveCalls++; return [] },
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson(source, parts)
      assert.equal(kind, '代读段落观点')
      viewCalls++
      const material = materialOf(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可从简', body: '观点。', usedDiscussionIds: [] })
    },
  })
  const chunks = []
  for await (const c of gen) chunks.push(c)
  assert.equal(units.length, 30)
  assert.equal(retrieveCalls, units.length)
  assert.equal(viewCalls, units.length)
  assert.equal(chunks.length, 1)
})

test('候选不按节点数卡：向量检索给几个就带几个', async () => {
  const nodes = Array.from({ length: 5 }, (_, i) => ({ id: `n${i + 1}`, discussions: [{ book: `书${i + 1}`, excerpts: [{ q: `旧问题${i + 1}`, a: `旧回答${i + 1}` }] }] }))
  const byId = new Map(nodes.map(n => [n.id, n]))
  const prompts = []
  const gen = runGuidedReading({ prepareDiscussionReports: preparedReports, request: { input: `第一段。

第二段。` }, message: {},
    nodeOf: id => byId.get(id),
    retrieve: async () => nodes.map((n, i) => ({ id: n.id, score: 1 - i / 10 })),
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson('第一段。\n\n第二段。', [{ from: 1, to: 1, claim: '甲' }, { from: 2, to: 2, claim: '乙' }])
      prompts.push(messages[0].content)
      const material = materialOf(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可从简', body: '观点。', usedDiscussionIds: [] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  for (const i of [1, 2, 3, 4, 5]) assert.match(prompts[0], new RegExp(`旧问题${i}`), '检索给了 5 个候选，就该全部带进这一段')
})

test('同一场旧讨论在哪段命中就在哪段出现（不做跨段去重）', async () => {
  const node = { id: 'n1', discussions: [{ book: '旧书', excerpts: [{ q: '旧问题', a: '旧回答' }] }] }
  const prompts = []
  const gen = runGuidedReading({ prepareDiscussionReports: preparedReports, request: { input: `第一段。

第二段。` }, message: {},
    nodeOf: () => node,
    retrieve: async () => [{ id: 'n1', score: .9 }],
    complete: async ({ kind, messages }) => {
      if (kind === '代读分段') return segmentJson('第一段。\n\n第二段。', [{ from: 1, to: 1, claim: '甲' }, { from: 2, to: 2, claim: '乙' }])
      prompts.push(messages[0].content)
      const material = materialOf(messages[0].content)
      return JSON.stringify({ kind: 'pass', title: '要点', reason: '可带过', body: '观点。', usedDiscussionIds: ['n1'] })
    },
  })
  for await (const _chunk of gen) { /* 跑完整条流水线 */ }
  assert.match(prompts[0], /旧问题/)
  assert.match(prompts[1], /旧问题/)
})

test('模型网络失败立即报网络问题，不作为内容失败重试或吞掉', async () => {
  for (const original of [
    new TypeError('fetch failed', { cause: Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) }),
    new Error('连不上模型 API（ENOTFOUND）：本次连接失败，已停止等待。'),
    new Error('连不上模型 API：本次连接失败，已停止等待。'),
  ]) {
    let calls = 0
    const gen = runGuidedReading({ request: { input: '第一段。\n\n第二段。' }, message: {},
      complete: async () => { calls++; throw original },
    })
    await assert.rejects(gen.next(), error => {
      assert.equal(error.code, 'COREAD_READING_NETWORK')
      assert.match(error.message, /^网络问题：无法连接模型服务/)
      assert.doesNotMatch(error.message, /内容核对|结果格式/)
      assert.equal(error.cause, original)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('分段两版都分不成时明确失败，不带着错误范围开始读', async () => {
  let calls = 0
  const gen = runGuidedReading({ request: { input: '第一段。\n\n第二段。' }, message: {},
    complete: async ({ kind }) => { calls++; assert.equal(kind, '代读分段'); return JSON.stringify({ parts: [{ from: 2, to: 2, claim: '甲' }] }) },
  })
  await assert.rejects(gen.next(), e => {
    assert.equal(e.code, 'COREAD_READING_DELIVERY')
    assert.match(e.message, /结果尚未展示/)
    return true
  })
  assert.equal(calls, 2)
})

test('结果按段渲染：亲读标出原文起止，带过只给观点；Markdown 强调原样保留', () => {
  const units = readingUnits('第一段。\n\n第二段。')
  const result = { introduction: '主旨。', sections: [
    { kind: 'read', from: 1, to: 1, title: '甲', reason: '要亲自看', body: '读这里注意语气。' },
    { kind: 'pass', from: 2, to: 2, title: '乙', reason: '可以带过', body: '**乙**的*关键*观点。' },
  ] }
  const rendered = renderReadingResult(result, { title: '文章', text: '第一段。第二段。', scope: '指定正文', units })
  assert.match(rendered, /📖 交给你亲读｜甲/)
  assert.doesNotMatch(rendered, /为什么停在这里|要亲自看/)
  assert.match(rendered, /从“第一段。”开始/)
  assert.match(rendered, /🤖 我替你带过｜乙/)
  assert.doesNotMatch(rendered, /为什么带过|可以带过/)
  assert.match(rendered, /\*\*乙\*\*的\*关键\*观点/, 'Markdown 强调原样写进文本结果，由渲染层显示')
})

test('段落正文承担取舍说明，不提供单独理由也可完成校验', () => {
  const body = '原文把数字漏掉了什么、看穿后为什么仍难回头展开了，概括替代不了这一段推理。'
  const section = validateReadingBite({ kind: 'read', title: '数字与考核', body, usedDiscussionIds: [] }, {
    bite: { from: 1, to: 1, text: '原始材料。' }, number: 1,
  })
  assert.equal(section.body, body)
  assert.equal(section.reason, '')
})

test('阅读负担按原文字数而非片区个数计算，并包含AI说明', () => {
  const units = [{ n: 1, text: '字'.repeat(800) }, { n: 2, text: '字'.repeat(200) }]
  const result = { introduction: '导语', sections: [{ kind: 'read', from: 1, to: 1, title: '亲读', reason: '看语言', body: '提示' }, { kind: 'pass', from: 2, to: 2, title: '带过', reason: '背景', body: '概括' }] }
  const burden = readingBurden(result, units)
  assert.equal(burden.readRatio, .8)
  assert.equal(burden.totalChars, 800 + burden.aiChars)
})

test('代读进度通道接好：agent 写状态行 → 接收端留下来 → 侧栏显示"正在代读 5/19"', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const agent = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  const receiver = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')
  const sidebar = fs.readFileSync(path.join(root, 'extension', 'sidebar.js'), 'utf8')
  assert.match(agent, /appendAgentState\('reading', key/, 'agent 要把逐段进度写成状态行')
  assert.match(receiver, /entry\.step === 'reading'/, '接收端要认这种状态行')
  assert.match(receiver, /progress: [^\n]*progress\.turnTs === Number\(pend\.since\)/, '视频列表只显示当前这一轮的进度')
  assert.match(sidebar, /function readingProgressLabel/, '侧栏要有"5/19 · 段标题"的文案函数')
  assert.match(sidebar, /step === 'reading' \? readingProgressLabel/, '思考气泡要显示它')
})

test('代读不写流式结束标记：没有开头的 -1 会把侧栏发送按钮卡在「停止」', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const agent = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  // 2026-12 用户实报：视频代读完、打开结果页，侧栏发送按钮显示「停止」。
  // 代读不写流式分片（写分片的条件里有 !options.guidedReading），却仍补了一条只有
  // _stream=-1 的结束标记；侧栏收到后会置 _streamDone，而视频结果分支不复位它。
  assert.match(agent, /if \(!options\.guidedReading\) appendChatOutputStreamEnd\(key, options\.replyToTs\)/,
    '没有流式分片的代读不能写流式结束标记')
})

test('重启后视频列表拉取失败不许当成"没读过"；重读期间不能打开旧稿', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const sidebar = fs.readFileSync(path.join(root, 'extension', 'sidebar.js'), 'utf8')
  // 2026-12-09 实报：重启 CoRead 后第一拉赶在接收端起来之前失败，列表被当成"没有记录"缓存住
  assert.match(sidebar, /_videoHistoryFailed = true/, '拉取失败要单独记失败态')
  assert.match(sidebar, /还没连上本机服务/, '失败空态不能说成"还没有代读过视频"')
  assert.match(sidebar, /正在重试/, '失败后要自动重试')
  assert.match(sidebar, /scheduleVideoHistoryRetry/, '要有重试调度')
  assert.match(sidebar, /row\.dataset\.id = v\.pending \? ''/, '运行中的条目没有结果入口')
  assert.match(sidebar, /if \(running \|\| _videoSending\.has\(/, '重读提交中或运行中均不打开结果')
})

test('一场代读一次都没成功时：列表要说"失败"，点它不许静默（2026-12 实报"点不开"）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const recv = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')
  const sidebar = fs.readFileSync(path.join(root, 'extension', 'sidebar.js'), 'utf8')
  const reading = fs.readFileSync(path.join(root, 'agent', 'lib', 'guided-reading.js'), 'utf8')
  // 服务端：只有"没有成功结果、也不在跑"这一种才算失败态 —— 有结果的行点开就是上次的成品，
  // 后来某次失败不能把它标成失败（那会让用户以为自己没读过）。
  assert.match(recv, /const failure = !hit && !Number\(pend\.n\) \? lastFail\.get\(r\.conv\) : null/, '失败态要排除"有结果"和"在跑"两种')
  assert.match(recv, /lastError: String\(fail\.error \|\| fail\.content/, '要把失败原因带回列表')
  // 侧栏：失败行要自己写"失败"，点击要把原因说出来（以前是静默 return，点了什么都不发生）
  assert.match(sidebar, /● 代读失败/, '列表行要标出失败')
  assert.match(sidebar, /row\?\.dataset\?\.failed === '1'/, '点失败行要给反馈，不许静默')
  assert.match(sidebar, /在视频页重新点「代读整个视频」可以重试/, '要指出重试入口在哪')
  // 文案：视频代读没有"选段"、没有可修改的原文，不许套书页那句话
  assert.match(reading, /可以在视频页重新点「代读整个视频」重试/, '视频的失败文案要和书页分开')
  assert.match(reading, /选段已保留，无需修改原文/, '书页/PDF 那条文案要保留原样')
})

test('代读失败要留下现场：日志同步落盘，模型的原始返回也要记（2026-12-11 定）', async () => {
  /**
   * 2026-12 实报：一支视频两次代读都失败，用户看到的只有"未能完成内容核对"，
   * 原因在 agent 的标准输出里躺了几个小时——而那份文件当时显示 0 字节（Node 写 stdout
   * 是先攒缓冲区的）。没有现场就只能猜，这次猜错了三次。所以：
   *   ① 代读日志必须**同步写文件**（appendFileSync），不依赖标准输出；
   *   ② 模型每一步的原始返回（reading-step 的 raw）也要记——它是"为什么没过"的唯一直接证据；
   *   ③ agent 必须真的把这个日志接上（只写模块没人调，等于没有）。
   */
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const { fileURLToPath } = await import('node:url')
  const { appendReadingTrace } = await import('../lib/reading-trace.js')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

  const file = path.join(os.tmpdir(), `coread-reading-trace-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jsonl`)
  appendReadingTrace({ conv: 'video_BVtest', type: 'log', message: '代读分段第1版未通过：第4个观点和上一段之间没接上' }, file)
  appendReadingTrace({ conv: 'video_BVtest', type: 'step', kind: '代读分段', raw: 'y'.repeat(9000),
    data: { discussions: [{ user: '原'.repeat(12000) }] } }, file)
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  fs.unlinkSync(file)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].type, 'log')
  assert.match(rows[0].message, /未通过/)
  assert.equal(rows[1].type, 'step')
  assert.equal(rows[1].kind, '代读分段')
  assert.ok(rows[1].raw.length < 9000, '超长的原始返回要截断，别让一行的日志撑爆文件')
  assert.match(rows[1].raw, /已截断/)
  assert.equal(rows[1].data.discussions[0].user.length, 12000, '实际材料独立保存，不受原始返回截断影响')

  // 接线：agent 的 log / onEvent 都要落到这份日志里
  const src = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  assert.match(src, /appendReadingTrace\(\{ conv: key, type: 'log'/, '每步进度要落盘')
  assert.match(src, /appendReadingTrace\(\{ conv: key, type: 'step'/, '模型的原始返回要落盘')
  assert.match(src, /type: 'begin'/, '每次代读开头要记一条（否则一天的日志分不清是哪支视频）')
  assert.match(src, /tasksDeps\.onEvent\(e\)/, '接日志不能把原来那份 onEvent（讨论栈/图/材料）丢掉')
  const paths = fs.readFileSync(path.join(root, 'agent', 'lib', 'paths.js'), 'utf8')
  assert.match(paths, /READING_LOG = path\.join\(LOGS_DIR, 'reading\.jsonl'\)/, '现场日志落在 logs\\ 下')
})

test('润色台账接好：主程序把 appendPolishAudit 传给代读，文件落在 data/runtime/', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const index = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
  const paths = fs.readFileSync(path.join(root, 'agent', 'lib', 'paths.js'), 'utf8')
  const reading = fs.readFileSync(path.join(root, 'agent', 'lib', 'guided-reading.js'), 'utf8')
  assert.match(index, /audit: appendPolishAudit/, '主程序要把台账写入器递给代读')
  assert.match(paths, /POLISH_AUDIT_FILE = path\.join\(RUNTIME_DIR, 'polish-audit\.jsonl'\)/, '台账落在 data/runtime')
  assert.match(reading, /audit\(rows\.map\(row => \(\{ \.\.\.row, scope: source\.scope/, '每条改动要带来源，事后才查得清是哪支视频')
})

test('代读调试记录保存实际返回和被拒原因，括号错误也可复查', () => {
  const raw = '{"sections":[ ``` unexpected'
  const trace = renderTraceEvent({ type: 'reading-step', kind: '第1版未通过', raw })
  assert.match(trace, /代读 · 第1版未通过/)
  assert.match(trace, /sections/)
  assert.match(trace, /``\u200b` unexpected/)
})

test('段内原文编号直接选句，重复句定位保留；无效编号不能让后续标记错配', () => {
  const source = '前文。重复数据。重复数据。'
  const bite = { from: 1, to: 1, claim: '数据', text: source }
  const value = { kind: 'pass', title: '变化', reason: '细节可略', body: '前句。[原文]后句。[原文]', highlights: [999, 3] }
  const section = validateReadingBite(JSON.stringify(value), { bite, number: 1, budget: { title: 30, reason: 36, body: 200 } })
  assert.equal(section.body, '前句。后句。[原文]')
  assert.deepEqual(section.highlights, ['重复数据。'])
  assert.deepEqual(section.highlightUnitIds, [3])
  const reading = { sourceText: '前文。\n\n重复数据。\n重复数据。', units: [source], sections: [section] }
  // 模拟真实保存的片区文字：分段后的原文与实际原文换行可以不同。
  reading.units = [reading.sourceText]
  const block = readingBlocks(reading, '').find(b => b.id === 'source-0')
  assert.equal(block.highlights[0].start, reading.sourceText.lastIndexOf('重复数据。'))
})

test('书籍选段、章节、文章与视频共用归属核查、编号映射及逐段写作，字幕修正仅视频执行', async () => {
  const source = '被引述的真实原话。' + '这是背景材料。'.repeat(50)
  for (const scope of ['selection', 'chapter', 'article', 'video']) {
    const kinds = [], events = []
    const request = { scope, input: scope === 'article' ? 'https://example.com/article' : source, text: source }
    const gen = runGuidedReading({ request, message: { bookId: 'book', chapter: '第一章', selectedText: source },
      chapterText: async () => source, loadUrl: async () => ({ title: '文章', text: source }), attribution: true,
      onEvent: e => events.push(e), search: async () => ({ items: [], stats: {} }),
      complete: ({ kind, messages }) => {
        kinds.push(kind)
        if (kind.startsWith('视频')) throw Error('测试保留已排版原文')
        if (kind === '观点归属') return JSON.stringify({ citations: [{ speaker: '原始来源', first: '被引述的真实原话。', last: '被引述的真实原话。', certainty: 'high' }] })
        if (kind === '引述核查') return JSON.stringify({ checks: [{ id: 'Q1', status: '未核实', sourceIds: [], finding: '未取得原始出处。' }] })
        if (kind === '代读分段') return JSON.stringify({ mode: 'guided', reason: '实际对照引用与论点', overall: '先交代背景。', structure: '先讲原话再展开。', points: [{ cut: 1, claim: '前提与背景', note: '作为一个整体理解' }] })
        assert.equal(kind, '代读段落观点')
        const material = materialOf(messages[0].content)
        assert.equal(material.sourceUnits[0].id, 1)
        assert.equal(material.sourceUnits[0].text, '被引述的真实原话。')
        assert.match(messages[0].content, /未取得原始出处/)
        return JSON.stringify({ kind: 'pass', title: '前提', reason: '背景可略', body: '先记住这个前提。[原文]', highlights: [1], usedDiscussionIds: [] })
      },
    })
    for await (const _ of gen) {}
    assert.deepEqual(kinds.filter(k => !k.startsWith('视频')), ['观点归属', '引述核查', '代读分段', '代读段落观点'], scope)
    if (scope !== 'video') assert.equal(kinds.some(k => k.startsWith('视频')), false)
    const section = events.find(e => e.type === 'guided-reading').meta.sections[0]
    assert.deepEqual(section.highlightUnitIds, [1], scope)
    assert.equal(section.citations[0].check.status, '未核实', scope)
  }
  const fs = await import('node:fs')
  const main = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(main, /attribution: options.guidedReading.request.scope !== 'onward'/, '生产入口为全部固定范围来源开启归属辨认')
})

test('各段查找、相关判断和取料并发准备，讲解仍按原文顺序采用对应报告', { timeout: 3000 }, async () => {
  const claims = ['甲主张', '乙主张', '丙主张']
  const source = ['第一段原文。', '第二段原文。', '第三段原文。'].join('\n\n')
  const makeBarrier = () => {
    const started = []
    const gate = Promise.withResolvers()
    return { started, enter: async claim => {
      started.push(claim)
      if (started.length === 3) gate.resolve()
      await gate.promise
    } }
  }
  const retrieval = makeBarrier(), feedback = makeBarrier(), reports = makeBarrier()
  const written = []
  for await (const _ of runGuidedReading({ request: { scope: 'video', text: source }, message: {},
    retrieve: async claim => { await retrieval.enter(claim); return [{ id: claim, matchedText: '命中' + claim }] },
    nodeOf: id => ({ id, discussions: [] }),
    recordReadingFeedback: async ({ query }) => { await feedback.enter(query) },
    prepareDiscussionReports: async ({ bite, matches }) => {
      await reports.enter(bite.claim)
      assert.equal(matches[0].id, bite.claim)
      return { reports: [{ id: bite.claim, report: '这一段的报告：' + bite.claim }], discussions: [], notice: '' }
    },
    complete: async ({ kind, messages }) => {
      if (kind.startsWith('视频')) throw Error('保留输入字幕')
      if (kind === '代读分段') return { mode: 'guided', reason: '分别有论证需要展开', overall: '三个观点',
        structure: '按原文顺序', points: claims.map((claim, i) => ({ cut: i + 1, claim, note: '独立论证' })) }
      assert.equal(kind, '代读段落观点')
      assert.equal(reports.started.length, 3, '第一段写作前，各段都已启动取料')
      const material = materialOf(messages[0].content)
      const claim = claims[written.length]
      assert.equal(material.claim, claim)
      assert.match(messages[0].content, new RegExp('这一段的报告：' + claim))
      written.push(claim)
      return { kind: 'pass', title: claim, reason: '概括即可', body: '这一段交代了相应观点。', usedDiscussionIds: [] }
    },
  })) {}
  assert.deepEqual(retrieval.started, claims)
  assert.deepEqual(feedback.started, claims)
  assert.deepEqual(reports.started, claims)
  assert.deepEqual(written, claims)
})

test('正文同时生成，后段只读已有claim；乱序完成仍按原文排列并去重映射', { timeout: 3000 }, async () => {
  const quote = '同一处原文。'
  const source = [quote, quote, quote].join('\n\n')
  const claims = ['甲主张', '乙主张', '丙主张']
  const gates = claims.map(() => Promise.withResolvers())
  const started = [], finished = [], events = [], progress = []
  for await (const _ of runGuidedReading({ request: { scope: 'video', text: source }, message: {},
    onEvent: e => events.push(e), progress: p => progress.push(p),
    complete: async ({ kind, messages }) => {
      if (kind.startsWith('视频')) throw Error('保留原字幕')
      if (kind === '代读分段') return { mode: 'guided', reason: '需要分别展开', overall: '三个主张', structure: '按原文顺序',
        points: claims.map((claim, i) => ({ cut: i + 1, claim, note: '独立论证' })) }
      assert.equal(kind, '代读段落观点')
      const m = materialOf(messages[0].content)
      const i = claims.indexOf(m.claim)
      assert.deepEqual(m.before, i ? claims.slice(0, i).map(claim => ({ claim })) : undefined)
      started.push(m.claim)
      if (started.length === 3) queueMicrotask(() => [...gates].reverse().forEach(g => g.resolve()))
      await gates[i].promise
      finished.push(m.claim)
      return { kind: 'read', title: '标题' + m.claim, body: '原文措辞值得亲看。[原文]', highlights: [1], usedDiscussionIds: [] }
    },
  })) {}
  assert.deepEqual(started, claims)
  assert.deepEqual(finished, [...claims].reverse())
  const sections = events.find(e => e.type === 'guided-reading').meta.sections
  assert.deepEqual(sections.map(s => s.title), claims.map(c => '标题' + c))
  assert.equal(sections[0].highlights.length, 1)
  assert.equal(sections[1].highlights, undefined)
  assert.equal(sections[2].highlights, undefined)
  assert.deepEqual(progress.map(p => p.done), [0, 1, 2, 3])
})

test('视频与选段都保留带过重理由、亲读重讲解的要求，视频不再覆盖为一律展开', async () => {
  const source = '第一段原文。\n\n第二段原文。'
  for (const scope of ['selection', 'video']) {
    const systems = []
    for await (const _ of runGuidedReading({ request: { scope, text: source, input: source }, message: {},
      complete: async ({ kind, system, messages }) => {
        if (kind.startsWith('视频')) throw Error('保留输入字幕')
        if (kind === '代读分段') return { mode: 'guided', reason: '有独立论证', overall: '两个观点', structure: '按原文顺序',
          points: [{ cut: 1, claim: '重复前文' }, { cut: 2, claim: '解释关键区别' }] }
        assert.equal(kind, '代读段落观点')
        systems.push(system)
        assert.match(system, /pass以不必亲读的具体理由为主/)
        assert.match(system, /read以帮助读懂原文的讲解为主/)
        const prompt = messages[0].content
        assert.match(prompt, /正文先直接说为什么不必亲读/)
        assert.match(prompt, /亲读（read）：正文以讲解为主/)
        assert.doesNotMatch(prompt, /带过段先讲清内容|亲读段只给简短阅读指引|body 本身就是推荐亲读的具体理由/)
        if (scope === 'video') assert.match(prompt, /视频有值得展开的内容，不等于每段都要展开/)
        const pass = materialOf(prompt).claim === '重复前文'
        return { kind: pass ? 'pass' : 'read', title: pass ? '重复' : '区别',
          body: pass ? '这里只重申前面的结论，没有增加依据，不必细读。' : '这里要分清先后发生和因果关系，后者还需要排除其他解释。', usedDiscussionIds: [] }
      },
    })) {}
    assert.equal(systems.length, 2, scope)
  }
})

test('视频只兑现标题噱头时：整篇只检索一次，用真实旧讨论写一个总体判断', async () => {
  const calls = [], queries = [], events = []
  const text = '为什么越节省越浪费？作者只说节省有益。'
  const claim = '节省为何反而浪费'
  const body = '你以前问过同样的钱究竟省在了哪里，这条只说节省有益，没有交代钱怎样反而浪费了，可以带过。'
  for await (const _ of runGuidedReading({ request: { scope: 'video', input: text, text }, message: {},
    onEvent: e => events.push(e), retrieve: async q => { queries.push(q); return [] },
    prepareDiscussionReports: async () => ({ reports: [{ id: 'old', report: '用户问过钱究竟省在哪。' }], discussions: [] }),
    complete: ({ kind, messages }) => {
      if (kind.startsWith('视频')) throw Error('保留输入字幕')
      calls.push(kind)
      if (kind === '代读分段') return { mode: 'report', claim, reason: '没有解释反转' }
      assert.equal(kind, '代读视频总体判断')
      assert.match(messages[0].content, /用户问过钱究竟省在哪/)
      assert.match(messages[0].content, /“你”只指这位读者/)
      assert.match(messages[0].content, /这条视频的作者想说明/)
      return { body, usedDiscussionIds: ['old', 'unknown'] }
    } })) {}
  assert.deepEqual(calls, ['代读分段', '代读视频总体判断'])
  assert.deepEqual(queries, [claim])
  const meta = events.find(e => e.type === 'guided-reading').meta
  assert.equal(meta.mode, 'report')
  assert.deepEqual(meta.sections, [])
  assert.deepEqual(readingBlocks(meta).map(b => b.text), [body])
  assert.deepEqual(events.find(e => e.type === 'used').nodes, ['old'])
})
