import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../video-source.js', import.meta.url), 'utf8')
const nav = { code: 0, data: { wbi_img: {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } }

function view(duration) {
  return { code: 0, data: { bvid: 'BVfallback', title: '无字幕视频', owner: { name: 'UP 主' },
    pic: 'http://example.test/pic.jpg', desc: '简介', duration,
    pages: [{ cid: 42, page: 1, part: 'P1', duration }] } }
}

function load(respond) {
  let listener
  const context = {
    location: { hostname: 'www.bilibili.com', href: 'https://www.bilibili.com/' },
    window: { CoReadVideoUrl: { parse: () => null } },
    document: { getElementById: () => null },
    chrome: { runtime: { onMessage: { addListener: fn => { listener = fn } } } },
    console: { info() {}, warn() {}, table() {} }, setInterval() {}, setTimeout, URL, URLSearchParams,
    fetch: async url => ({ ok: true, json: async () => respond(String(url)) }),
  }
  vm.runInNewContext(source, context)
  return message => new Promise(resolve => listener(message, {}, resolve))
}

test('B 站字幕不可用时返回可转写信息，并优先返回 AAC 高码率音轨', async () => {
  const routes = url => {
    if (url.includes('/x/web-interface/nav')) return nav
    if (url.includes('/x/web-interface/view')) return view(30)
    if (url.includes('/x/player/wbi/v2')) return { code: 0, data: { bvid: 'BVfallback', cid: 42, login_mid: 123,
      subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '' }] } } }
    if (url.includes('/x/player/wbi/playurl')) return { code: 0, data: { dash: { duration: 30, audio: [
      { id: 30216, baseUrl: 'https://low.edge.mountaintoys.cn:8082/low.m4s',
        backupUrl: ['https://backup.edge.mountaintoys.cn/low.m4s'], codecs: 'mp4a.40.2', bandwidth: 44000 },
      { id: 30280, baseUrl: 'https://high.edge.mountaintoys.cn:8082/high.m4s',
        backupUrl: ['https://upos-sz-mirrorcoso1.bilivideo.com/high.m4s'], codecs: 'mp4a.40.2', bandwidth: 200000 },
      { id: 30250, baseUrl: 'https://dolby.edge.mountaintoys.cn/dolby.m4s',
        backupUrl: [], codecs: 'ec-3', bandwidth: 999999 },
    ] } } }
    throw Error('未预期请求：' + url)
  }
  const call = load(routes)
  const transcript = await call({ action: 'coreadVideoTranscript', video: { bvid: 'BVfallback', p: 1 } })
  assert.equal(transcript.ok, false)
  assert.equal(transcript.fallback, true)
  assert.equal(transcript.code, 'generating')
  assert.equal(transcript.title, '无字幕视频')
  assert.equal(transcript.owner, 'UP 主')
  assert.equal(transcript.cover, 'https://example.test/pic.jpg')
  assert.equal(transcript.duration, 30)

  const audio = await call({ action: 'coreadVideoAudio', video: { bvid: 'BVfallback', p: 1 } })
  assert.equal(audio.ok, true, audio.error)
  assert.equal(audio.codec, 'mp4a.40.2')
  assert.equal(audio.bandwidth, 200000)
  assert.deepEqual(Array.from(audio.addresses, url => new URL(url).hostname), [
    'high.edge.mountaintoys.cn', 'upos-sz-mirrorcoso1.bilivideo.com',
    'low.edge.mountaintoys.cn', 'backup.edge.mountaintoys.cn',
    'dolby.edge.mountaintoys.cn',
  ])
})

test('B 站无字幕且超过 30 分钟时直接说明无法转写，不把卡片做成可转写入口', async () => {
  const call = load(url => {
    if (url.includes('/x/web-interface/nav')) return nav
    if (url.includes('/x/web-interface/view')) return view(1801)
    if (url.includes('/x/player/wbi/v2')) return { code: 0, data: { bvid: 'BVfallback', cid: 42, login_mid: 0,
      subtitle: { subtitles: [] } } }
    throw Error('未预期请求：' + url)
  })
  const result = await call({ action: 'coreadVideoTranscript', video: { bvid: 'BVfallback', p: 1 } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'too-long')
  assert.match(result.error, /超过 30 分钟/)
})

test('B 站播放接口没有音轨时如实报错', async () => {
  const call = load(url => {
    if (url.includes('/x/web-interface/nav')) return nav
    if (url.includes('/x/web-interface/view')) return view(30)
    if (url.includes('/x/player/wbi/playurl')) return { code: 0, data: { dash: { duration: 30, audio: [] } } }
    throw Error('未预期请求：' + url)
  })
  const result = await call({ action: 'coreadVideoAudio', video: { bvid: 'BVfallback', p: 1 } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'no-audio')
})
