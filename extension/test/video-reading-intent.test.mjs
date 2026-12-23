import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const sidebar = readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const card = sidebar.slice(sidebar.indexOf('function videoNeedsAsr('), sidebar.indexOf('function syncVideoEmptyCopy('))
  + sidebar.slice(sidebar.indexOf('function videoConversationKey('), sidebar.indexOf('async function retryVideoReading('))
const video = { site: 'bilibili', bvid: 'BVtest', title: '分集视频', url: 'https://www.bilibili.com/video/BVtest', text: '口播稿' }

function setup() {
  const elements = Object.fromEntries(['card', 'meta', 'title', 'hint', 'act', 'purpose'].map(id =>
    ['nb-video-' + id, { hidden: true, value: '', dataset: {}, querySelector: () => null }]))
  const sent = [], errors = []
  const env = vm.createContext({
    document: { getElementById: id => elements[id] }, _videoPageUrl: video.url, _nbTab: 'video', _freeMode: false,
    _videoLoading: false, _videoSource: { ...video }, _videoSending: new Map(), _videoTabId: 10,
    _guidedReadingSupported: true, _noteReadingSupported: true, _backendAlive: true, RECEIVER: '',
    effectiveBookBase() {}, syncVideoEmptyCopy() {}, biliArticle() {}, isDouyinNoteUrl() {}, xhsNoteId() {},
    videoLabel: src => src.title, videoPendingInfo: key => env._videoSending.get(key),
    paintVideoHistory() {}, refreshVideoHistory() {}, rememberVideoSourceMeta() {},
    showToast(msg) { errors.push(msg) },
    async fetch(url, options) {
      sent.push(JSON.parse(options.body))
      return { ok: !env.fail, json: async () => env.fail ? { error: '接收失败' } : { timestamp: 5 } }
    },
  })
  vm.runInContext(card + '\npaintVideoCard()', env)
  return { env, field: elements['nb-video-purpose'], sent, errors }
}

test('视频目的可以留空，填入时随字幕一起提交，失败后保留，成功才清掉', async () => {
  const html = readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
  assert.match(html, /<input id="nb-video-purpose"[^>]*maxlength="500"[^>]*可选[^>]*hidden>/)
  const { env, field, sent, errors } = setup()
  assert.equal(field.hidden, false)
  field.value = '  哪句话支持结论？  '
  env.fail = true
  await env.startVideoReading()
  assert.deepEqual(errors, ['接收失败'])
  assert.equal(field.value.trim(), '哪句话支持结论？')
  assert.equal(field.hidden, false)
  env.fail = false
  await env.startVideoReading()
  assert.equal(sent[1].guidedReading.intent, '哪句话支持结论？')
  assert.equal(field.value, '')
  assert.equal(field.hidden, true)
  await env.startVideoReading()
  assert.equal(sent.length, 2)
  env._videoSending.clear()
  env.paintVideoCard()
  field.value = '    '
  await env.startVideoReading()
  assert.ok(!('intent' in sent[2].guidedReading))
})

test('换分集时不带走问题，后台转写完成也不覆盖新问题', async () => {
  const { env, field, sent, errors } = setup()
  let deliver
  env.localSpeech = { videoText: () => new Promise(resolve => { deliver = resolve }) }
  env._videoSource = { ...video, text: '', asrFallback: true }
  field.value = '第一集的依据？'
  env.paintVideoCard()
  assert.equal(field.value, '第一集的依据？')
  const sending = env.startVideoReading()
  assert.equal(field.hidden, true)
  env._videoSource = { ...video, p: 2 }
  env.paintVideoCard()
  assert.equal(field.hidden, false)
  assert.equal(field.value, '')
  field.value = '第二集的转折？'
  deliver({ text: '第一集的文字。' })
  await sending
  assert.deepEqual(errors, [])
  assert.equal(field.value, '第二集的转折？')
  await env.startVideoReading()
  assert.deepEqual(sent.map(({ bookId, guidedReading: r }) => [bookId, r.intent, r.text]), [
    ['video_BVtest', '第一集的依据？', '第一集的文字。'],
    ['video_BVtest_p2', '第二集的转折？', '口播稿'],
  ])
})

test('字幕尚未就绪、失败、图文、笔记都不显示视频问题，也不串到其他内容', async () => {
  const { env, field, sent, errors } = setup()
  field.value = '刚才视频的疑问'
  for (const src of [null, { error: '没有字幕' }, { ...video, kind: 'article', articleId: 'cv_123' },
    { ...video, site: 'douyin', kind: 'note', douyinId: '1234567890123456789' }]) {
    env._videoSource = src
    env.paintVideoCard()
    assert.equal(field.hidden, true)
    if (src?.kind) await env.startVideoReading()
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(sent.map(s => s.guidedReading.scope), ['article', 'note'])
  assert.ok(sent.every(s => !('intent' in s.guidedReading)))
})
