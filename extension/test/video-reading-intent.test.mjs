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
    _guidedReadingSupported: true, _videoRecommendationSupported: true, _noteReadingSupported: true, _backendAlive: true, RECEIVER: '',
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
  assert.equal(sent[1].videoRecommendation.intent, '哪句话支持结论？')
  assert.equal(field.value, '')
  assert.equal(field.hidden, true)
  await env.startVideoReading()
  assert.equal(sent.length, 2)
  env._videoSending.clear()
  env.paintVideoCard()
  field.value = '    '
  await env.startVideoReading()
  assert.ok(!('intent' in sent[2].videoRecommendation))
})

test('视频入口第一步可以复用字幕提交推荐度请求', async () => {
  const { env, sent } = setup()
  await env.startVideoReading()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].guidedReading, undefined)
  assert.equal(sent[0].videoRecommendation.scope, 'video')
  assert.equal(sent[0].videoRecommendation.text, '口播稿')
  assert.equal(sent[0].content.split('\n')[0], '视频推荐')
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
  assert.deepEqual(sent.map(({ bookId, videoRecommendation: r }) => [bookId, r.intent, r.text]), [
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

test('主程序不支持推荐时不会悄悄开始深度代读', async () => {
  const { env, sent, errors } = setup()
  env._videoRecommendationSupported = false
  await env.startVideoReading()
  assert.equal(sent.length, 0)
  assert.match(errors[0], /视频推荐/)
})

test('视频项下方显示完整推荐，低分仍可手动深读，读完只打开结果', async () => {
  function element() {
    return {
      children: [], dataset: {}, classList: { toggle() {}, add() {} },
      append(...items) { this.children.push(...items) },
      appendChild(child) { this.append(child) },
      insertBefore(child) { this.children.unshift(child) },
      addEventListener(name, fn) { this[name] = fn },
    }
  }
  const item = { key: 'video_BVtest', title: '测试', recommendationId: 7,
    recommendation: { score: 12, recommended: false, comment: '你想知道的反例，这段口播没有谈到。' } }
  const list = element(), sent = [], opened = []
  const env = vm.createContext({
    document: { getElementById: id => id === 'nb-video-list' ? list : null, createElement: element },
    window: {}, _nbTab: 'video', _videoHistory: [item], _videoSending: new Map(), _videoSource: null,
    videoKindWords: () => ({}), videoMetaKeyOfKey() {}, videoMetaKeyOfSource() {}, videoResultIsUnread() {},
    videoSiteOfKey() {}, fmtBookDate() {}, fmtChars() {}, videoPendingInfo: () => item, RECEIVER: '',
    paintVideoCard() {}, refreshVideoHistory() {}, showToast: assert.fail,
    openVideoReadingResult: id => opened.push(id),
    fetch: async (url, opts) => {
      sent.push({ url, ...JSON.parse(opts.body) })
      return { ok: true, json: async () => ({ ok: true, timestamp: 5 }) }
    },
  })
  const paint = sidebar.slice(sidebar.indexOf('function videoListRows('), sidebar.indexOf('async function deleteVideoConversation('))
  const deep = sidebar.slice(sidebar.indexOf('async function startDeepVideoReading('), sidebar.indexOf("document.getElementById('nb-video-act')?.addEventListener"))
  vm.runInContext(paint + deep + '\npaintVideoHistory()', env)
  const panel = list.children[0].children[2]
  assert.equal(panel.className, 'nv-recommendation')
  const [details, button] = panel.children
  const [summary, comment] = details.children
  assert.equal(details.className, 'nv-recommendation-details')
  assert.match(summary.children[0].textContent, /12\/100 · 不推荐/)
  assert.equal(comment.textContent, item.recommendation.comment)
  assert.equal(button.textContent, '深度代读')
  assert.equal(sent.length, 0)
  button.click({ stopPropagation() {} })
  button.click({ stopPropagation() {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [{ url: '/video-conversations', key: item.key, recommendationId: 7, action: 'deep-read' }])
  env._videoSending.clear()
  item.latestId = 9
  env.paintVideoHistory()
  const view = list.children.at(-1).children[2].children[1]
  assert.equal(view.textContent, '查看代读')
  view.click({ stopPropagation() {} })
  assert.deepEqual(opened, [9])
  assert.equal(sent.length, 1)
})
