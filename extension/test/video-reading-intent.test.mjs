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

test('字幕尚未就绪或失败不提交；图文仍整篇代读，小红书与抖音的笔记和视频统一先求推荐度', async () => {
  const { env, field, sent, errors } = setup()
  field.value = '刚才视频的疑问'
  env.chrome = { tabs: { get: async () => ({}), sendMessage: async () => ({}) } }
  const noteId = 'a'.repeat(24)
  for (const src of [null, { error: '没有字幕' }, { ...video, kind: 'article', articleId: 'cv_123' }]) {
    env._videoSource = src
    env.paintVideoCard()
    assert.equal(field.hidden, true)
    if (src?.kind) await env.startVideoReading()
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(sent.map(s => s.guidedReading.scope), ['article'])
  assert.ok(sent.every(s => !('intent' in s.guidedReading)))
  assert.equal(sent[0].videoRecommendation, undefined)

  const cases = [
    { ...video, bvid: '', site: 'douyin', kind: 'note', douyinId: '1234567890123456789', text: '抖音图文正文',
      title: '抖音图文', url: 'https://www.douyin.com/note/1234567890123456789' },
    { ...video, bvid: '', site: 'xiaohongshu', kind: 'note', noteId, text: '小红书图文正文',
      title: '小红书图文', url: 'https://www.xiaohongshu.com/explore/' + noteId },
    { ...video, bvid: '', site: 'xiaohongshu', kind: 'video', noteId: 'b'.repeat(24), text: '小红书字幕',
      title: '小红书视频', url: 'https://www.xiaohongshu.com/explore/' + 'b'.repeat(24) },
    { ...video, bvid: '', site: 'douyin', kind: 'video', douyinId: '2234567890123456789', text: '抖音字幕',
      title: '抖音视频', url: 'https://www.douyin.com/video/2234567890123456789' },
  ]
  for (const src of cases) {
    env._videoSource = src
    env.paintVideoCard()
    await env.startVideoReading()
  }
  assert.deepEqual(errors, [])
  const recs = sent.slice(1)
  assert.equal(recs.length, 4)
  assert.ok(recs.every(s => s.guidedReading === undefined && s.videoRecommendation.version === 1))
  assert.deepEqual(recs.map(s => [s.videoRecommendation.scope, s.videoRecommendation.text, s.videoRecommendation.title]), [
    ['note', '抖音图文正文', '抖音图文'],
    ['note', '小红书图文正文', '小红书图文'],
    ['video', '小红书字幕', '小红书视频'],
    ['video', '抖音字幕', '抖音视频'],
  ])
  assert.ok(recs.filter(s => s.videoRecommendation.scope === 'note').every(s => !('intent' in s.videoRecommendation)))
  assert.deepEqual(recs.map(s => s.bookId), [
    'video_dy_1234567890123456789',
    'video_xhs_' + noteId,
    'video_xhs_' + 'b'.repeat(24),
    'video_dy_2234567890123456789',
  ])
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
        if (selector.startsWith('.') && String(this.className || '').split(/\s+/).includes(selector.slice(1))) return this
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
      return { ok: true, json: async () => ({ ok: true, timestamp: 5, ...(env.existingId ? { existingId: env.existingId } : {}) }) }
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

test('推荐失败分清余额不足与其它错误：行上直接写余额不足，并说明充值后重试', () => {
  const balance = { key: 'video_BVbalance', title: '余额不足的视频', failed: true, failedAt: 1, failedReplyId: 42,
    recommendationFailed: true, recommendationErrorKind: 'balance',
    lastError: '视频推荐未能完成：模型 API 余额不足（402 Insufficient Balance），充值后可点「重试」' }
  const other = { key: 'video_BVerror', title: '出错的视频', failed: true, failedAt: 1, failedReplyId: 43,
    recommendationFailed: true, recommendationErrorKind: 'error',
    lastError: '视频推荐未能完成：模型输出被截断，未采用不完整结果' }
  const { row } = setupVideoList([balance, other])
  const b = row(balance.key), o = row(other.key)
  assert.equal(b.dataset.failedKind, 'balance')
  assert.match(b.querySelector('.nv-meta-text').textContent, /余额不足/)
  assert.doesNotMatch(b.querySelector('.nv-meta-text').textContent, /推荐失败/, '余额不足不能和普通推荐失败共用一个标签')
  assert.match(b.querySelector('.nv-meta-text').title, /充值后点「重试」/)
  assert.match(b.querySelector('.nv-retry').title, /余额不足/)
  assert.match(b.title, /余额不足/)
  assert.equal(o.dataset.failedKind, 'recommendation')
  assert.match(o.querySelector('.nv-meta-text').textContent, /推荐失败/)
  assert.doesNotMatch(o.querySelector('.nv-meta-text').textContent, /余额不足/)
  assert.match(o.title, /模型输出被截断/)
})

test('视频项默认只显示结论，分数和评语留到展开里；低分仍可手动深读，读完只打开结果', async () => {
  const item = { key: 'video_BVtest', title: '测试', recommendationId: 7,
    recommendation: { score: 12, recommended: false, comment: '你想知道的反例，这段口播没有谈到。' } }
  const { env, sent, opened, panel } = setupVideoList([item])
  const rec = panel(item.key)
  assert.equal(rec.className, 'nv-recommendation')
  // 结论和代读仍留在标题列原来的位置；只有展开的内容在样式里向左铺满。
  assert.equal(rec.parent.className, 'nv-main')
  assert.equal(rec.parent.children[2], rec)
  const [summary, body, button] = rec.children
  const advice = summary.children[0]
  assert.equal(advice.className, 'nv-recommendation-advice')
  const verdict = advice.children[0]
  assert.equal(verdict.className, 'nv-recommendation-verdict')
  assert.equal(verdict.children[0].className, 'nv-recommendation-mark')
  assert.equal(verdict.children[1].textContent, '不推荐')
  assert.equal(advice.children[1].className, 'nv-recommendation-chevron')
  assert.match(summary['aria-label'], /推荐度 12 \/ 100，建议：不推荐，评语/)
  assert.equal(rec.querySelector('.nv-recommendation-scale'), undefined, '不再用进度条表达推荐度')
  assert.equal(rec.querySelector('.nv-recommendation-score'), undefined, '折叠行不露分数')
  assert.equal(rec.querySelector('.nv-recommendation-rating'), undefined, '折叠行不露分数标签')
  assert.equal(summary['aria-controls'], body.id)
  assert.equal(summary['aria-expanded'], 'false')
  assert.equal(body.hidden, true)
  assert.equal(body['aria-hidden'], 'true')
  assert.equal(body.className, 'nv-recommendation-body')
  const clip = body.children[0]
  assert.equal(clip.className, 'nv-recommendation-clip')
  assert.equal(clip.children[0].className, 'nv-recommendation-comment')
  assert.equal(clip.children[0].textContent, item.recommendation.comment)
  assert.equal(clip.children[1].className, 'nv-recommendation-total')
  assert.equal(clip.children[1].textContent, '推荐度 12 / 100')
  assert.equal(clip.children[2].className, 'nv-source')
  assert.equal(rec.querySelector('.nv-recommendation-breakdown'), undefined)
  assert.equal(body.querySelector('.nv-recommendation-comment').textContent, item.recommendation.comment)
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
  // 旧页面 / 过期列表仍点「深度代读」时，主程序去重返回已有结果编号：直接打开，不进入「正在代读」。
  const stale = { key: 'video_BVstale', title: '旧页面里的视频', recommendationId: 7,
    recommendation: { score: 70, recommended: true, comment: '值得看。' } }
  env._videoHistory.push(stale)
  env.existingId = 12
  env.paintVideoHistory()
  const staleBtn = panel(stale.key).children.at(-1)
  assert.equal(staleBtn.textContent, '深度代读')
  staleBtn.click()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(opened, [9, 12])
  assert.equal(sent.length, 2, '去重由主程序裁决；旧页面仍发了一次请求')
  assert.equal(stale.pending, undefined, '命中已有结果不能把这一项画成正在代读')
})

test('重读操作在结果页菜单里明确叫「重新代读」', () => {
  const html = readFileSync(new URL('../guided-reading.html', import.meta.url), 'utf8')
  const deck = readFileSync(new URL('../reading-deck-host.js', import.meta.url), 'utf8')
  assert.match(html, /data-action="regenerate">重新代读</)
  assert.doesNotMatch(html, /data-action="regenerate">重新生成</)
  assert.match(deck, /data-action="regenerate">重新代读</)
})

test('双评语分别显示标题和正文，分项分紧跟各自标题，刷新后不重复显示旧版合并文本', () => {
  const recommendation = { score: 54, qualityScore: 70, personalScore: 34, recommended: false,
    qualityComment: '论证清晰。', personalComment: '你要找的反例没有出现。', comment: '旧版合并文本' }
  const item = { key: 'video_example', title: '测试', recommendationId: 7, recommendation }
  const { panel, env } = setupVideoList([item])
  panel(item.key).children[0].click()
  delete recommendation.comment
  env.paintVideoHistory()
  const body = panel(item.key).children[1]
  const details = body.querySelector('.nv-recommendation-comment')
  assert.equal(body.hidden, false)
  assert.equal(body['aria-hidden'], 'false')
  assert.equal(body.children[0].className, 'nv-recommendation-clip')
  const clip = body.children[0]
  assert.equal(clip.children[0], details)
  assert.equal(clip.children[1].className, 'nv-recommendation-total')
  assert.equal(clip.children[1].textContent, '推荐度 54 / 100')
  assert.deepEqual(details.children.map(n => [n.tag, n.textContent]), [
    ['dt', '视频质量'], ['dd', recommendation.qualityComment],
    ['dt', '对你而言'], ['dd', recommendation.personalComment],
  ])
  assert.equal(details.children[1].children.length, 0, '分值不放在评语正文末尾')
  assert.equal(details.children[3].children.length, 0, '分值不放在第二段评语正文末尾')
  assert.deepEqual(details.children[0].children.map(n => [n.className, n.textContent, n.title]), [
    ['nv-recommendation-part-score', '70 分', '视频质量评分：70'],
  ])
  assert.deepEqual(details.children[2].children.map(n => [n.className, n.textContent, n.title]), [
    ['nv-recommendation-part-score', '34 分', '对你而言评分：34'],
  ])
  assert.equal(body.querySelector('.nv-recommendation-breakdown'), undefined)
})

test('评语按视频分别开合，进度刷新、重排和清空搜索都不会重置', () => {
  const [a, b] = ['甲', '乙'].map((title, i) => ({
    key: 'video_BVtest_p' + (i + 1), title, latestId: 10 + i, recommendationId: 7 + i,
    recommendation: { score: 85, recommended: true, comment: '评语' + title },
  }))
  const { env, panel, search, sent, opened } = setupVideoList([a, b])
  const check = (v, expanded) => {
    const [summary, body] = panel(v.key).children
    assert.equal(summary['aria-expanded'], String(expanded))
    assert.equal(body.hidden, !expanded)
    assert.equal(body['aria-hidden'], String(!expanded))
    assert.equal(body.querySelector('.nv-recommendation-comment').textContent, v.recommendation.comment)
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
  const advice = summary.children[0]
  const verdict = advice.children[0]
  assert.equal(verdict.children[1].textContent, '推荐')
  assert.equal(verdict.className, 'nv-recommendation-verdict is-positive')
  assert.equal(verdict.children[0].className, 'nv-recommendation-mark')
  summary.click()
  const progress = original.querySelector('.nv-meta-text')
  progress.textContent = '旧进度'
  original.isEqualNode = next => progress.textContent === next.querySelector('.nv-meta-text').textContent
  env.paintVideoHistory()
  assert.match(progress.textContent, /已 \d+ 秒/)
  assert.equal(panel(item.key).children[0], summary)
  assert.equal(summary['aria-expanded'], 'true')
})

test('旧记录缺评语时只给结论，不显示分数，也不提供空的展开按钮', () => {
  const item = { key: 'video_BVold', recommendationId: 1, recommendation: { score: 0, comment: '  ' } }
  const { panel } = setupVideoList([item])
  const [summary, deep] = panel(item.key).children
  assert.equal(summary.tag, 'span')
  const advice = summary.children[0]
  assert.equal(advice.children.length, 1, '没有评语就没有没用的展开箭头')
  const verdict = advice.children[0]
  assert.equal(verdict.children[1].textContent, '不推荐')
  assert.equal(verdict.className, 'nv-recommendation-verdict')
  assert.equal(summary['aria-expanded'], undefined)
  assert.equal(panel(item.key).querySelector('.nv-recommendation-score'), undefined)
  assert.equal(panel(item.key).querySelector('.nv-recommendation-total'), undefined)
  assert.equal(panel(item.key).querySelector('.nv-recommendation-part-score'), undefined)
  assert.equal(deep.textContent, '深度代读')
})

test('推荐结论决定对你而言标签的语义色，分项分只跟在有评语的小标题右边', () => {
  const rec = recommended => ({ score: recommended ? 86 : 54, recommended,
    qualityScore: 70, personalScore: recommended ? 90 : 34,
    qualityComment: '论证清晰。', personalComment: recommended ? '值得看。' : '你要找的反例没有出现。' })
  const bad = { key: 'video_BVbad', title: '不推荐', recommendationId: 1, recommendation: rec(false) }
  const good = { key: 'video_BVgood', title: '推荐', recommendationId: 2, recommendation: rec(true) }
  const noQualityComment = { key: 'video_BVone', title: '只有一项评语', recommendationId: 3,
    recommendation: { ...rec(false), qualityComment: '  ' } }
  const { panel } = setupVideoList([bad, good, noQualityComment])
  assert.equal(panel(bad.key).className, 'nv-recommendation')
  assert.equal(panel(good.key).className, 'nv-recommendation is-positive')
  const one = panel(noQualityComment.key)
  assert.deepEqual(one.querySelector('.nv-recommendation-comment').children.map(n => [n.tag, n.textContent]), [
    ['dt', '对你而言'], ['dd', '你要找的反例没有出现。'],
  ])
  assert.deepEqual(one.querySelector('.nv-recommendation-comment').children[0].children.map(n => n.textContent), ['34 分'])
  const html = readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
  assert.match(html, /\.nv-recommendation-comment > dd \+ dt \{[^}]*color: var\(--co-danger-text\);/)
  assert.match(html, /\.nv-recommendation\.is-positive \.nv-recommendation-comment > dd \+ dt \{ color: var\(--co-accent-text\); \}/)
})

test('有推荐结果时标题可打开字幕原文；有深度代读结果先开代读；无结果或代读中不塞空按钮', () => {
  const base = { recommendationId: 7, recommendation: { score: 86, recommended: true, comment: '值得看。' } }
  const open = { ...base, key: 'video_BVopen', title: '可以打开', latestId: 10 }
  const waiting = { ...base, key: 'video_BVwait', title: '正在代读', pending: true }
  const noResult = { ...base, key: 'video_BVnew', title: '还没深读' }
  const recOnly = { ...base, key: 'video_BVrec', title: '只有推荐度' }
  const noteRec = { ...base, key: 'video_xhs_note', title: '笔记推荐', recommendation: { ...base.recommendation, scope: 'note' } }
  const plain = { key: 'video_BVplain', title: '没有任何结果' }
  const { row, panel, opened } = setupVideoList([open, waiting, noResult, recOnly, noteRec, plain])
  const openTitle = row(open.key).querySelector('.nv-title')
  assert.equal(openTitle.tag, 'button')
  assert.equal(openTitle.type, 'button')
  assert.match(openTitle['aria-label'], /打开「可以打开」的代读结果/)
  assert.equal(row(open.key).dataset.id, '10', '有深度代读结果时整行仍优先打开代读结果')
  assert.equal(row(waiting.key).querySelector('.nv-title').tag, 'div')
  assert.equal(row(noResult.key).querySelector('.nv-title').tag, 'button', '只有推荐度时也可以打开字幕原文')
  assert.match(row(noResult.key).querySelector('.nv-title')['aria-label'], /打开「还没深读」的字幕原文/)
  assert.equal(row(noResult.key).dataset.id, '7')
  assert.match(row(recOnly.key).querySelector('.nv-title')['aria-label'], /打开「只有推荐度」的字幕原文/)
  assert.match(row(noteRec.key).querySelector('.nv-title')['aria-label'], /打开「笔记推荐」的原文/)
  assert.equal(row(plain.key).querySelector('.nv-title').tag, 'div')
  assert.equal(row(plain.key).dataset.id, '')
  const collapsed = panel(recOnly.key)
  assert.equal(collapsed.children[1].hidden, true)
  assert.equal(collapsed.querySelector('.nv-source').textContent, '查看字幕原文')
})

test('展开推荐后可直接查看字幕原文，已有深度代读也不影响', async () => {
  const recommendation = { score: 86, recommended: true, scope: 'video', comment: '值得看。' }
  const item = { key: 'video_BVsource', title: '测试视频', recommendationId: 7, latestId: 10, recommendation }
  const note = { key: 'video_xhs_note', title: '测试笔记', recommendationId: 8,
    recommendation: { ...recommendation, scope: 'note' } }
  const { panel, opened, sent } = setupVideoList([item, note])
  const videoPanel = panel(item.key)
  videoPanel.children[0].click()
  const videoSource = videoPanel.querySelector('.nv-source')
  assert.equal(videoSource.textContent, '查看字幕原文')
  assert.equal(videoSource.type, 'button')
  videoSource.click({ stopPropagation() {} })
  assert.deepEqual(opened, [7])
  assert.equal(sent.length, 0)
  const notePanel = panel(note.key)
  notePanel.children[0].click()
  const noteSource = notePanel.querySelector('.nv-source')
  assert.equal(noteSource.textContent, '查看原文')
  noteSource.click({ stopPropagation() {} })
  assert.deepEqual(opened, [7, 8])
})

test('推荐结果只打开字幕 / 原文阅读面，不显示空的代读结果页签和删除菜单', () => {
  const page = readFileSync(new URL('../guided-reading-page.js', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../guided-reading.css', import.meta.url), 'utf8')
  assert.match(page, /const sourceOnly = result\.sourceOnly === true/)
  assert.match(page, /if \(docMenuBtn\) docMenuBtn\.hidden = sourceOnly/)
  assert.match(page, /result\.blocks\[0\]\?\.kind === 'explanation' && result\.blocks\[0\]\.text\.trim\(\)/)
  assert.match(page, /if \(sourceOnly\) pinnedPage = 'reader'\s*\n\s*showPage\(pinnedPage\)/)
  assert.match(css, /\.source-only \.view-switch \{ display: none; \}/)
})

test('推荐交互样式有指针四种反馈与连续展开、粗指针常显删除', () => {
  const html = readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
  assert.match(html, /\.nv-item:hover \{ background: var\(--co-surface\); \}/)
  assert.match(html, /\.nv-item:active \{ background: var\(--co-border\); \}/)
  assert.match(html, /\.nv-recommendation-summary:enabled:hover \{ background: var\(--co-border\); \}/)
  assert.match(html, /\.nv-recommendation-summary:enabled:active \{ background: var\(--co-border-strong\); \}/)
  assert.match(html, /\.nv-main > \.nv-recommendation \{ margin-top: 4px; \}/)
  const recBlock = html.match(/\.nv-recommendation \{[^}]*\}/)?.[0] || ''
  assert.ok(recBlock.length > 0)
  assert.doesNotMatch(recBlock, /grid-column:/, '结论行不跟着展开内容横跨封面列')
  const bodyBlock = html.match(/\.nv-recommendation-body \{[^}]*\}/)?.[0] || ''
  assert.match(bodyBlock, /margin-left: calc\(-96px - 10px\);/)
  assert.match(bodyBlock, /width: calc\(100% \+ 96px \+ 10px\);/)
  assert.match(html, /\.nv-recommendation-part-score \{[^}]*margin-left: 6px;[^}]*border-radius: 4px;[^}]*font-size: 11px;/)
  assert.match(html, /\.nv-recommendation-total \{[^}]*color: var\(--co-text-3\);[^}]*font-size: 11px;/)
  assert.match(html, /\.nv-recommendation-body \{[^}]*grid-template-rows: 1fr;[^}]*transition: grid-template-rows 180ms/)
  assert.match(html, /\.nv-recommendation-body\[hidden\] \{[^}]*grid-template-rows: 0fr;/)
  assert.doesNotMatch(html, /\.nv-recommendation-scale|\.nv-recommendation-score|\.nv-recommendation-rating/)
  assert.doesNotMatch(html, /\.nv-recommendation-breakdown/)
  assert.match(html, /\.nv-recommendation-verdict\.is-positive \{[^}]*background: var\(--co-accent-soft\);[^}]*color: var\(--co-accent-text\);/ )
  const verdictBlock = html.match(/\.nv-recommendation-verdict \{[^}]*\}/)?.[0] || ''
  assert.ok(verdictBlock.length > 0)
  assert.match(verdictBlock, /background: var\(--co-danger-soft\);/)
  assert.match(verdictBlock, /color: var\(--co-danger-text\);/)
  assert.match(html, /\.nv-recommendation-mark \{ display: inline-flex; width: 12px; height: 12px; flex: none; \}/)
  const coarseAt = html.indexOf('.nv-has-del .nv-meta { padding-right: 44px; }')
  assert.ok(coarseAt > 0, '粗指针下要给删除按钮单独让位')
  assert.match(html.slice(coarseAt, coarseAt + 400), /\.nv-del \{[^}]*width: 44px;[^}]*height: 44px;[^}]*opacity: 1;[^}]*pointer-events: auto;/)
})
