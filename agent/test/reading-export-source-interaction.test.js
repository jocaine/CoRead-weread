// 离线代读快照的「原文」页：被讲解引用的范围要有常驻标黄（标志）和查看对应讲解/跳回（交互）。
// 这里检查生成出来的 HTML 确实带着这套阅读器与数据；真实渲染/点击/键盘操作见会话里的 Chrome 验证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReadingSnapshotHtml } from '../../receiver/reading-export.js'

function snapshot() {
  const reading = { scope: '整条笔记', chars: 24, sourceText: '第一句原文。第二句原文。第三句原文。', intent: '', burden: null, url: 'https://example.com/n/1', coverage: '', notice: '' }
  const doc = {
    id: 1, title: '测试笔记', createdAt: 1000, conversation: 'video_xhs_test', reading,
    blocks: [
      { id: 'intro', kind: 'explanation', title: '引入', text: '导语', markdown: '导语' },
      { id: 'section-0', kind: 'explanation', title: '第一段', text: '甲 & 乙，这句判断有原文依据[原文]。', markdown: '甲 & 乙，这句**判断**有原文依据[原文]。', mode: 'pass' },
      { id: 'source-0', kind: 'source', title: '第一段', text: '第一句原文。', start: 0, end: 6, highlights: [{ start: 0, end: 6 }] },
      { id: 'section-1', kind: 'explanation', title: '第二段', text: '另一句判断[原文]。', markdown: '另一句判断[原文]。', mode: 'pass' },
      { id: 'source-1', kind: 'source', title: '第二段', text: '第三句原文。', start: 12, end: 18, highlights: [{ start: 0, end: 6 }] },
    ],
    sources: [],
  }
  return buildReadingSnapshotHtml({ document: doc, title: doc.title, content: '', scope: reading.scope, createdAt: 1000, now: 2 })
}

test('快照：「原文」页有标黄与对应讲解交互的阅读器代码和说明标志', () => {
  const html = snapshot()
  assert.match(html, /source-used/, '原文页的标黄样式与元素类')
  assert.match(html, /reading-explanation-preview/, '原文页的对应讲解浮窗')
  assert.match(html, /这段原文对应的讲解/, '浮窗标题')
  assert.match(html, /看讲解/, '跳回代读结果的按钮文案')
  assert.match(html, /标黄的是讲解用到的/, '原文页的图例（标志）说明')
  assert.match(html, /function decorateFullSource/, '原文全文按引用范围标黄的函数')
  assert.match(html, /function jumpToExplanation/, '从原文跳回对应讲解的函数')
  assert.match(html, /dataset\.hitRefs = block\.id/, '原文块每一处高亮带可反查的键')
})

test('快照：原文全文和每段的 highlights 都写进内嵌数据，供阅读器定位', () => {
  const html = snapshot()
  const m = html.match(/<script id="coread-reading-data" type="application\/json">([\s\S]*?)<\/script>/)
  assert.ok(m)
  const data = JSON.parse(m[1])
  assert.equal(data.result.reading.sourceText, '第一句原文。第二句原文。第三句原文。')
  assert.deepEqual(data.result.blocks.find(b => b.id === 'source-1').highlights, [{ start: 0, end: 6 }])
  assert.equal(data.result.blocks.find(b => b.id === 'source-1').start, 12)
})

test('快照：有可点击的原出处，脚本被禁用时静态正文也保留该链接', () => {
  const html = snapshot()
  assert.match(html, /<a class="source-link" href="https:\/\/example\.com\/n\/1"[^>]*>打开原出处<\/a>/)
})

test('手机预览禁用脚本时，黄线是原生链接，点每句都能打开各自的原句', () => {
  const article = snapshot().match(/<article id="reading-document">([\s\S]*?)<\/article>/)?.[1] || ''
  assert.doesNotMatch(article, /\[原文\]/)
  assert.match(article, /href="#source-quote-0-0"><mark>甲 &amp; 乙，这句<strong>判断<\/strong>有原文依据。<\/mark><\/a>/)
  assert.match(article, /id="source-quote-0-0"><div>.*?<blockquote class="source-preview-copy">第一句原文。<\/blockquote><a href="#source-quote-0-0-link">回到讲解<\/a>/)
  assert.match(article, /href="#source-quote-1-0"><mark>另一句判断。<\/mark>/)
  assert.match(article, /id="source-quote-1-0"><div>.*?<blockquote class="source-preview-copy">第三句原文。<\/blockquote>/)
})
