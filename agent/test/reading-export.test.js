import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { escapeHtml, buildReadingHtml, markdownToSafeHtml, pdfFileName, htmlFileName, exportReadingHtml, findPdfBrowser } from '../../receiver/reading-export.js'

test('PDF 导出：Markdown 排版保留格式，原始 HTML 被转义，链接协议受限', () => {
  const html = markdownToSafeHtml('# 标题\n\n**重点** 与 [正常](https://example.com) 和 [危险](javascript:alert(1))\n\n<script>alert(1)</script>\n\n![远程跟踪图](https://tracker.example/a.png)')
  assert.ok(html.includes('<h1>标题</h1>'))
  assert.ok(html.includes('<strong>重点</strong>'))
  assert.ok(html.includes('href="https://example.com"'))
  assert.ok(!html.includes('javascript:alert'))
  assert.ok(!html.includes('<script>alert'))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('远程跟踪图'), '图片说明文字保留')
  assert.ok(!html.includes('<img'), '网页版不能生成会自动请求外部地址的图片标签')
})

test('PDF 导出：封面标题与元信息被转义，文件名去掉 Windows 非法字符且有稳定扩展名', () => {
  const html = buildReadingHtml({ title: '<视频>：A/B*标题', content: '正文', scope: '整个视频', createdAt: 1, now: 2 })
  assert.ok(html.includes('视频代读'))
  assert.ok(html.includes('&lt;视频&gt;：A/B*标题'))
  assert.ok(!html.includes('<h1 class="doc-title"><视频>'))
  const name = pdfFileName({ title: 'a/b:c*"d?e<f>g|h', scope: '整个视频', now: new Date(2026, 11, 19, 16, 30, 5, 7).getTime() })
  assert.match(name, /^视频代读-a_b_c__d_e_f_g_h-20261219-163005-007\.pdf$/)
  assert.ok(name.length <= 90)
})

test('网页版导出：单文件 HTML 带移动端自适应样式，不再写 PDF 导出字样', () => {
  const now = new Date(2026, 11, 19, 18, 30, 5, 7).getTime()
  const html = buildReadingHtml({ title: '<视频>：A/B', content: '## 正文\n\n### 小节一\n\n**重点**\n\n### 小节二\n\n结尾', scope: '整个视频', createdAt: 1, format: 'html', now })
  assert.ok(html.startsWith('<!doctype html>'))
  assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'))
  assert.ok(html.includes('@media screen'))
  assert.ok(html.includes('@media screen and (max-width: 520px)'))
  assert.ok(html.includes('网页导出于'))
  assert.ok(!html.includes('PDF 导出于'))
  assert.ok(!html.includes('<script'))
  assert.ok(!/<(?:link|img|iframe)\b/i.test(html), '不依赖外部样式、图片或嵌入页面')
  assert.ok(!/url\(/i.test(html), '样式里不引用外部资源')
  assert.ok(html.includes('&lt;视频&gt;：A/B'), '标题仍转义')
  assert.ok(html.includes('<h2 id="doc-section-1">正文</h2>'))
  assert.ok(html.includes('<h3 id="doc-section-2">小节一</h3>'))
  assert.ok(html.includes('<strong>重点</strong>'))
  // PDF 的默认输出保持原样
  // 网页版的原生交互：目录能展开/收起，目录项是跳到章节锚点的链接，回到顶部也有锚点。
  assert.ok(html.includes('<details class="doc-toc"><summary>目录</summary>'))
  assert.ok(html.includes('<nav class="doc-toc-list" aria-label="本文目录">'))
  assert.ok(html.includes('<a class="doc-toc-link doc-toc-h2" href="#doc-section-1">正文</a>'))
  assert.ok(html.includes('<a class="doc-toc-link doc-toc-h3" href="#doc-section-2">小节一</a>'))
  assert.ok(html.includes('<a class="doc-toc-link doc-toc-h3" href="#doc-section-3">小节二</a>'))
  assert.ok(html.includes('<article class="doc" id="doc-top">'))
  assert.ok(html.includes('<a class="doc-top-link" href="#doc-top">回到顶部</a>'))
  assert.ok(html.includes('@media screen and (prefers-reduced-motion: reduce)'), '保留减少动效偏好')
  const pdf = buildReadingHtml({ title: '标题', content: '正文', now })
  assert.ok(pdf.includes('PDF 导出于'))
  assert.ok(!pdf.includes('<details class="doc-toc"') && !pdf.includes('doc-top-link" href'), 'PDF 不含网页交互浮层')
  assert.ok(!pdf.includes('id="doc-section-1"'), 'PDF 标题不加入网页锚点')
  const pdfWithImage = buildReadingHtml({ title: '标题', content: '![图](https://example.com/a.png)', format: 'pdf', now })
  assert.ok(pdfWithImage.includes('<img'), 'PDF 原有图片语法行为不变')
  assert.ok(!html.includes('<img'))
})

test('网页版文件：写入 data/exports 同类的导出目录，扩展名、字节数与内容一致，不用浏览器', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-html-export-'))
  try {
    const now = new Date(2026, 11, 19, 16, 30, 5, 7).getTime()
    assert.equal(htmlFileName({ title: 'a/b:c*"d?e<f>g|h', scope: '整个视频', now }), '视频代读-a_b_c__d_e_f_g_h-20261219-163005-007.html')
    const out = exportReadingHtml({ title: '网页标题', content: '# 正文\n\n[外链](https://example.com)', scope: '整个视频', createdAt: 1, exportsDir: dir, now })
    assert.equal(out.fileName, '视频代读-网页标题-20261219-163005-007.html')
    assert.equal(out.filePath, path.join(dir, out.fileName))
    assert.equal(out.title, '网页标题')
    const disk = fs.readFileSync(out.filePath, 'utf8')
    assert.equal(out.bytes, fs.statSync(out.filePath).size)
    assert.ok(disk.includes('网页导出于'))
    assert.ok(disk.includes('<h1 id="doc-section-1">正文</h1>'))
    assert.ok(disk.includes('<a class="doc-top-link" href="#doc-top">回到顶部</a>'), '只有一处标题时不显示目录，但仍有回到顶部')
    assert.ok(!disk.includes('<details class="doc-toc"'), '单个标题不需要多余目录按钮')
    assert.ok(disk.includes('href="https://example.com"'))
    assert.deepEqual(fs.readdirSync(dir), [out.fileName], '只产出一个自包含 .html 文件')
    assert.throws(() => exportReadingHtml({ title: '空', content: '   ', exportsDir: dir }), /没有可导出的正文/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('真实代读的结构化 HTML 快照：复用结果页结构与样式，带目录/切换/外观/原文交互，危险正文不变成可执行脚本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-snapshot-'))
  try {
    const evil = '<img src=x onerror=alert(1)><script>alert(1)</script>'
    const reading = {
      scope: '整条笔记', chars: 13, sourceText: '这是原文的一句话。', intent: '想快速看懂',
      burden: { aiChars: 12, readChars: 0, readRatio: 0, originalChars: 13 },
      url: 'https://example.com/post', coverage: '', notice: '',
    }
    const doc = {
      id: 77, title: '<标题>' + evil, createdAt: 1000, conversation: '_common', reading,
      blocks: [
        { id: 'intro', kind: 'explanation', title: '引入', text: '导语', markdown: '**导语**' + evil },
        { id: 'section-0', kind: 'explanation', title: '先看结论', text: '先看结论[原文]。', markdown: '先看结论**加粗**' + evil + '[原文]。', mode: 'pass', reason: '' },
        { id: 'source-0', kind: 'source', title: '先看结论', text: '这是原文的一句话。', start: 0, end: 9, highlights: [{ start: 0, end: 2 }] },
      ], sources: [],
    }
    const out = exportReadingHtml({ title: doc.title, content: '旧 Markdown 正文', scope: reading.scope, createdAt: doc.createdAt, exportsDir: dir, document: doc, now: 2 })
    assert.match(out.fileName, /\.html$/)
    assert.equal(out.bytes, fs.statSync(out.filePath).size)
    const html = fs.readFileSync(out.filePath, 'utf8')
    // 与真实代读结果页同一套结构、样式、控件
    assert.ok(html.includes('CoRead 离线代读快照'))
    // 不执行脚本也能看到真实正文：服务端先把标题、导语、逐段判断、原文范围写进 HTML
    const staticArticle = html.match(/<article id="reading-document">([\s\S]*?)<\/article>/)?.[1] || ''
    assert.ok(staticArticle.includes('<h1>&lt;标题&gt;'), '静态正文先有真实标题')
    assert.ok(staticArticle.includes('<strong>导语</strong>'), '静态正文先有导语')
    assert.ok(staticArticle.includes('先看结论'), '静态正文先有逐段讲解')
    assert.ok(staticArticle.includes('查看带过的原文'), '静态正文先有原文折叠入口')
    assert.ok(!staticArticle.includes('正在打开代读结果'), '预览不能只剩加载占位文字')
    assert.ok(!staticArticle.includes('<script'), '静态正文段里没有脚本')
    assert.ok(html.includes('<header class="topbar">'))
    assert.ok(html.includes('id="result-tab"') && html.includes('id="reader-tab"'))
    assert.ok(html.includes('id="appearance-btn"') && html.includes('id="appearance-panel"'))
    assert.ok(html.includes('id="toc-btn"') && html.includes('id="toc-panel"'))
    assert.ok(html.includes('id="reading-scroll"') && html.includes('id="source-reader-scroll"'))
    assert.ok(html.includes('.reading-section') && html.includes('.source-preview'), '内嵌原结果页样式，不引用外部 CSS')
    assert.ok(!/<link[^>]+stylesheet/i.test(html) && !/<script[^>]+src=/i.test(html), '无外部资源请求')
    // 正文里恶意 HTML 只当文字；数据脚本中 < 被转成 \u003c，不能提前闭合脚本
    assert.ok(!html.includes('<img src=x onerror=alert(1)>'))
    assert.ok(!html.includes('<script>alert(1)</script>'))
    const m = html.match(/<script id="coread-reading-data" type="application\/json">([\s\S]*?)<\/script>/)
    assert.ok(m, '有内嵌的结构化数据')
    assert.ok(!m[1].includes('<'), 'JSON 数据里没有裸 <，不会闭合脚本标签')
    const data = JSON.parse(m[1])
    assert.equal(data.result.title, '<标题>' + evil)
    assert.equal(data.result.blocks.length, 3)
    assert.equal(data.result.blocks[0].html, '**导语**'.replace('**导语**', '<strong>导语</strong>') + '&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(1)&lt;/script&gt;')
    assert.deepEqual(data.toc.map(x => x.title), ['导语', '先看结论'])
    assert.equal(data.result.sources.length, 0)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
