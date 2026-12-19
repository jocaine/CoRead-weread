// 小红书图文笔记的正文判定（video-source-xhs.js）：
// 只认 note.desc；desc 为空时如实报"正文在图片里"，绝不拿标题冒充正文（2026-12-14 用户实报）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../video-source-xhs.js', import.meta.url), 'utf8')
const NOTE_ID = '6b1393d0000000001600b6b7'
const HREF = 'https://www.xiaohongshu.com/explore/' + NOTE_ID + '?xsec_token=tk&xsec_source=pc_user'

function xhsId(raw) {
  const match = String(raw || '').match(/\/(?:explore|discovery\/item)\/([0-9a-f]{24})/i)
  return match ? match[1].toLowerCase() : ''
}

/** 起一个假页面：MAIN world 桥返回给定的 page 数据，返回内容脚本的消息处理器。 */
function run(pageOrPages) {
  const pages = Array.isArray(pageOrPages) ? pageOrPages.slice() : [pageOrPages]
  const messageListeners = []
  const respondListeners = []
  let vmGlobal = null
  const context = {
    location: { hostname: 'www.xiaohongshu.com', href: HREF, search: '', pathname: '/explore/' + NOTE_ID },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    console,
    setTimeout,
    clearTimeout,
    URL,
    addEventListener: (type, fn) => { if (type === 'message') messageListeners.push(fn) },
    removeEventListener: (type, fn) => {
      const index = messageListeners.indexOf(fn)
      if (index >= 0) messageListeners.splice(index, 1)
    },
    postMessage: data => {
      if (data.__coreadXhs !== 'coread-xhs-request') return
      const page = pages.length > 1 ? pages.shift() : pages[0]
      const reply = { __coreadXhs: 'coread-xhs-response', reqId: data.reqId, data: page }
      for (const fn of [...messageListeners]) fn({ source: vmGlobal, data: reply })
    },
    chrome: { runtime: { onMessage: { addListener: fn => respondListeners.push(fn) } } },
  }
  context.window = context
  context.CoReadVideoUrl = { xhsId }
  vm.createContext(context)
  vmGlobal = vm.runInContext('globalThis', context)
  vm.runInContext(source, context)
  return respondListeners[0]
}

function read(handler, action = 'coreadXhsNote') {
  return new Promise(resolve => {
    assert.ok(handler, '内容脚本应该注册了消息监听')
    handler({ action }, {}, resolve)
  })
}

test('desc 为空时：如实报"正文在图片里"，不拿标题冒充正文', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '阶跃大牛总结最精彩部分，居然还没有人讲', text: '', cover: 'https://example.test/cover.jpg',
  }))
  assert.equal(result.ok, false)
  assert.match(result.error, /图片/)
  assert.equal(result.text, undefined)
})

test('desc 为空但页面给到图片时：如实报告"需要识别图片文字"，不拿标题冒充正文', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '阶跃大牛总结最精彩部分，居然还没有人讲', text: '',
    images: ['https://sns-webpic-qc.xhscdn.com/a.webp', 'https://sns-webpic-qc.xhscdn.com/b.webp'],
    cover: 'https://example.test/cover.jpg',
  }))
  assert.equal(result.ok, true)
  assert.equal(result.text, '')
  assert.equal(result.needsImageText, true)
  assert.deepEqual(result.images, ['https://sns-webpic-qc.xhscdn.com/a.webp', 'https://sns-webpic-qc.xhscdn.com/b.webp'])
})

test('desc 只有一串话题标签：不算正文，必须走图片识别', async () => {
  // 2026-12-14 实测的真实 desc：100+ 字，但全是话题标签，正文在图片里
  const hashtags = '#HarnessEngineering[话题]# #MiniMax[话题]# #AI产品经理[话题]# #ContextEngineering[话题]# #论文解读[话题]# #技术分享[话题]##agent效率[话题]# #agent评测[话题]#'
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: 'Agent 的三层效率模型', text: hashtags, images: ['https://a.test/1.webp'],
  }))
  assert.equal(result.ok, true)
  assert.equal(result.needsImageText, true)
  assert.equal(result.text, '', '话题标签不该当成正文交给代读')
})

test('正文后面带话题标签：短描述仍需识图，话题剔掉且正文保留', async () => {
  const body = '这段是作者自己写的正文，讲了三个层次和每个层次判断的标准：第一层看输入，第二层看过程，第三层看结果，后面还会展开每一层的判据和例子，不需要再去识别图片里的字了。'
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: body + ' #AI[话题]# #效率[话题]#', images: ['https://a.test/1.webp'],
  }))
  assert.equal(result.ok, true)
  assert.equal(result.text, body)
  assert.equal(result.needsImageText, true)
})

test('描述很短 + 有图：仍标记需要图片文字识别（正文大概率在图上）', async () => {
  const short = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: '分享一个方法👇 #AI', images: ['https://a.test/1.webp'],
  }))
  assert.equal(short.ok, true)
  assert.equal(short.needsImageText, true)
  assert.equal(short.text, '分享一个方法👇 #AI')

  const long = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: '这是一段已经足够长的描述正文，'.repeat(5), images: ['https://a.test/1.webp'],
  }))
  assert.equal(long.ok, true)
  assert.equal(long.needsImageText, true)
})

test('desc 只有空白时同样不算正文', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: '  \n\t ', cover: '',
  }))
  assert.equal(result.ok, false)
  assert.equal(result.text, undefined)
})

test('desc 有正文时：正文原样交出，标题只当标题', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: '这是真正的正文，描述了图里的内容。', cover: 'https://example.test/cover.jpg',
  }))
  assert.equal(result.ok, true)
  assert.equal(result.text, '这是真正的正文，描述了图里的内容。')
  assert.equal(result.title, '标题')
  assert.equal(result.chars, result.text.length)
})

test('当前内容脚本同时认 V2 消息名，旧标签页补注入后能读到笔记', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '标题', text: '这是真正的正文。',
  }), 'coreadXhsNoteV2')
  assert.equal(result.ok, true)
  assert.equal(result.text, '这是真正的正文。')
})

test('从信息流点开时先读到只有封面的占位笔记：等一拍，拿到补齐的 16 张图和描述再返回', async () => {
  const partial = {
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '强制轮流给老人养老，是最大的不孝', text: '',
    images: ['https://sns-webpic-qc.xhscdn.com/cover.webp'],
  }
  const fullImages = Array.from({ length: 16 }, (_, i) => 'https://sns-webpic-qc.xhscdn.com/' + i + '.jpg')
  const full = {
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note',
    title: '强制轮流给老人养老，是最大的不孝', text: '强制轮流养老让老人频繁搬家，破坏熟悉感和生活锚。',
    images: fullImages,
  }
  const result = await read(run([partial, partial, full]))
  assert.equal(result.ok, true)
  assert.equal(result.images.length, 16, '占位笔记只有 1 张封面，等详情补齐后应拿到全部 16 张')
  assert.deepEqual(result.images, fullImages)
  assert.match(result.text, /频繁搬家/)
  assert.equal(result.needsImageText, true)
})

test('一直是只有封面且无描述的笔记：超时后照旧交出这一张图，不假装成失败', async () => {
  const result = await read(run({
    ok: true, site: 'xiaohongshu', noteId: NOTE_ID, kind: 'note', title: '只有一张图的笔记', text: '',
    images: ['https://sns-webpic-qc.xhscdn.com/only.webp'],
  }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.images, ['https://sns-webpic-qc.xhscdn.com/only.webp'])
  assert.equal(result.needsImageText, true)
})
