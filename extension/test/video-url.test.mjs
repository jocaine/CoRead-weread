import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../video-url.js', import.meta.url), 'utf8')
const sandbox = { window: {}, URL }
vm.runInNewContext(source, sandbox)
const { parse, isVideoUrl } = sandbox.window.CoReadVideoUrl

test('普通视频页：pathname 里的 BV，分 P 来自 p 参数', () => {
  const v = parse('https://www.bilibili.com/video/BV1qXknz1ExJ?p=3')
  assert.equal(v.site, 'bilibili')
  assert.equal(v.bvid, 'BV1qXknz1ExJ')
  assert.equal(v.p, 3)
})

test('稍后再看连播页：bvid 只在查询串里（2026-12 用户实报的那条地址）', () => {
  const url = 'https://www.bilibili.com/list/watchlater/?bvid=BV1qXknz1ExJ&oid=117726043440454'
    + '&watchlater_cfg=%7B%22viewed%22%3A0,%22key%22%3A%22%22,%22asc%22%3Afalse%7D'
    + '&spm_id_from=333.881.0.0&vd_source=5516011ecd6c7a9ccd8d151ed4b04ebd'
  const v = parse(url)
  assert.equal(v.site, 'bilibili')
  assert.equal(v.bvid, 'BV1qXknz1ExJ')
  assert.equal(v.p, 1)
})

test('连播页两种写法都认：带与不带末尾斜杠', () => {
  assert.equal(parse('https://www.bilibili.com/list/watchlater?bvid=BV1qXknz1ExJ').bvid, 'BV1qXknz1ExJ')
  assert.equal(parse('https://www.bilibili.com/list/watchlater/?bvid=BV1qXknz1ExJ').bvid, 'BV1qXknz1ExJ')
})

test('收藏夹连播页同样认', () => {
  assert.equal(parse('https://www.bilibili.com/list/ml1234567890?bvid=BV1qXknz1ExJ&oid=1').bvid, 'BV1qXknz1ExJ')
})

test('旧版 medialist/play 连播页同样认', () => {
  assert.equal(parse('https://www.bilibili.com/medialist/play/ml42?bvid=BV1qXknz1ExJ').bvid, 'BV1qXknz1ExJ')
})

test('连播页没带 bvid 时不猜（空列表/旧地址）', () => {
  assert.equal(parse('https://www.bilibili.com/list/watchlater/'), null)
  assert.equal(parse('https://www.bilibili.com/list/watchlater/#/list'), null)
})

test('bvid 形状不对不认', () => {
  assert.equal(parse('https://www.bilibili.com/list/watchlater/?bvid=123'), null)
  assert.equal(parse('https://www.bilibili.com/list/watchlater/?bvid=BV'), null)
})

test('非视频页不认（不能拿任意页面的 bvid 参数硬凑）', () => {
  assert.equal(parse('https://www.bilibili.com/'), null)
  assert.equal(parse('https://www.bilibili.com/read/cv123'), null)
  assert.equal(parse('https://www.bilibili.com/v/popular/all?bvid=BV1qXknz1ExJ'), null)
})

test('别的站点不认（小红书有自己的规则；扩展不注入 m 站）', () => {
  assert.equal(parse('https://www.xiaohongshu.com/explore/0123456789abcdef01234567'), null)
  assert.equal(parse('https://m.bilibili.com/video/BV1qXknz1ExJ'), null)
  assert.equal(parse(''), null)
})

test('p 非法时回落 1', () => {
  assert.equal(parse('https://www.bilibili.com/video/BV1qXknz1ExJ?p=abc').p, 1)
  assert.equal(parse('https://www.bilibili.com/video/BV1qXknz1ExJ?p=0').p, 1)
})

test('isVideoUrl 与 parse 一致', () => {
  assert.equal(isVideoUrl('https://www.bilibili.com/list/watchlater/?bvid=BV1qXknz1ExJ'), true)
  assert.equal(isVideoUrl('https://www.bilibili.com/'), false)
})

test('装配：用到它的内容脚本与侧栏都必须先加载这份规则', () => {
  // 这条规则本身写对了、但 manifest/sidebar.html 漏加载，症状与「没修」完全一样
  // （胶囊不出现、卡片不出现），所以把加载顺序也钉在测试里。
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'))
  for (const entry of manifest.content_scripts) {
    if (!entry.matches.some((m) => m.includes('bilibili.com'))) continue
    for (const consumer of ['video-source.js', 'source-mia.js']) {
      if (!entry.js.includes(consumer)) continue
      const helperAt = entry.js.indexOf('video-url.js')
      const consumerAt = entry.js.indexOf(consumer)
      assert.ok(helperAt >= 0, consumer + ' 所在的 content_scripts 没加载 video-url.js')
      assert.ok(helperAt < consumerAt, 'video-url.js 必须排在 ' + consumer + ' 之前')
    }
  }
  const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
  const helperAt = html.indexOf('src="video-url.js"')
  assert.ok(helperAt >= 0, 'sidebar.html 没加载 video-url.js')
  assert.ok(helperAt < html.indexOf('src="sidebar.js"'), 'video-url.js 必须排在 sidebar.js 之前')
})
