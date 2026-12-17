// 旧标签页里残留的内容脚本可能只认老消息名；侧栏改用 V2 后，旧监听器不会应答，
// 就能触发 ensureVideoScript 把当前脚本补注入进来（2026-12-15 用户实报 DESC_MIN is not defined）。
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
const code = slice('async function askTranscript(', '/** 这个视频页要补注入哪些脚本')

const XHS_URL = 'https://www.xiaohongshu.com/explore/6b1393d0000000001600b6b7'
const DY_URL = 'https://www.douyin.com/note/1234567890123456'
const BILI_URL = 'https://www.bilibili.com/video/BV1xx411c7mD'

function load({ responses = [], injected = true } = {}) {
  const calls = []
  const injectedPages = []
  const context = {
    VIDEO_MSG_TRIES: 8,
    _videoPageUrl: XHS_URL,
    xhsNoteId: url => url.startsWith(XHS_URL) ? '6b1393d0000000001600b6b7' : '',
    isDouyinNoteUrl: url => url.startsWith(DY_URL),
    window: { CoReadVideoUrl: { douyinId: url => url.split('/').pop() } },
    chrome: {
      tabs: {
        sendMessage: async (tabId, msg) => {
          calls.push({ tabId, msg })
          return responses.length ? responses.shift() : { ok: true, title: '已经读到' }
        },
      },
    },
    videoSleep: async () => {},
    ensureVideoScript: async (tabId, url) => { injectedPages.push({ tabId, url }); return injected },
  }
  const ask = vm.runInNewContext(code + '\naskTranscript', context)
  return { ask, calls, injectedPages, context }
}

test('旧标签页只认老消息名：新侧栏用 V2 收不到回答，补注入当前脚本后再问', async () => {
  const { ask, calls, injectedPages } = load({ responses: [null, null, { ok: true, title: '新脚本读到了' }] })
  const result = await ask({ id: 7 }, XHS_URL)
  assert.equal(result.title, '新脚本读到了')
  assert.equal(injectedPages.length, 1, '首次问不到时应补注入当前内容脚本')
  assert.deepEqual(calls.map(c => c.msg.action), ['coreadXhsNoteV2', 'coreadXhsNoteV2', 'coreadXhsNoteV2'])
})

test('当前脚本正常应答时不需要补注入', async () => {
  const { ask, calls, injectedPages } = load({ responses: [{ ok: true, title: '当前脚本读到了' }] })
  const result = await ask({ id: 7 }, XHS_URL)
  assert.equal(result.title, '当前脚本读到了')
  assert.equal(injectedPages.length, 0)
  assert.equal(calls.length, 1)
})

test('三类页面都改用带版本的消息名，抖音仍传作品编号', async () => {
  const results = []
  for (const url of [XHS_URL, DY_URL, BILI_URL]) {
    const { ask, calls, context } = load()
    context._videoPageUrl = url
    await ask({ id: 7 }, url)
    results.push({ url, msg: calls[0].msg })
  }
  assert.equal(results[0].msg.action, 'coreadXhsNoteV2')
  assert.equal(results[1].msg.action, 'coreadDouyinNoteV2')
  assert.equal(results[1].msg.id, '1234567890123456')
  assert.equal(results[2].msg.action, 'coreadVideoTranscriptV2')
})
