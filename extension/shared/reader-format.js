/** 浏览器与接收端共用的文件识别；原件按真实格式保存，旧 PDF 路径不变。 */
export const READER_MIME = Object.freeze({ pdf: 'application/pdf', epub: 'application/epub+zip', mobi: 'application/x-mobipocket-ebook' })
export function readerFormat(bytes) {
  const text = (start, end) => String.fromCharCode(...bytes.subarray(start, end))
  if (text(0, 5) === '%PDF-') return 'pdf'
  if (text(60, 68) === 'BOOKMOBI') return 'mobi'
  if (text(0, 4) === 'PK\x03\x04') {
    // EPUB 的 ZIP 目录必须包含容器描述，普通 ZIP 不冒充电子书。
    const marker = new TextEncoder().encode('META-INF/container.xml')
    outer: for (let i = Math.max(0, bytes.length - 65557 - 4_000_000); i <= bytes.length - marker.length; i++) {
      if (bytes[i] !== marker[0]) continue
      for (let j = 1; j < marker.length; j++) if (bytes[i + j] !== marker[j]) continue outer
      return 'epub'
    }
  }
  throw new Error('暂不支持该文件，请选择 PDF、EPUB 或 MOBI')
}
