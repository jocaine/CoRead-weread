// 图文笔记图片文字识别（note-ocr.js）：提示词口径、串联拼接、失败隔离。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NOTE_OCR_PROMPT, MAX_NOTE_IMAGES, noteImageUrls, joinOcrTexts, ocrNoteImages,
} from '../note-ocr.js'

test('图片地址清洗：只收 http(s)、去重、保序、最多 50 张', () => {
  assert.deepEqual(noteImageUrls([
    'https://a.test/1.webp',
    'https://a.test/1.webp',
    'ftp://a.test/2.webp',
    '',
    null,
    'http://a.test/3.jpg',
  ]), ['https://a.test/1.webp', 'http://a.test/3.jpg'])
  const many = Array.from({ length: 60 }, (_, i) => 'https://a.test/' + i + '.webp')
  assert.equal(noteImageUrls(many).length, MAX_NOTE_IMAGES)
  assert.deepEqual(noteImageUrls([]), [])
  assert.deepEqual(noteImageUrls(null), [])
})

test('拼接：空结果跳过，图之间空一行，不留下多余空行', () => {
  assert.equal(joinOcrTexts(['第一段', '  ', '第二段']), '第一段\n\n第二段')
  assert.equal(joinOcrTexts([]), '')
  assert.equal(joinOcrTexts(null), '')
})

test('提示词要求：逐字转写所有可辨认文字、纯图片返回空、不要前言', () => {
  assert.match(NOTE_OCR_PROMPT, /逐字/)
  assert.match(NOTE_OCR_PROMPT, /就跳过其中可辨认的文字/)
  assert.match(NOTE_OCR_PROMPT, /确实没有可辨认正文文字时/)
  assert.match(NOTE_OCR_PROMPT, /不要输出任何前言/)
  assert.doesNotMatch(NOTE_OCR_PROMPT, /总结成/)
})

test('识别成功：按图片顺序拼正文，空图不算失败', async () => {
  const urls = ['https://a.test/1.webp', 'https://a.test/2.webp', 'https://a.test/3.webp']
  const texts = ['图一里的字', '', '图三里的字']
  const result = await ocrNoteImages(urls, {
    fetchImage: async url => 'data:image/webp;base64,' + url,
    chat: async ({ dataUrl }) => {
      const url = dataUrl.slice('data:image/webp;base64,'.length)
      return { ok: true, text: texts[urls.indexOf(url)] }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, '图一里的字\n\n图三里的字')
  assert.equal(result.total, 3)
  assert.equal(result.found, 3)
  assert.equal(result.failed, 0)
  assert.equal(result.recognized, 2)
  assert.equal(result.images[1].ok, true)
  assert.equal(result.images[1].chars, 0)
})

test('单张图失败不影响其他图，失败数如实报告', async () => {
  const result = await ocrNoteImages(['https://a.test/1.webp', 'https://a.test/2.webp'], {
    fetchImage: async url => {
      if (url.includes('2')) throw Error('下载图片失败（HTTP 403）')
      return 'data:image/webp;base64,AAA'
    },
    chat: async () => ({ ok: true, text: '第一张的字' }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, '第一张的字')
  assert.equal(result.failed, 1)
  assert.equal(result.images[1].ok, false)
  assert.match(result.images[1].error, /403/)
})

test('模型不支持图片输入：直接返回原因，不继续烧后面的图', async () => {
  let calls = 0
  const result = await ocrNoteImages(
    ['https://a.test/1.webp', 'https://a.test/2.webp', 'https://a.test/3.webp'],
    {
      fetchImage: async () => 'data:image/webp;base64,AAA',
      chat: async () => {
        calls++
        return { ok: false, error: { code: 'MODEL_NO_VISION', message: '当前模型不支持图片输入。请在「模型 API 配置 → 翻译与识图」中换一个支持图片输入的模型' } }
      },
    },
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /不支持图片输入/)
})

test('每张图都失败（下载/模型错误）：报第一张的具体原因，不说成"图里没有文字"', async () => {
  const result = await ocrNoteImages(['https://a.test/1.webp', 'https://a.test/2.webp'], {
    fetchImage: async () => { throw Error('下载图片失败（HTTP 403）') },
    chat: async () => ({ ok: true, text: '不该走到这里' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /403/)
  assert.doesNotMatch(result.error, /没有文字/)
})

test('所有图都没有字：返回空正文（让调用方如实说"图片里没有正文"）', async () => {
  const result = await ocrNoteImages(['https://a.test/1.webp'], {
    fetchImage: async () => 'data:image/webp;base64,AAA',
    chat: async () => ({ ok: true, text: '' }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, '')
  assert.equal(result.failed, 0)
})
