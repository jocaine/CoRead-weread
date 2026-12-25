import test from 'node:test'
import assert from 'node:assert/strict'
import { computeRecommendationScore, parseVideoRecommendation } from '../lib/video-recommendation.js'
import { readerCompletion } from '../lib/ask-reader.js'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { ChatStore } from '../lib/chat-store.js'
import { readingRequest } from '../lib/guided-reading.js'

test('视频推荐可交给服务商决定输出长度，默认请求不变，服务端截断时不采用残缺结果', async () => {
  const requests = []
  const fetchImpl = async (_, options) => {
    requests.push(JSON.parse(options.body))
    return Response.json({ choices: [{ finish_reason: requests.length === 3 ? 'length' : 'stop',
      message: { role: 'assistant', content: '结果' } }] })
  }
  const config = { model: 'deepseek-v4-flash' }
  const request = { messages: [], system: '测试' }
  const video = readerCompletion(config, { fetchImpl, useProviderLimit: true })
  await video(request)
  await readerCompletion(config, { fetchImpl })(request)
  assert.equal('max_tokens' in requests[0], false)
  assert.equal(requests[1].max_tokens, 8192)
  await assert.rejects(video(request), /截断/)
})

test('视频推荐结果能解析分数、结论和短评', () => {
  assert.deepEqual(parseVideoRecommendation('推荐度：86\n建议：推荐\n评语：这段内容与你持续关心的理论实践问题直接相关。\n依据：“原始讨论内容”[R1]'), {
    score: 86, recommended: true, comment: '这段内容与你持续关心的理论实践问题直接相关。',
  })
})

test('新推荐分开交付两条评语，旧页面也能读全，缺项或重复时拒绝', () => {
  const quality = '用两个案例对比，论证清晰。'
  const personal = '你想找失败的反例，这里只讲成功案例，可以跳过。'
  const raw = ['内容质量：80', '个性价值：30', '建议：不推荐', '视频质量评语：' + quality,
    '读者评语：' + personal, '依据：“我想找反例”[R1]'].join('\n')
  const parse = text => parseVideoRecommendation(text, { requireSeparate: true })
  assert.deepEqual(parse(raw), {
    score: 58, qualityScore: 80, personalScore: 30, recommended: false,
    qualityComment: quality, personalComment: personal, comment: '视频质量｜' + quality + '\n对你而言｜' + personal,
  })
  for (const bad of [raw.replace(quality, ''), raw.replace(personal, ''), raw.replace(personal, quality),
    raw.replace(quality, '[R1]'), raw.replace('80', '101'), raw + '\n建议：推荐',
    raw.replace(/视频质量评语：.*\n读者评语/, '评语'), raw.replace('依据：', '')]) assert.throws(() => parse(bad))
})

test('双评语超过建议字数、跨行、调换顺序时仍完整保留，依据不混入正文', () => {
  const quality = '质'.repeat(61)
  const personal = '你'.repeat(91)
  const raw = ['**个性价值**: 30', '内容质量：80 分', '建议：不推荐', '读者评语：',
    personal, '可以跳过。', '', '视频质量评语：' + quality, '材料充分。', '依据：', '“我想找反例”[R1]'].join('\r\n')
  const parse = text => parseVideoRecommendation(text, { requireSeparate: true })
  const result = parse(raw)
  assert.equal(result.score, 58)
  assert.equal(result.qualityComment, quality + '\n材料充分。')
  assert.equal(result.personalComment, personal + '\n可以跳过。')
  assert.doesNotMatch(result.comment, /R1|我想找反例/)
  assert.throws(() => parse(raw.replace('读者评语：', '')), /缺少读者评语/)
  assert.throws(() => parse(raw.replace('视频质量评语：', '')), /缺少视频质量评语/)
})

test('推荐度由内容质量和个性价值按 55/45 计算', () => {
  assert.equal(computeRecommendationScore(40, 100), 67)
  assert.equal(computeRecommendationScore(80, 40), 62)
  assert.deepEqual(parseVideoRecommendation(
    '内容质量：40\n个性价值：100\n建议：不推荐\n评语：内容本身偏弱，但与你当前的问题高度相关，值得有条件地看。\n依据：“我想找反例”[R1]',
  ), {
    score: 67, qualityScore: 40, personalScore: 100, recommended: false,
    comment: '内容本身偏弱，但与你当前的问题高度相关，值得有条件地看。',
  })
})

test('内容质量低于底线时，模型不能给出推荐结论', () => {
  assert.throws(() => parseVideoRecommendation(
    '内容质量：44\n个性价值：100\n建议：推荐\n评语：主题相关，但内容空泛，优先级不高。\n依据：“我想找反例”[R1]',
  ), /底线/)
  assert.deepEqual(parseVideoRecommendation(
    '内容质量：44\n个性价值：100\n建议：不推荐\n评语：主题相关，但内容空泛，不建议优先投入。\n依据：“我想找反例”[R1]',
  ).recommended, false)
  assert.throws(() => parseVideoRecommendation(
    '内容质量：70\n个性价值：70\n建议：推荐\n评语：主题相关，但不必优先投入。\n依据：“我想找反例”[R1]',
  ), /方向/)
})

test('不猜测缺失的结论，不把超范围分数、核对编号或无依据的回答放上列表', () => {
  const valid = '推荐度：0\n建议：不推荐\n评语：这期缺少你需要的反例。\n依据：“我想找反例”[R1]'
  assert.equal(parseVideoRecommendation(valid).recommended, false)
  for (const invalid of ['-4', '140', '90.1', '1234']) assert.throws(() => parseVideoRecommendation(valid.replace('0', invalid)))
  for (const invalid of [valid.split('\n依据')[0], valid.replace('建议：不推荐', ''), valid.replace('这期', '[R1]这期')]) {
    assert.throws(() => parseVideoRecommendation(invalid))
  }
})

test('视频推荐消息复用消息轮询入口', () => {
  const request = readingRequest({ payload: { videoRecommendation: {
    version: 1, scope: 'video', text: '正文', title: '标题',
  } } })
  assert.equal(request.mode, 'recommendation')
  assert.equal(request.scope, 'video')
  assert.equal(request.text, '正文')
})

const receiver = readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
function route(start, end) {
  const from = receiver.indexOf(start)
  const to = receiver.indexOf(end, from)
  assert.ok(from > 0 && to > from)
  return new vm.Script('(() => {' + receiver.slice(from, to) + '})()')
}
const submit = route('      // 来自侧栏或共读弹窗的用户消息', "    } else if (url === '/session-stop')")
const videos = route("  if (req.method === 'GET' && req.url.split('?')[0] === '/video-conversations')", '  // 会意图拓扑图（GET')
const deepen = route("      if (action === 'deep-read')", "      if (action !== 'delete')")

test('从实际接收代码写入字幕到列表显示，再到手动深读和失败重试', t => {
  const store = new ChatStore(':memory:')
  t.after(() => store.close())
  const conv = 'video_BVtest'
  const context = vm.createContext({
    req: { method: 'GET', url: '/video-conversations' }, origin: 'chrome-extension://test',
    originAllowed: () => true, isExtensionOnly: () => true, chatStore: () => store, MAX_READING_CHARS: 80000,
    baseBookId: id => id, LEGACY_FREE_KEY: 'legacy', isFreeKey: () => false, normalizeReplyAnnotations: () => [],
    deletedVideoKeys: new Set(), archivingVideoKeys: new Set(), readingProgress: new Map(),
    lastChatTimestamp: 0, pushSSE() {}, funnels: { accepted() {}, epoch() {} },
  })
  function call(script, data = {}, expected = 200) {
    let code, body
    context.data = data
    context.action = data.action
    context.res = { writeHead(n) { code = n }, end(text) { body = JSON.parse(text) } }
    script.runInContext(context)
    assert.equal(code, expected, JSON.stringify(body))
    return body
  }
  const list = () => call(videos).videos[0]
  const videoRecommendation = { version: 1, scope: 'video', text: '第一段\n第二段', title: '测试', intent: '反例', sourceUrl: 'https://example.test/1' }
  const data = { bookId: conv, bookTitle: '测试', content: '视频推荐', videoRecommendation }
  call(submit, { ...data, guidedReading: {} }, 400)
  call(submit, { ...data, videoRecommendation: { ...videoRecommendation, text: '' } }, 400)
  const { id } = call(submit, data)
  assert.equal(call(submit, data).id, id)
  assert.equal(list().recommendationPending, true)
  assert.equal(list().recommendation, null)
  const deep = { action: 'deep-read', key: conv, recommendationId: id + 1 }
  call(deepen, deep, 409)
  const answer = { qualityComment: '只有结论。', personalComment: '缺少你关心的反例。', score: 18, qualityScore: 20, personalScore: 16, recommended: false, comment: '视频质量｜只有结论。\n对你而言｜缺少你关心的反例。', chars: 7 }
  store.updateMessage(id, { status: 'ok' })
  const recId = store.insertMessage({ conv, role: 'assistant', ts: 100, replyTo: id, status: 'ok', content: '不推荐',
    payload: { videoRecommendation: answer } })
  assert.equal(list().recommendationId, recId)
  assert.equal(list().recommendation.comment, answer.comment)
  assert.equal(list().recommendation.qualityComment, answer.qualityComment)
  assert.equal(list().recommendation.personalComment, answer.personalComment)
  assert.equal(list().recommendation.qualityScore, 20)
  assert.equal(list().recommendation.personalScore, 16)
  assert.equal(list().latestId, 0)
  assert.equal(list().latestReplyId, 0)
  assert.equal(store.listPending().length, 0)
  call(deepen, { ...deep, recommendationId: id }, 409)
  call(deepen, { ...deep, key: 'video_BVother' }, 409)
  const { questionId } = call(deepen, deep)
  call(deepen, deep, 409)
  assert.equal(list().recommendationPending, false)
  assert.equal(list().pending, true)
  assert.deepEqual(readingRequest(store.listPending()[0]), { ...videoRecommendation, input: '' })
  store.updateMessage(questionId, { status: 'failed' })
  const failed = store.insertMessage({ conv, role: 'assistant', ts: 103, status: 'failed', replyTo: questionId, content: '网络问题' })
  assert.equal(list().failedReplyId, failed)
  assert.equal(list().recommendation.score, 18)
  store.retryFailedReply(failed)
  store.updateMessage(questionId, { status: 'ok' })
  const result = store.insertMessage({ conv, role: 'assistant', ts: 104, status: 'ok', replyTo: questionId,
    content: '代读结果', payload: { guidedReading: { scope: '整个视频', title: '测试' } } })
  assert.equal(list().latestId, result)
  assert.equal(list().count, 1)
  assert.equal(list().recommendationId, recId)
  call(deepen, deep, 409)
  assert.equal(store.listPending().length, 0)
})
