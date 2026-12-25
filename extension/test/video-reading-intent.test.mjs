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

test('停止转写只作用于目标视频，晚到的识别结果不提交，原问题可继续使用', async () => {
  const { env, field, sent, errors } = setup()
  env.AbortController = AbortController
  const requests = []
  env.localSpeech = { videoText: (tab, url, key, options) => new Promise(resolve => {
    requests.push({ key, options, resolve })
  }) }
  env._videoSource = { ...video, text: '', asrFallback: true }
  field.value = '原问题'
  const first = env.startVideoReading()
  const row = env._videoSending.get(requests[0].key)
  assert.equal(env.document.getElementById('nb-video-act').textContent, '停止转写')
  env.stopVideoTranscription(row)
  assert.equal(requests[0].options.signal.aborted, true)
  requests[0].options.progress(110, 3600)
  requests[0].resolve({ text: '过期结果' })
  await first
  assert.equal(sent.length, 0)
  assert.equal(env._videoSource.text, '')
  assert.equal(field.value, '原问题')
  assert.equal(env._videoSending.size, 0)
  assert.deepEqual(errors, ['已停止视频代读'])
  const next = env.startVideoReading()
  env.stopVideoTranscription(row)
  assert.equal(requests[1].options.signal.aborted, false)
  requests[1].resolve({ text: '重新发起' })
  await next
  assert.equal(sent.length, 1)
  assert.equal(sent[0].videoRecommendation.text, '重新发起')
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

function setupVideoList(items) {
  function element(tag) {
    return {
      tag, children: [], style: {}, dataset: {}, classList: { toggle() {}, add() {} },
      set innerHTML(value) { this.children = [] },
      setAttribute(name, value) { this[name] = value },
      scrollIntoView(options) { this.scrolled = options.block },
      append(...nodes) {
        for (const node of nodes) {
          this.children.push(node)
          node.parent = this
        }
      },
      appendChild(child) { this.append(child) },
      insertBefore(child) { this.children.unshift(child) },
      addEventListener(name, fn) { this[name] = fn },
      querySelector(selector) {
        if (selector === '.' + this.className) return this
        for (const child of this.children) {
          const match = child.querySelector(selector)
          if (match) return match
        }
      },
      // 每次都换一行，确保检查的是刷新后新建的控件。
      isEqualNode() { return false },
      replaceWith(node) {
        const { children } = this.parent
        children[children.indexOf(this)] = node
        node.parent = this.parent
      },
      get lastElementChild() { return this.children.at(-1) },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1) },
    }
  }
  const list = element('div'), search = { value: '' }, sent = [], opened = []
  const env = vm.createContext({
    document: {
      getElementById: id => ({ 'nb-video-list': list, 'nb-video-search': search })[id],
      createElement: element,
    },
    window: {}, _nbTab: 'video', _videoHistory: items, _videoSending: new Map(), _videoSource: null,
    _videoRecommendationExpanded: new Set(),
    videoKindWords: () => ({}), videoMetaKeyOfKey() {}, videoMetaKeyOfSource() {}, videoResultIsUnread() {},
    videoSiteOfKey() {}, fmtBookDate() {}, fmtChars() {}, videoPendingInfo: key => items.find(v => v.key === key), RECEIVER: '',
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
  const row = key => list.children.find(node => node.dataset.key === key)
  const panel = key => row(key)?.querySelector('.nv-recommendation')
  return { env, search, sent, opened, panel, row }
}

test('收藏转写的停止按钮发给对应平台和视频，排队项不显示停止', async () => {
  const { env, row } = setupVideoList([])
  const messages = []
  env.chrome = { runtime: { sendMessage: async msg => { messages.push(msg); return { ok: true } } } }
  env.showToast = () => {}
  const item = { key: 'video_BVtest', title: '正在准备', favoriteSite: 'bilibili', favoriteId: 'BVtest',
    favoritePhase: '正在读取内容…', fetching: true }
  env.window.coreadFavoriteQueue = () => [item]
  env.paintVideoHistory()
  const stop = row(item.key).querySelector('.nv-retry')
  assert.equal(stop.textContent, '停止')
  await stop.click({ stopPropagation() {} })
  assert.deepEqual({ ...messages[0] }, { action: 'coreadFavoriteBinding', operation: 'stop', site: 'bilibili', id: 'BVtest' })
  item.fetching = false
  env.paintVideoHistory()
  assert.equal(row(item.key).querySelector('.nv-retry'), undefined)
})

test('视频项默认只显示分数和判断，低分仍可手动深读，读完只打开结果', async () => {
  const item = { key: 'video_BVtest', title: '测试', recommendationId: 7,
    recommendation: { score: 12, recommended: false, comment: '你想知道的反例，这段口播没有谈到。' } }
  const { env, sent, opened, panel } = setupVideoList([item])
  const rec = panel(item.key)
  assert.equal(rec.className, 'nv-recommendation')
  const [summary, comment, button] = rec.children
  assert.equal(summary.children[0].textContent, '12')
  assert.equal(summary.children[1].children[0].style.width, '12%')
  assert.equal(summary.children[1]['aria-hidden'], 'true')
  assert.equal(summary.children[2].textContent, '不推荐')
  assert.equal(summary['aria-controls'], comment.id)
  assert.equal(summary['aria-expanded'], 'false')
  assert.equal(comment.hidden, true)
  assert.equal(comment.textContent, item.recommendation.comment)
  assert.equal(button.textContent, '深度代读')
  assert.equal(sent.length, 0)
  button.click()
  button.click()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [{ url: '/video-conversations', key: item.key, recommendationId: 7, action: 'deep-read' }])
  env._videoSending.clear()
  item.latestId = 9
  env.paintVideoHistory()
  const view = panel(item.key).children.at(-1)
  assert.equal(view.textContent, '查看代读')
  view.click()
  assert.deepEqual(opened, [9])
  assert.equal(sent.length, 1)
})

test('双评语分别显示标题和正文，刷新后不重复显示旧版合并文本', () => {
  const recommendation = { score: 54, recommended: false, qualityComment: '论证清晰。', personalComment: '你要找的反例没有出现。', comment: '旧版合并文本' }
  const item = { key: 'video_example', title: '测试', recommendationId: 7, recommendation }
  const { panel, env } = setupVideoList([item])
  panel(item.key).children[0].click()
  delete recommendation.comment
  env.paintVideoHistory()
  const details = panel(item.key).children[1]
  assert.equal(details.hidden, false)
  assert.deepEqual(details.children.map(n => [n.tag, n.textContent]), [
    ['dt', '视频质量'], ['dd', recommendation.qualityComment],
    ['dt', '对你而言'], ['dd', recommendation.personalComment],
  ])
})

test('评语按视频分别开合，进度刷新、重排和清空搜索都不会重置', () => {
  const [a, b] = ['甲', '乙'].map((title, i) => ({
    key: 'video_BVtest_p' + (i + 1), title, latestId: 10 + i, recommendationId: 7 + i,
    recommendation: { score: 85, recommended: true, comment: '评语' + title },
  }))
  const { env, panel, search, sent, opened } = setupVideoList([a, b])
  const check = (v, expanded) => {
    const [summary, comment] = panel(v.key).children
    assert.equal(summary['aria-expanded'], String(expanded))
    assert.equal(comment.hidden, !expanded)
    assert.equal(comment.textContent, v.recommendation.comment)
  }
  const first = panel(a.key)
  first.children[0].click()
  assert.equal(first.scrolled, 'nearest')
  check(a, true)
  env._videoHistory = [{ ...b, pending: true }, { ...a }]
  env.paintVideoHistory()
  assert.notEqual(panel(a.key), first)
  assert.equal(panel(a.key).scrolled, undefined)
  check(a, true)
  check(b, false)
  assert.equal(panel(b.key).children.at(-1).disabled, true)
  panel(b.key).children[0].click()
  search.value = '查不到'
  env.paintVideoHistory()
  assert.equal(panel(a.key), undefined)
  search.value = ''
  env._videoHistory = [a, b]
  env.paintVideoHistory()
  check(a, true)
  check(b, true)
  panel(a.key).children[0].click()
  env.paintVideoHistory()
  check(a, false)
  check(b, true)
  let stopped = false
  panel(b.key).click({ stopPropagation() { stopped = true } })
  assert.ok(stopped, '点击评分区或选择文字不应触发整行的打开操作')
  assert.deepEqual([sent, opened], [[], []])
})

test('只有代读进度变化时原地更新秒数，键盘选中的评语按钮留在原处', () => {
  const item = { key: 'video_BVtimer', pending: true, pendingSince: Date.now() - 15000,
    recommendationId: 7, recommendation: { score: 90, recommended: true, comment: '值得看。' } }
  const { row, panel, env } = setupVideoList([item])
  const original = row(item.key)
  const summary = panel(item.key).children[0]
  assert.equal(summary.children[1].children[0].style.width, '90%')
  assert.equal(summary.children[1].children[0].className, 'is-recommended')
  summary.click()
  const progress = original.querySelector('.nv-meta-text')
  progress.textContent = '旧进度'
  original.isEqualNode = next => progress.textContent === next.querySelector('.nv-meta-text').textContent
  env.paintVideoHistory()
  assert.match(progress.textContent, /已 \d+ 秒/)
  assert.equal(panel(item.key).children[0], summary)
  assert.equal(summary['aria-expanded'], 'true')
})

test('旧记录缺评语时保留分数，不提供空的展开按钮', () => {
  const item = { key: 'video_BVold', recommendationId: 1, recommendation: { score: 0, comment: '  ' } }
  const { panel } = setupVideoList([item])
  const [score, deep] = panel(item.key).children
  assert.equal(score.tag, 'span')
  assert.equal(score.children[0].textContent, '0')
  assert.equal(score.children[1].children[0].style.width, '0%')
  assert.equal(score['aria-expanded'], undefined)
  assert.equal(deep.textContent, '深度代读')
})
