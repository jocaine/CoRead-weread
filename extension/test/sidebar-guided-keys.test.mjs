import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const sidebar = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')

function slice(start, end) {
  const from = sidebar.indexOf(start)
  const to = sidebar.indexOf(end, from)
  assert.ok(from >= 0 && to > from, '找不到 sidebar.js 的片段：' + start)
  return sidebar.slice(from, to)
}

const code = [
  slice('const VIDEO_SITES = [', '/** 「当前支持 B站」那一行'),
  slice('function videoSiteOfKey(', '/** 代读列表里一条记录'),
  slice('/** 代读列表里一条记录', '/** 列表里的字数'),
].join('\n')
const helpers = vm.runInNewContext(code + '\n({ VIDEO_SITES, videoSiteOfKey, videoKindOfKey, videoKindWords, videoRetryHint })', {})
const needsAsr = vm.runInNewContext(
  slice('function videoNeedsAsr(', '/** 卡片按状态换面貌') + '\nvideoNeedsAsr', {})

test('B站图文 key 反推来源与类型：B站、图文，不和视频/BV 混淆', () => {
  const key = 'video_bili_opus_966723264948731941'
  assert.equal(helpers.videoSiteOfKey(key)?.id, 'bilibili')
  assert.equal(helpers.videoKindOfKey(key), 'article')
  assert.deepEqual({ ...helpers.videoKindWords(key) }, {
    noun: '图文', measure: '篇', page: '图文页', action: '代读这篇图文', fallback: '图文代读',
  })
  assert.match(helpers.videoRetryHint(key), /图文页.*代读这篇图文/)
  assert.equal(helpers.videoSiteOfKey('video_BV1xx411c7mD')?.id, 'bilibili')
  assert.equal(helpers.videoKindOfKey('video_BV1xx411c7mD'), 'video')
})

test('小红书笔记仍按笔记识别；旧 B站视频不被当成图文', () => {
  const note = 'video_xhs_' + 'a'.repeat(24)
  assert.equal(helpers.videoSiteOfKey(note)?.id, 'xiaohongshu')
  assert.equal(helpers.videoKindOfKey(note), 'note')
  assert.equal(helpers.videoKindWords(note).measure, '条')
  assert.equal(helpers.videoKindOfKey('video_dy_1234567890123456'), 'video')
  assert.equal(helpers.videoKindOfKey('video_bili_cv_12345'), 'article')
})

test('图文对话的顶栏和空态按类型称呼，不再一律叫视频', () => {
  assert.match(sidebar, /videoKindWords\(book\.base\)\.noun/, '顶栏来源词要按 key 的类型取')
  assert.match(sidebar, /这篇图文还没有对话/, '图文空态不能叫视频')
  assert.match(sidebar, /这条笔记还没有对话/, '笔记空态不能叫视频')
})

test('B 站只有字幕走不通、还没正文的视频才先用语音转写', () => {
  assert.equal(needsAsr({ site: 'bilibili', asrFallback: true, text: '' }), true)
  assert.equal(needsAsr({ site: 'bilibili', asrFallback: true, text: '已有正文' }), false)
  assert.equal(needsAsr({ site: 'bilibili', text: '' }), false)
  assert.equal(needsAsr({ site: 'douyin', kind: 'video', text: '' }), true)
  assert.equal(needsAsr({ site: 'douyin', kind: 'note', text: '' }), false)
})
