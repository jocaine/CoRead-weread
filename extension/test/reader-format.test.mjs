import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { readerFormat } from '../shared/reader-format.js'
import { epubLoader } from '../reader-ebook.js'

// A standard ZIP fixture with a central directory, including compressed Unicode text.
function zip(files, compressed = false) {
  const locals = [], directory = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), data = Buffer.from(text)
    const packed = compressed ? deflateRawSync(data) : data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(compressed ? 8 : 0, 8)
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(filename.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(compressed ? 8 : 0, 10)
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, filename, packed); directory.push(central, filename)
    offset += local.length + filename.length + packed.length
  }
  const end = Buffer.alloc(22), dir = Buffer.concat(directory)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(directory.length / 2, 10)
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

test('recognizes contents independently of filename', () => {
  assert.equal(readerFormat(Buffer.from('%PDF-1.7')), 'pdf')
  const mobi = Buffer.alloc(80); mobi.write('BOOKMOBI', 60)
  assert.equal(readerFormat(mobi), 'mobi')
  assert.equal(readerFormat(zip({ 'META-INF/container.xml': '<container/>' })), 'epub')
  assert.throws(() => readerFormat(zip({ 'other.txt': 'not EPUB' })))
  assert.throws(() => readerFormat(Buffer.from('<script>not a book</script>')))
})

for (const compressed of [false, true]) test(`EPUB ZIP reads ${compressed ? 'deflated' : 'stored'} Unicode text and blobs`, async () => {
  const text = '<p>中文与 English text。</p>'
  const loader = epubLoader(zip({ 'META-INF/container.xml': '<container/>', 'chapter.xhtml': text }, compressed))
  assert.equal(await loader.loadText('chapter.xhtml'), text)
  assert.equal(loader.getSize('chapter.xhtml'), Buffer.byteLength(text))
  assert.equal(await (await loader.loadBlob('chapter.xhtml', 'application/xhtml+xml')).text(), text)
  assert.equal(await loader.loadText('missing.xhtml'), undefined)
})

test('rejects truncated, encrypted and oversized entries', () => {
  assert.throws(() => epubLoader(Buffer.alloc(10)))
  assert.throws(() => epubLoader(Buffer.alloc(40)))
  const encrypted = zip({ 'META-INF/container.xml': 'data' })
  const central = encrypted.indexOf(Buffer.from('PK\x01\x02', 'binary'))
  encrypted.writeUInt16LE(1, central + 8)
  assert.throws(() => epubLoader(encrypted), /加密/)
  const oversized = zip({ 'META-INF/container.xml': 'data' })
  oversized.writeUInt32LE(65 * 1024 * 1024, central + 24)
  assert.throws(() => epubLoader(oversized), /过大/)
})
