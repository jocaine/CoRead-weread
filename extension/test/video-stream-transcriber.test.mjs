import test from 'node:test'
import assert from 'node:assert/strict'
import { collectAudio, transcribeVideoUrl } from '../video-stream-transcriber.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import fs from 'node:fs'
import vm from 'node:vm'

function frame(timestamp, length, rate = 16000) {
  const data = new Float32Array(length).fill(0.5)
  return { timestamp, buffer: { sampleRate: rate, length, numberOfChannels: 1, getChannelData: () => data } }
}

test('48 kHz 每帧 1024 个采样，逐帧读取 30 分钟后不会累计取整误差', async () => {
  const sample = frame(0, 1024, 48000)
  const count = 85000
  function* frames() {
    for (let i = 0; i < count; i++) yield { ...sample, timestamp: Math.round(i * 1024e6 / 48000) / 1e6 }
  }
  const sizes = []
  const result = await collectAudio(frames(), (pcm, start) => {
    assert.equal(start, sizes.length * 110)
    sizes.push(pcm.byteLength)
  }, (_, length, rate) => new Int16Array(Math.round(length * 16000 / rate)))
  assert.equal(result.duration, Math.round(count * 1024 / 3) / 16000)
  assert.equal(result.chunks, 17)
  assert.deepEqual(sizes.slice(0, -1), Array(16).fill(3520000))
})

test('负起点、短静音、重复帧都按原时间拼接，异常间隔不生成巨量音频', async () => {
  const convert = (block, n) => Int16Array.from(block.subarray(0, n), x => x * 2)
  const frames = [frame(-2 / 16000, 4), frame(4 / 16000, 2), frame(4 / 16000, 2)]
  await collectAudio(frames, pcm => assert.deepEqual([...new Int16Array(pcm)], [1, 1, 0, 0, 1, 1]), convert)
  await assert.rejects(collectAudio([frame(1e8, 1)], assert.fail, convert), /时间不连续/)
})

test('第一段识别失败时不读取下一段', async () => {
  function* frames() {
    yield frame(0, 16000 * 110)
    assert.fail('不应预读下一段')
  }
  await assert.rejects(collectAudio(frames(), async () => { throw Error('中断') },
    (_, length) => new Int16Array(length)), /中断/)
})

test('用户停止后不再读取下一段，已完成的段不重复发送', async () => {
  const controller = new AbortController()
  let sent = 0
  function* frames() {
    yield frame(0, 16000 * 110)
    assert.fail('停止后不应读取下一段')
  }
  await assert.rejects(collectAudio(frames(), () => {
    sent++
    controller.abort()
  }, (_, length) => new Int16Array(length), controller.signal), { name: 'AbortError' })
  assert.equal(sent, 1)
})

for (const status of [206, 200]) {
  test('停止后媒体服务器收到断开，未换源或重试，响应 ' + status, { timeout: 5000 }, async t => {
    const controller = new AbortController()
    const closed = Promise.withResolvers()
    let downloads = 0
    const server = createServer((req, res) => {
      downloads++
      res.on('close', () => closed.resolve())
      res.writeHead(status, { 'content-length': '1000000',
        ...(status === 206 ? { 'content-range': 'bytes 0-999999/1000000' } : {}) })
      res.write(Buffer.from([0, 0, 0, 32]))
      setTimeout(() => controller.abort(), 30)
    })
    t.after(() => { server.close(); server.closeAllConnections() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await assert.rejects(transcribeVideoUrl('http://127.0.0.1:' + server.address().port + '/audio.mp4',
      { signal: controller.signal, onChunk: assert.fail }), { name: 'AbortError' })
    await closed.promise
    assert.equal(downloads, 1)
  })
}

test('整文件兼容路径主动停止不切备用地址，不写入完整字幕', async () => {
  const controller = new AbortController()
  let downloads = 0, writes = 0
  const context = vm.createContext({
    RECEIVER: '', URL, AbortSignal,
    chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    fetch: async (url, options) => {
      if (String(url).includes('/video-transcript?')) {
        if (options.method) writes++
        return Response.json({ transcript: null })
      }
      if (String(url).endsWith('/speech/status')) return Response.json({ ready: true, videoChunkSeconds: 110 })
      downloads++
      controller.abort()
      options.signal.throwIfAborted()
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  await assert.rejects(speech.transcribeVideo({ addresses: ['https://a.bilivideo.com/a', 'https://b.bilivideo.com/b'] },
    'video_BVtest', controller.signal), { name: 'AbortError' })
  assert.equal(downloads, 1)
  assert.equal(writes, 0)
})

test('抖音第二段识别中停止会断开请求，不再发第三段或保存半份字幕', async () => {
  const controller = new AbortController()
  let requests = 0, writes = 0, inFlight
  const context = vm.createContext({
    RECEIVER: '', URL, Blob, AbortSignal,
    chrome: { runtime: { sendMessage: async () => ({ ok: true }) } },
    AudioContext: class {
      async decodeAudioData() { return { duration: 221 } }
      async close() {}
    },
    OfflineAudioContext: class {
      createBufferSource() { return { connect() {}, start() {} } }
      async startRendering() { return { getChannelData: () => new Float32Array(221 * 16000) } }
    },
    fetch: async (url, options) => {
      if (String(url).includes('/video-transcript?')) {
        if (options.method) writes++
        return Response.json({ transcript: null })
      }
      if (String(url).endsWith('/speech/status')) return Response.json({ ready: true, videoChunkSeconds: 110 })
      if (String(url).startsWith('https://')) return new Response(new Uint8Array(20))
      assert.equal(url, '/speech/video-chunk/deepseek')
      if (++requests === 2) {
        inFlight = options.signal
        controller.abort()
        // 模拟服务已识别完，停止时结果也恰好返回。
      }
      return Response.json({ text: '字幕' })
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  await assert.rejects(speech.transcribeVideo({ addresses: ['https://test.douyinvod.com/a'] },
    'video_dy_7699690218581364965', controller.signal), { name: 'AbortError' })
  assert.equal(inFlight.aborted, true)
  assert.equal(requests, 2)
  assert.equal(writes, 0)
})

test('手动云端长视频取消时不下载、不识别、不写入字幕', async () => {
  const url = 'https://www.bilibili.com/video/BVtest'
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239',
    chrome: { tabs: { get: async () => ({ url }), sendMessage: async () => ({
      ok: true, duration: 3601, addresses: ['https://a.bilivideo.com/test.m4s'],
    }) } },
    fetch: async (path, options) => {
      assert.ok(!options.method)
      if (path.includes('/video-transcript?')) return Response.json({ transcript: null })
      assert.ok(path.endsWith('/speech/status'))
      return Response.json({ provider: 'deepseek', ready: true, videoChunkSeconds: 110 })
    },
  })
  vm.runInContext(fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8'), context)
  const speech = vm.runInContext('localSpeech', context)
  let received
  assert.equal(await speech.videoText(42, url, 'video_BVtest', {
    confirmCloud(duration) { received = duration; return false },
  }), null)
  assert.equal(received, 3601)
})
