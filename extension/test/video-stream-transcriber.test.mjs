import test from 'node:test'
import assert from 'node:assert/strict'
import { collectAudio } from '../video-stream-transcriber.js'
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
