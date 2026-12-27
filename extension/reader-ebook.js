import { readerFormat } from './shared/reader-format.js'

const WIDTH = 720
const MAX_ENTRY = 64 * 1024 * 1024
const MAX_EXPANDED = 256 * 1024 * 1024

/** EPUB 只需 ZIP 的存储/压缩两种方式；使用浏览器自带解压，不加载远程代码。 */
export function epubLoader(bytes) {
  if (bytes.length < 22) throw new Error('EPUB 文件不完整')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  const minimum = Math.max(0, bytes.length - 65557)
  while (end >= minimum && view.getUint32(end, true) !== 0x06054b50) end--
  if (end < minimum) throw new Error('EPUB 压缩目录损坏')
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true)) throw new Error('不支持分卷 EPUB')
  let pos = view.getUint32(end + 16, true), expanded = 0
  const entries = new Map(), decoder = new TextDecoder()
  for (let i = 0; i < view.getUint16(end + 10, true); i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) throw new Error('EPUB 压缩目录损坏')
    const flags = view.getUint16(pos + 8, true), method = view.getUint16(pos + 10, true)
    const packed = view.getUint32(pos + 20, true), size = view.getUint32(pos + 24, true)
    const length = view.getUint16(pos + 28, true), offset = view.getUint32(pos + 42, true)
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + length))
    expanded += size
    if (flags & 1) throw new Error('该 EPUB 已加密，暂不支持')
    if (size > MAX_ENTRY || expanded > MAX_EXPANDED || offset === 0xffffffff) throw new Error('EPUB 解压后的内容过大')
    entries.set(name, { method, packed, size, offset })
    pos += 46 + length + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true)
  }
  const loadBlob = async (name, type) => {
    const e = entries.get(name)
    if (!e) return null
    if (view.getUint32(e.offset, true) !== 0x04034b50) throw new Error('EPUB 内容损坏')
    const start = e.offset + 30 + view.getUint16(e.offset + 26, true) + view.getUint16(e.offset + 28, true)
    if (start + e.packed > bytes.length) throw new Error('EPUB 内容不完整')
    let blob = new Blob([bytes.subarray(start, start + e.packed)], { type })
    if (e.method === 8) {
      const reader = blob.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader()
      const chunks = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.length
          if (total > e.size) { await reader.cancel(); throw new Error('EPUB 内容长度不符') }
          chunks.push(value)
        }
        blob = new Blob(chunks)
      } finally { reader.releaseLock() }
    }
    else if (e.method !== 0) throw new Error('EPUB 使用了不支持的压缩方式')
    if (blob.size !== e.size) throw new Error('EPUB 内容长度不符')
    return new Blob([blob], { type })
  }
  return { loadBlob, loadText: async name => (await loadBlob(name))?.text(), getSize: name => entries.get(name)?.size || 0 }
}

// 只重建阅读需要的内容，不把书内脚本、表单、外部资源和样式放进扩展页面。
const TAGS = new Set('p div section article h1 h2 h3 h4 h5 h6 blockquote pre code strong b em i u s sub sup ul ol li dl dt dd table thead tbody tfoot tr td th caption hr br a img figure figcaption'.split(' '))
export function cleanEbookDocument(source) {
  const out = document.createElement('div')
  out.className = 'rd-ebook-content'
  function append(node, parent) {
    if (node.nodeType === 3) {
      if (!node.textContent) return
      const span = document.createElement('span')
      span.textContent = node.textContent
      parent.append(span)
      return
    }
    if (node.nodeType !== 1) return
    const tag = node.localName.toLowerCase()
    if (['script', 'style', 'link', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'video', 'audio'].includes(tag)) return
    // 原书的 span 只作行内包裹；拆掉外壳，避免嵌套 span 让字符偏移重复计数。
    if (tag === 'span') { for (const child of node.childNodes) append(child, parent); return }
    const el = document.createElement(TAGS.has(tag) ? tag : 'div')
    if (node.id) el.dataset.ebookId = node.id
    if (tag === 'a' && node.hasAttribute('href')) {
      el.dataset.ebookHref = node.getAttribute('href')
      el.setAttribute('role', 'link')
      el.tabIndex = 0
    }
    if (tag === 'img') {
      // 浏览器会把拖动的插图当作文件交给阅读器，误触发换书。
      el.draggable = false
      const src = node.getAttribute('src') || ''
      if (!src.startsWith('blob:')) { el.alt = node.getAttribute('alt') || ''; parent.append(el); return }
      el.src = src
      el.alt = node.getAttribute('alt') || ''
    }
    if (['td', 'th'].includes(tag)) for (const attr of ['colspan', 'rowspan']) {
      const n = Number(node.getAttribute(attr)); if (n > 0 && n <= 100) el.setAttribute(attr, n)
    }
    for (const child of node.childNodes) append(child, el)
    parent.append(el)
  }
  for (const child of (source.body || source.documentElement).childNodes) append(child, out)
  return out
}

export async function openEbook(bytes, name) {
  const format = readerFormat(bytes)
  let book
  if (format === 'epub') {
    const { EPUB } = await import('./vendor/foliate/epub.js')
    const loader = epubLoader(bytes)
    const encryption = await loader.loadText('META-INF/encryption.xml')
    if (encryption) {
      const xml = new DOMParser().parseFromString(encryption, 'application/xml')
      const allowed = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'])
      for (const method of xml.getElementsByTagNameNS('*', 'EncryptionMethod')) {
        if (!allowed.has(method.getAttribute('Algorithm'))) throw new Error('该 EPUB 已加密，暂不支持')
      }
    }
    book = await new EPUB(loader).init()
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const firstRecord = view.getUint32(78)
    if (view.getUint16(firstRecord + 12)) throw new Error('该 MOBI 已加密，暂不支持')
    const { MOBI } = await import('./vendor/foliate/mobi.js')
    book = await new MOBI({ unzlib: async data => new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer()) }).open(new File([bytes], name))
  }
  if (!book.sections?.length) { book.destroy?.(); throw new Error('电子书没有可读章节') }
  const pages = new Map()
  let destroyed = false
  async function getPage(number) {
    if (destroyed) throw new Error('电子书已关闭')
    if (pages.has(number)) return pages.get(number)
    const pending = (async () => {
      const section = book.sections[number - 1]
      if (!section) throw new Error('章节不存在')
      const url = await section.load()
      const response = await fetch(url)
      if (!response.ok) throw new Error('无法读取电子书章节')
      const raw = new DOMParser().parseFromString(await response.text(), 'text/html')
      const content = cleanEbookDocument(raw)
      const measure = document.createElement('div')
      measure.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;width:720px;pointer-events:none;'
      measure.append(content)
      document.body.append(measure)
      let height
      try {
        await Promise.all([...content.querySelectorAll('img[src]')].map(img => img.decode().catch(() => {})))
        height = Math.max(300, Math.ceil(content.getBoundingClientRect().height))
      } finally { measure.remove() }
      if (destroyed) throw new Error('电子书已关闭')
      const viewport = scale => ({
        width: WIDTH * scale, height: height * scale, scale, rotation: 0,
        transform: [scale, 0, 0, -scale, 0, height * scale],
        rawDims: { pageWidth: WIDTH, pageHeight: height, pageX: 0, pageY: 0 },
        convertToViewportPoint: (x, y) => [x * scale, (height - y) * scale],
      })
      return {
        getViewport: ({ scale }) => viewport(scale),
        getTextContent: async () => ({ items: [...content.querySelectorAll('span')].map(span => ({ str: span.textContent, hasEOL: false })) }),
        getOperatorList: async () => ({ fnArray: [], argsArray: [] }),
        mount(layer, vp, navigate) {
          layer.replaceChildren(...[...content.childNodes].map(node => node.cloneNode(true)))
          layer.className = 'rd-ebook-content'
          layer.style.cssText = `position:absolute;left:0;top:0;width:${WIDTH}px;transform-origin:0 0;`
          layer.addEventListener('keydown', event => {
            if (event.key === 'Enter' && event.target.matches('[data-ebook-href]')) { event.preventDefault(); event.target.click() }
          })
          layer.addEventListener('click', async event => {
            const a = event.target.closest('[data-ebook-href]')
            if (!a) return
            event.preventDefault()
            const href = section.resolveHref?.(a.dataset.ebookHref) ?? a.dataset.ebookHref
            if (/^https?:/i.test(href)) { window.open(href, '_blank', 'noopener,noreferrer'); return }
            if (book.isExternal?.(href)) return
            const target = await book.resolveHref(href)
            if (target?.index >= 0) navigate(target.index + 1)
          })
          const update = ({ viewport }) => { layer.style.transform = `scale(${viewport.scale})` }
          update({ viewport: vp })
          return { update }
        },
      }
    })()
    pages.set(number, pending)
    try { return await pending } catch (error) { pages.delete(number); throw error }
  }
  return {
    format, numPages: book.sections.length, getPage,
    async getOutline() {
      // 没有目录就返回空：以前这里会按分段编号造一串「第 N 章」，但 EPUB 的每个分段
      // 可能是封面、前言、后记——替书编号就是在猜章节（和 PDF 那条路「不去猜章节」同一条规矩，
      // 2026-12 用户报「前言/后记被算成章」）。空目录由阅读器退化成"滑杆跳转"。
      if (!book.toc?.length) return []
      const walk = async nodes => Promise.all(nodes.map(async item => {
        let target
        try { target = await book.resolveHref(item.href) } catch {}
        return { title: item.label || '', dest: target?.index >= 0 ? [target.index] : null, items: await walk(item.subitems || []) }
      }))
      return walk(book.toc || [])
    },
    getPageIndex: async index => index,
    destroy() { destroyed = true; pages.clear(); book.destroy?.() },
  }
}
