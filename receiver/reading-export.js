/**
 * 代读结果 → 适合手机阅读的 PDF 或单文件网页（HTML）。
 * 本地数据仍是 Markdown（result.content）；导出时先渲染成排版 HTML：
 *   - PDF：用本机已安装的 Chrome / Edge 无头模式打印成 A4；
 *   - HTML：直接把带阅读交互的自包含网页存成 .html，不依赖外部字体、图片或样式资源。
 * 不引入 PDF 浏览器库，也不改原始内容。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { emphasisHtml, tocEntries } from '../extension/shared/guided-reading-model.js'
import { emphasisText } from '../agent/lib/guided-reading-blocks.js'
import { sentenceSourceAnchors } from '../extension/shared/reading-source-preview.js'
import { sourcePopoverBox, placeSourcePopover, revealSourceHighlight } from '../extension/shared/source-popover-position.js'
import { PACKAGE_ROOT } from '../agent/lib/paths.js'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { marked } = require('./vendor/marked.umd.cjs')

export function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

export function markdownToSafeHtml(markdown, { allowImages = false } = {}) {
  const renderer = new marked.Renderer()
  // 代读结果来自模型/字幕，可能夹原始 HTML；PDF 只保留文字，不让标签或脚本生效。
  renderer.html = (html) => escapeHtml(typeof html === 'string' ? html : (html && html.text) || '')
  // 单文件网页必须自包含：默认不生成 <img>（否则打开就会请求外部地址），只保留图片说明文字。
  // PDF 沿用原有排版，允许图片语法由打印浏览器处理。
  if (!allowImages) renderer.image = (href, title, text) => escapeHtml(typeof text === 'string' ? text : (text && text.text) || '')
  const oldLink = renderer.link.bind(renderer)
  renderer.link = (href, title, text) => /^(https?:\/\/|mailto:)/i.test(String(href || '')) ? oldLink(href, title, text) : text
  return marked.parse(String(markdown || ''), { gfm: true, breaks: true, renderer })
}

/**
 * 给网页版正文里的标题加稳定锚点，并生成本地目录数据。
 * 只处理 Marked 生成的纯 <h1>…<h4>；原始 HTML 已转义成文字，不会混进来。
 * 目录与“回到顶部”全靠浏览器原生锚点和 <details>，不需要脚本。
 */
function addHeadingAnchors(body) {
  const headings = []
  const html = String(body).replace(/<h([1-4])>([\s\S]*?)<\/h\1>/g, function (whole, level, inner) {
    const id = 'doc-section-' + (headings.length + 1)
    const plain = inner.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
    headings.push({ level: Number(level), id, text: plain || '章节' })
    return '<h' + level + ' id="' + id + '">' + inner + '</h' + level + '>'
  })
  return { html, headings }
}

export function buildReadingHtml({ title, content, scope = '', createdAt = 0, format = 'pdf', now = Date.now() }) {
  const scopeLabel = scope === '整个视频' ? '视频代读' : /笔记|图文/.test(scope) ? '图文代读' : '代读'
  const created = createdAt ? new Date(createdAt).toLocaleString('zh-CN', { hour12: false }) : ''
  const generated = new Date(now).toLocaleString('zh-CN', { hour12: false })
  const meta = [created ? '内容生成于 ' + created : '', (format === 'html' ? '网页导出于 ' : 'PDF 导出于 ') + generated].filter(Boolean).join('　·　')
  const rendered = format === 'html'
    ? addHeadingAnchors(markdownToSafeHtml(content, { allowImages: false }))
    : { html: markdownToSafeHtml(content, { allowImages: true }), headings: [] }
  const body = rendered.html
  let readingNav = ''
  let backTop = ''
  if (format === 'html') {
    backTop = '<a class="doc-top-link" href="#doc-top">回到顶部</a>'
    if (rendered.headings.length >= 2) {
      const links = rendered.headings.map(function (h) {
        return '<a class="doc-toc-link doc-toc-h' + h.level + '" href="#' + h.id + '">' + h.text + '</a>'
      }).join('')
      readingNav = '<details class="doc-toc"><summary>目录</summary><nav class="doc-toc-list" aria-label="本文目录">' + links + '</nav></details>'
    }
  }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
@page { size: A4; margin: 19mm 18mm 21mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: #202622; background: #fff; font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif; font-size: 10.5pt; line-height: 1.82; }
.doc-cover { border-bottom: 1.5px solid #c8d5cc; padding-bottom: 12pt; margin-bottom: 16pt; }
.eyebrow { color: #3d7a5b; font-size: 9pt; font-weight: 700; letter-spacing: .08em; margin-bottom: 7pt; }
h1.doc-title { margin: 0 0 7pt; color: #17261e; font-size: 22pt; line-height: 1.36; font-weight: 700; letter-spacing: -.01em; }
.doc-meta { color: #748078; font-size: 8.5pt; line-height: 1.6; }
.content > :first-child { margin-top: 0; }
.content h1, .content h2, .content h3, .content h4 { color: #1b2b22; font-weight: 700; line-height: 1.45; break-after: avoid; page-break-after: avoid; }
.content h1 { font-size: 17pt; margin: 18pt 0 8pt; }
.content h2 { font-size: 14.5pt; margin: 16pt 0 7pt; padding-bottom: 4pt; border-bottom: 1px solid #e0e8e3; }
.content h3 { font-size: 12pt; margin: 13pt 0 6pt; }
.content h4 { font-size: 10.8pt; margin: 11pt 0 5pt; }
.content p { margin: 0 0 8pt; orphans: 3; widows: 3; }
.content strong { color: #17261e; font-weight: 700; }
.content em { color: #34483b; }
.content ul, .content ol { margin: 5pt 0 9pt; padding-left: 1.55em; }
.content li { margin: 3pt 0; padding-left: .15em; }
.content li > p { margin: 0 0 4pt; }
.content blockquote { margin: 9pt 0 10pt; padding: 6pt 10pt; border-left: 3px solid #6fa58a; background: #f3f8f5; color: #42554a; break-inside: avoid; }
.content blockquote p:last-child { margin-bottom: 0; }
.content code { font-family: Consolas, "Microsoft YaHei", monospace; font-size: 9.3pt; background: #f1f5f2; padding: 1px 3px; border-radius: 3px; }
.content pre { margin: 8pt 0 10pt; padding: 9pt 10pt; background: #f4f6f5; border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; break-inside: avoid; }
.content pre code { padding: 0; background: none; font-size: 9pt; line-height: 1.6; }
.content a { color: #0b6a44; text-decoration: none; }
.content hr { border: none; border-top: 1px solid #dbe4de; margin: 14pt 0; }
.content table { width: 100%; border-collapse: collapse; margin: 9pt 0 12pt; font-size: 9.5pt; }
.content th, .content td { border: 1px solid #d5dfd9; padding: 5pt 7pt; text-align: left; vertical-align: top; }
.content th { background: #f1f6f3; font-weight: 700; }
.content tr { break-inside: avoid; }
.content img { max-width: 100%; }
.doc-footer { margin-top: 20pt; padding-top: 8pt; border-top: 1px solid #e0e8e3; color: #859188; font-size: 8.5pt; line-height: 1.6; }
/* 目录与回到顶部只存在于网页版：打印/PDF 完全不参与排版。 */
.doc-toc, .doc-top-link { display: none; }
@media screen {
  html { background: #f1f5f2; }
  body { max-width: 760px; min-height: 100vh; margin: 0 auto; padding: 24px 40px 76px; background: #fff; font-size: 12pt; line-height: 1.88; }
  .doc-title { overflow-wrap: anywhere; }
  .content { overflow-wrap: anywhere; }
  .content table { display: block; overflow-x: auto; }
  .content a { text-decoration: underline; text-underline-offset: 2px; }
  html { scroll-behavior: smooth; }
  .content h1, .content h2, .content h3, .content h4 { scroll-margin-top: 72px; }
  /* 目录先占位再吸顶：不会压住标题；滚动时按钮留在右上角。 */
  .doc-toc { display: block; position: sticky; top: 12px; width: max-content; margin: 0 0 12px auto; z-index: 10; font-size: 14px; line-height: 1.5; }
  .doc-toc > summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; padding: 9px 14px; border-radius: 999px; background: rgba(255,255,255,.95); color: #17261e; border: 1px solid #d5dfd9; box-shadow: 0 4px 16px rgba(23,38,30,.12); font-weight: 700; }
  .doc-toc > summary::-webkit-details-marker { display: none; }
  .doc-toc > summary::after { content: '▾'; color: #3d7a5b; font-size: 11px; }
  .doc-toc[open] > summary::after { content: '▴'; }
  .doc-toc > summary:focus-visible { outline: 2px solid #0b7a4b; outline-offset: 2px; }
  .doc-toc-list { position: absolute; top: calc(100% + 8px); right: 0; width: min(280px, calc(100vw - 32px)); max-height: 60vh; overflow: auto; padding: 8px; border-radius: 14px; background: #fff; border: 1px solid #d5dfd9; box-shadow: 0 12px 36px rgba(23,38,30,.18); }
  .doc-toc-link { display: block; padding: 8px 10px; border-radius: 8px; color: #17261e !important; text-decoration: none !important; overflow-wrap: anywhere; }
  .doc-toc-link:hover { background: #eef5f1; }
  .doc-toc-h1, .doc-toc-h2 { font-weight: 700; }
  .doc-toc-h3 { padding-left: 24px; color: #34483b !important; font-size: 13px; }
  .doc-toc-h4 { padding-left: 38px; color: #42554a !important; font-size: 13px; }
  .doc-top-link { display: inline-block; position: fixed; right: 16px; bottom: 16px; z-index: 10; padding: 9px 13px; border-radius: 999px; background: rgba(255,255,255,.95); color: #17261e; border: 1px solid #d5dfd9; box-shadow: 0 4px 16px rgba(23,38,30,.12); font-size: 13px; font-weight: 600; text-decoration: none; }
  .doc-top-link:focus-visible { outline: 2px solid #0b7a4b; outline-offset: 2px; }
}
@media screen and (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
}
@media screen and (max-width: 520px) {
  body { padding: 14px 18px 68px; font-size: 12pt; }
  h1.doc-title { font-size: 23pt; }
  .content h1 { font-size: 18pt; }
  .content h2 { font-size: 15.5pt; }
}
</style></head><body>
${readingNav}
<article class="doc" id="doc-top">
<header class="doc-cover"><div class="eyebrow">CoRead · ${escapeHtml(scopeLabel)}</div><h1 class="doc-title">${escapeHtml(title || '代读')}</h1><div class="doc-meta">${escapeHtml(meta)}</div></header>
<div class="content">${body}</div>
<footer class="doc-footer">本文由 CoRead 根据所给内容整理生成，供个人阅读与分享；关键事实请结合原出处核对。</footer>
</article>${backTop}</body></html>`
}

export function findPdfBrowser() {
  const env = process.env.COREAD_BROWSER_EXE
  const candidates = []
  if (env) candidates.push(env)
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
    for (const r of roots) {
      candidates.push(path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      candidates.push(path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    }
    candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe')
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge')
  }
  candidates.push('chrome', 'google-chrome', 'chromium', 'msedge')
  for (const c of candidates) {
    if (path.isAbsolute(c)) { if (fs.existsSync(c)) return c }
    else {
      for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
        for (const ext of process.platform === 'win32' ? ['.exe', ''] : ['']) {
          const p = path.join(dir, c + ext)
          if (fs.existsSync(p)) return p
        }
      }
    }
  }
  return ''
}

export function pdfFileName({ title = '代读', scope = '', now = Date.now() } = {}) {
  const prefix = scope === '整个视频' ? '视频代读' : '代读'
  const safe = String(title || '未命名').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 56) || '未命名'
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + String(d.getMilliseconds()).padStart(3, '0')
  return prefix + '-' + safe + '-' + stamp + '.pdf'
}

export function exportReadingPdf({ title, content, scope = '', createdAt = 0, exportsDir, timeoutMs = 60000, browser = '', now = Date.now() }) {
  if (!String(content || '').trim()) throw new Error('这份代读没有可导出的正文。')
  if (!exportsDir) throw new Error('缺少导出目录。')
  const exe = browser || findPdfBrowser()
  if (!exe) throw new Error('没有找到可用于生成 PDF 的本机 Chrome 或 Edge 浏览器。')
  fs.mkdirSync(exportsDir, { recursive: true })
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-pdf-'))
  const htmlFile = path.join(tmp, 'reading.html')
  const tmpPdf = path.join(tmp, 'reading.pdf')
  const fileName = pdfFileName({ title, scope, now })
  const outPath = path.join(exportsDir, fileName)
  try {
    fs.writeFileSync(htmlFile, buildReadingHtml({ title, content, scope, createdAt, now }), 'utf8')
    const profile = path.join(tmp, 'profile')
    const args = ['--headless=new', '--disable-gpu', '--disable-javascript', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--no-pdf-header-footer', '--print-to-pdf-no-header', '--user-data-dir=' + profile, '--print-to-pdf=' + tmpPdf, pathToFileURL(htmlFile).href]
    const r = spawnSync(exe, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' })
    if (r.error) throw new Error('调用浏览器生成 PDF 失败：' + r.error.message)
    if (!fs.existsSync(tmpPdf) || fs.statSync(tmpPdf).size < 1000) throw new Error('浏览器没有生成 PDF（退出码 ' + (r.status == null ? '超时' : r.status) + '）。')
    fs.copyFileSync(tmpPdf, outPath)
    return { fileName, filePath: outPath, bytes: fs.statSync(outPath).size, title: String(title || '代读') }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

// 这里只拆 emphasisHtml 生成的两类强调标签和五种转义字符，按阅读器共用的纯文字位置给整句加链接。
function staticExplanationHtml(block, refs) {
  const markup = block.html ?? escapeHtml(block.text)
  if (!refs.length && !block.text.includes('[原文]') && !markup.includes('[原文]')) return markup
  const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
  const runs = []
  const emphasis = []
  let end = 0
  for (const part of markup.split(/(<\/?(?:strong|em)>)/g)) {
    if (part.startsWith('</')) { emphasis.pop(); continue }
    if (part.startsWith('<')) { emphasis.push(part.slice(1, -1)); continue }
    if (!part) continue
    const text = part.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => entities[entity])
    runs.push({ text, emphasis: emphasis.slice(), start: end, end: end + text.length })
    end += text.length
  }
  const plain = runs.map(run => run.text).join('')
  const markers = [...plain.matchAll(/\[原文\]/g)].map(m => m.index).reverse()
  const slice = (start, end) => runs.filter(run => run.end > start && run.start < end).map(run => {
    const from = Math.max(start, run.start), to = Math.min(end, run.end)
    // 标记可能正好跨过加粗或斜体的边界，按全文里的位置删掉标记的每个字符。
    let text = run.text.slice(from - run.start, to - run.start)
    for (const offset of markers) {
      if (offset >= to || offset + 4 <= from) continue
      text = text.slice(0, Math.max(0, offset - from)) + text.slice(Math.min(to, offset + 4) - from)
    }
    const html = escapeHtml(text)
    return html ? run.emphasis.reduceRight((body, tag) => '<' + tag + '>' + body + '</' + tag + '>', html) : ''
  }).join('')
  let html = '', cursor = 0
  for (const { start, end, id } of refs) {
    html += slice(cursor, start) + '<a class="snapshot-source-link" id="' + id + '-link" href="#' + id + '"><mark>'
      + slice(start, end) + '</mark></a>'
    cursor = end
  }
  return html + slice(cursor, plain.length)
}

/** 先写完整正文与可以原生点击的原句链接，浏览器允许执行脚本时再接管成完整阅读器。 */
function staticSnapshotHtml(result) {
  const esc = (v) => escapeHtml(v)
  const h = (tag, cls, text) => '<' + tag + (cls ? ' class="' + cls + '"' : '') + '>' + esc(text) + '</' + tag + '>'
  const reading = result.reading || {}; const scope = String(reading.scope || '')
  const deepReading = reading.deepReading === true
  const isVideo = scope === '整个视频'; const SRC = isVideo ? '字幕' : '原文'
  const bits = [scope, (reading.chars || String(reading.sourceText || '').length || 0) + ' 个字符', result.createdAt ? new Date(result.createdAt).toLocaleString('zh-CN', { hour12: false }) : ''].filter(Boolean)
  const out = ['<header class="doc-head"><h1>' + esc(result.title || '代读') + '</h1><div class="doc-meta">' + bits.map(b => '<span>' + esc(b) + '</span>').join('') + '</div></header>']
  const lines = []
  const purpose = String(reading.intent || '').trim(); const burden = reading.burden; const coverage = String(reading.coverage || '').trim(); const notice = String(reading.notice || '').trim()
  if (purpose) lines.push('本次取舍：' + (purpose.length > 160 ? purpose.slice(0, 160) + '…' : purpose))
  if (burden) { const num = n => Number(n || 0).toLocaleString('zh-CN'); lines.push(deepReading ? '篇幅：深度带读 ' + num(burden.aiChars) + ' 字，原文 ' + num(burden.originalChars) + ' 字（' + Math.round((burden.totalRatio || 0) * 100) + '%）' : '篇幅：AI 讲解 ' + num(burden.aiChars) + ' 字，建议亲读' + SRC + ' ' + num(burden.readChars) + ' 字（' + Math.round((burden.readRatio || 0) * 100) + '%）') }
  if (coverage) lines.push('覆盖：' + coverage); if (notice) lines.push('说明：' + notice)
  if (lines.length) out.push('<div class="doc-lines">' + lines.map(x => h('p', 'doc-line', x)).join('') + '</div>')
  if (/^https?:\/\//i.test(reading.url || '')) {
    out.push('<a class="source-link" href="' + esc(reading.url) + '" target="_blank" rel="noopener noreferrer">' + (isVideo ? '打开原视频' : '打开原出处') + '</a>')
  }
  const blockHtml = (block, refs = []) => '<div class="annotatable-block"><div class="reading-copy">'
    + (block.kind === 'explanation' ? staticExplanationHtml(block, refs) : esc(block.text || '')) + '</div></div>'
  const intro = result.blocks[0]
  if (intro && String(intro.text || '').trim()) out.push('<section class="doc-intro" id="intro">' + blockHtml(intro) + '</section>')
  for (const [index, explanation] of result.blocks.filter(b => String(b.id).startsWith('section-')).entries()) {
    const source = result.blocks.find(b => b.id === explanation.id.replace('section-', 'source-')); if (!source) continue
    let sec = '<section class="reading-section" data-mode="' + esc(explanation.mode || '') + '" id="' + esc(explanation.id) + '"><div class="sec-head"><h2>' + esc(explanation.title || '这一段') + '</h2><span class="mode' + (deepReading || explanation.mode === 'read' ? ' read' : '') + '">' + (deepReading ? '深度带读' : explanation.mode === 'read' ? '建议亲读' : '概括带过') + '</span></div>'
    // 用渲染强调后的文字定位，避免旧导出数据中的正文与加粗版有差异时标到别句。
    const plain = typeof explanation.markdown === 'string' ? emphasisText(explanation.markdown) : explanation.text
    const highlights = source.highlights || []
    const refs = sentenceSourceAnchors(plain, highlights.length).flatMap((anchor, i) => {
      const quotes = anchor.hits.map(hit => highlights[hit])
        .filter(({ start, end }) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end <= source.text.length)
        .map(({ start, end }) => source.text.slice(start, end))
      return quotes.length ? [{ ...anchor, quotes, id: 'source-quote-' + index + '-' + i }] : []
    })
    if (String(explanation.text || '').trim()) sec += blockHtml(explanation, refs)
    for (const { id, quotes } of refs) {
      sec += '<aside class="snapshot-source-quote" id="' + id + '"><div>'
        + h('p', 'source-preview-title', '对应' + SRC)
        + quotes.map(quote => h('blockquote', 'source-preview-copy', quote)).join('')
        + '<a href="#' + id + '-link">回到讲解</a></div></aside>'
    }
    sec += '<details class="source-range" id="' + esc(source.id) + '"><summary>' + (deepReading ? '查看本段原文' : explanation.mode === 'read' ? '本处亲读' + SRC : '查看带过的' + SRC) + '</summary><div class="source-content">' + h('p', 'range-boundary', '指定' + SRC + '范围 · 开始') + blockHtml(source) + h('p', 'range-boundary end', '指定' + SRC + '范围 · 结束') + '</div></details></section>'
    out.push(sec)
  }
  if ((result.sources || []).length) { let s = '<details class="sources" id="sources"><summary>核查资料 · ' + result.sources.length + ' 条</summary><ol>'; for (const item of result.sources) s += '<li data-n="' + esc(item.n) + '">[' + esc(item.n) + '] ' + esc(item.title || item.url || '资料') + (item.shown || item.text ? '<p>' + esc(item.shown || item.text) + '</p>' : '') + '</li>'; out.push(s + '</ol></details>') }
  return out.join('')
}

/**
 * 把一份真实的代读记录做成离线的交互快照：直接复用 CoRead 代读结果页的样式与结构，
 * 保留“代读结果 / 原文”切换、目录、阅读外观、逐段原文展开、对应原文浮窗、核查资料跳转、
 * 点击引述等阅读交互。添加对话/语音/重新生成需要本机服务和扩展，离线文件不包含这些写入操作。
 * 所有数据都来自本机已保存的 document；用户文字先转义，脚本是文件自带的固定阅读器，不执行正文里的内容。
 */
export function buildReadingSnapshotHtml({ document: doc, title, content, scope = '', createdAt = 0, now = Date.now() }) {
  if (!doc || !Array.isArray(doc.blocks) || !doc.blocks.length) throw new Error('这份代读没有可导出的结构化内容。')
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const css = fs.readFileSync(path.join(PACKAGE_ROOT, 'extension', 'guided-reading.css'), 'utf8')
  const appearanceJs = fs.readFileSync(path.join(PACKAGE_ROOT, 'extension', 'reader-appearance.js'), 'utf8')
  const sourcePopoverJs = [sourcePopoverBox, placeSourcePopover, revealSourceHighlight].join('\n')
  const viewerJs = fs.readFileSync(path.join(dir, 'reading-snapshot-viewer.js'), 'utf8')
  const reading = doc.reading && typeof doc.reading === 'object' ? doc.reading : {}
  const blocks = doc.blocks.map((b) => ({
    id: String(b.id || ''), kind: String(b.kind || ''), title: String(b.title || ''), text: String(b.text || ''),
    ...(b.kind === 'explanation' && typeof b.markdown === 'string' ? { markdown: b.markdown, html: emphasisHtml(b.markdown) } : {}),
    ...(b.mode ? { mode: String(b.mode) } : {}), ...(b.reason ? { reason: String(b.reason) } : {}),
    ...(Number.isFinite(b.start) ? { start: b.start } : {}), ...(Number.isFinite(b.end) ? { end: b.end } : {}),
    ...(Array.isArray(b.highlights) && b.highlights.length ? { highlights: b.highlights.map(h => ({ start: Number(h.start), end: Number(h.end) })) } : {}),
    ...(Array.isArray(b.citations) && b.citations.length ? { citations: b.citations.map(c => ({ start: Number(c.start), end: Number(c.end), speaker: String(c.speaker || ''), stance: String(c.stance || ''), quote: String(c.quote || ''), ...(c.check ? { check: { status: String(c.check.status || ''), finding: String(c.check.finding || '') } } : {}) })) } : {}),
  }))
  const sources = (Array.isArray(doc.sources) ? doc.sources : []).map(s => ({ n: Number(s.n), title: String(s.title || ''), url: String(s.url || ''), ...(s.shown ? { shown: String(s.shown) } : {}), ...(s.text ? { text: String(s.text) } : {}) }))
  const result = {
    id: Number(doc.id) || 0, title: String(doc.title || title || '代读'), createdAt: Number(doc.createdAt || createdAt || 0),
    reading: {
      scope: String(reading.scope || scope || ''), chars: Number(reading.chars) || 0, sourceText: String(reading.sourceText || ''),
      intent: String(reading.intent || ''), coverage: String(reading.coverage || ''), notice: String(reading.notice || ''), url: String(reading.url || ''),
      ...(reading.burden && typeof reading.burden === 'object' ? { burden: { originalChars: Number(reading.burden.originalChars) || 0, readChars: Number(reading.burden.readChars) || 0, aiChars: Number(reading.burden.aiChars) || 0, readRatio: Number(reading.burden.readRatio) || 0, totalChars: Number(reading.burden.totalChars) || 0, totalRatio: Number(reading.burden.totalRatio) || 0 } } : {}),
    },
    blocks, sources,
  }
  const json = JSON.stringify({ result, toc: tocEntries(blocks, sources.length) })
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const titleText = escapeHtml(result.title)
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${titleText} · 代读 · CoRead</title>
<style>${css}</style>
<script>${appearanceJs}</script>
</head><body>
<header class="topbar">
  <span class="brand">CoRead</span>
  <div class="view-switch" role="tablist" aria-label="切换阅读视图">
    <button id="result-tab" role="tab" aria-controls="result-sheet" aria-selected="true" type="button">代读结果</button>
    <button id="reader-tab" role="tab" aria-controls="reader-sheet" aria-selected="false" tabindex="-1" type="button"><span id="reader-tab-label">原文</span></button>
  </div>
  <div class="topbar-actions">
    <button id="appearance-btn" class="icon-btn toc-btn" type="button" popovertarget="appearance-panel" aria-controls="appearance-panel">外观</button>
    <button id="toc-btn" class="icon-btn toc-btn" type="button" aria-expanded="false" aria-controls="toc-panel" hidden>目录</button>
  </div>
</header>
<div id="workspace" data-front="result">
  <div id="read-progress" aria-hidden="true"></div>
  <section id="reader-sheet" class="page-sheet back-sheet" role="tabpanel" aria-labelledby="reader-tab" inert>
    <main id="source-reader-scroll"><article id="source-reader-content"></article></main>
  </section>
  <section id="result-sheet" class="page-sheet front-sheet" role="tabpanel" aria-labelledby="result-tab">
    <nav id="toc-panel" class="toc-panel" aria-labelledby="toc-head" hidden><p id="toc-head" class="toc-head">目录</p><ol id="toc-list" class="toc-list"></ol></nav>
    <main id="reading-scroll" tabindex="-1"><article id="reading-document">${staticSnapshotHtml(result)}</article></main>
  </section>
</div>
<div id="appearance-panel" popover aria-label="阅读外观"><strong>阅读外观</strong><div id="appearance-options" class="appearance-options"></div><p class="appearance-note">只改变当前设备上这份网页的阅读颜色。</p></div>
<p id="page-notice" role="status" hidden></p>
<script id="coread-reading-data" type="application/json">${json}</script>
<script>${sourcePopoverJs}
${viewerJs}</script>
</body></html>`
}

/** 同样标题规则、扩展名为 .html；网页版直接作为一个文件发出，不依赖旁边的资源目录。 */
export function htmlFileName({ title = '代读', scope = '', now = Date.now() } = {}) {
  const prefix = scope === '整个视频' ? '视频代读' : '代读'
  const safe = String(title || '未命名').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 56) || '未命名'
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + String(d.getMilliseconds()).padStart(3, '0')
  return prefix + '-' + safe + '-' + stamp + '.html'
}

/** 导出单文件网页版：不启动浏览器、不写临时目录，正文与样式都在同一个 .html 里。 */
export function exportReadingHtml({ title, content, scope = '', createdAt = 0, exportsDir, now = Date.now(), document: doc = null }) {
  if (!String(content || '').trim()) throw new Error('这份代读没有可导出的正文。')
  if (!exportsDir) throw new Error('缺少导出目录。')
  fs.mkdirSync(exportsDir, { recursive: true })
  const fileName = htmlFileName({ title, scope, now })
  const outPath = path.join(exportsDir, fileName)
  const html = doc && Array.isArray(doc.blocks) && doc.blocks.length
    ? buildReadingSnapshotHtml({ document: doc, title, content, scope, createdAt, now })
    : buildReadingHtml({ title, content, scope, createdAt, format: 'html', now })
  fs.writeFileSync(outPath, html, 'utf8')
  return { fileName, filePath: outPath, bytes: fs.statSync(outPath).size, title: String(title || '代读') }
}
