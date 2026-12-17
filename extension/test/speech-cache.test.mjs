import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

test('下载失败分别报告服务器状态、声明大小和空内容，多个地址不覆盖先前错误', async () => {
  let cancelled = 0
  const responses = [
    { status: 403, body: { cancel: async () => { cancelled++ } }, headers: { get: () => '10' } },
    { status: 200, body: { cancel: async () => { cancelled++ } }, headers: { get: () => '134217729' } },
    { status: 200, body: null, headers: { get: () => null } },
  ]
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239', URL, AbortSignal,
    chrome: { runtime: { sendMessage: async message => {
      assert.equal(message.action, 'coreadPrepareVideoDownload')
      assert.equal(message.site, 'douyin')
      return { ok: true }
    } } },
    fetch: async url => {
      if (String(url).includes('/video-transcript?')) return { ok: true, json: async () => ({ transcript: null }) }
      if (String(url).endsWith('/speech/status')) return { ok: true, json: async () => ({ ready: true }) }
      return responses.shift()
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  await assert.rejects(speech.transcribeVideo({ addresses: [1, 2, 3].map(n => 'https://test.douyinvod.com/' + n) },
    'video_dy_7699690218581364965'), error => {
    assert.match(error.message, /HTTP 403/)
    assert.match(error.message, /134217729 字节/)
    assert.match(error.message, /未返回文件内容/)
    return true
  })
  assert.equal(cancelled, 2)
})

test('手动和后台代读命中字幕缓存时，不需要模型、网页或媒体文件', async () => {
  const calls = []
  const transcript = { text: '已经识别的字幕', segments: [{ start: 0, end: 10, text: '已经识别的字幕' }] }
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239',
    fetch: async (url, options) => {
      calls.push({ url, options })
      assert.ok(url.includes('/video-transcript?key=video_dy_7710926072979721482'))
      assert.equal(options?.method, undefined)
      return { ok: true, json: async () => ({ transcript }) }
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  const key = 'video_dy_7710926072979721482'
  const [manual, background] = await Promise.all([
    speech.videoText(999, 'https://www.douyin.com/video/7710926072979721482', key),
    speech.transcribeVideo(null, key),
  ])
  assert.equal(manual.text, transcript.text)
  assert.equal(background.segments[0].end, 10)
  assert.equal(calls.length, 1, '并发请求共用一轮字幕读取')
})

test('B 站视频先查本机字幕缓存，命中时不需要音轨或模型', async () => {
  const calls = []
  const transcript = { text: 'B 站语音转写', segments: [{ start: 0, end: 10, text: 'B 站语音转写' }] }
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239',
    fetch: async url => {
      calls.push(url)
      assert.ok(url.includes('/video-transcript?key=video_BV1qXknz1ExJ_p2'))
      return { ok: true, json: async () => ({ transcript }) }
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  const result = await speech.videoText(999, 'https://www.bilibili.com/video/BV1qXknz1ExJ?p=2',
    'video_BV1qXknz1ExJ_p2')
  assert.equal(result.text, transcript.text)
  assert.equal(calls.length, 1)
})

test('B 站 PCDN 音轨地址允许自带端口，下载规则按 B 站来源设置', async () => {
  const messages = []
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239', URL, AbortSignal,
    chrome: { runtime: { sendMessage: async message => { messages.push(message); return { ok: true } } } },
    fetch: async url => {
      if (String(url).includes('/video-transcript?')) return { ok: true, json: async () => ({ transcript: null }) }
      if (String(url).endsWith('/speech/status')) return { ok: true, json: async () => ({ ready: true }) }
      return { status: 403, body: { cancel: async () => {} }, headers: { get: () => '10' } }
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  await assert.rejects(speech.transcribeVideo({
    addresses: ['https://xy58x144x119x134xy.edge.mountaintoys.cn:8082/upgcxcode/a.m4s'],
  }, 'video_BV1qXknz1ExJ'), /B 站媒体下载失败：HTTP 403/)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].action, 'coreadPrepareVideoDownload')
  assert.equal(messages[0].site, 'bilibili')
})

test('抖音浮层未提供音频时按作品编号检查独立页，仍失败就跳过模型设置', async () => {
  const calls = []
  const messages = []
  const url = 'https://www.douyin.com/jingxuan?modal_id=7710926072979721482'
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239',
    chrome: {
      scripting: { executeScript: async () => [{ result: { address: '' } }] },
      tabs: { get: async () => ({ url }) },
      runtime: { sendMessage: async message => { messages.push(message); return { error: '独立页未找到媒体' } } },
    },
    fetch: async url => {
      calls.push(url)
      return { ok: true, json: async () => ({ transcript: null }) }
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  await assert.rejects(speech.videoText(999, url, 'video_dy_7710926072979721482'), /独立页未找到媒体/)
  assert.deepEqual(calls, ['http://127.0.0.1:7239/video-transcript?key=video_dy_7710926072979721482'])
  assert.equal(messages.length, 1)
  assert.equal(messages[0].action, 'coreadDouyinMediaFallback')
  assert.equal(messages[0].id, '7710926072979721482')
})
