import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../video-url.js', import.meta.url), 'utf8')
const sandbox = { window: {}, URL }
vm.runInNewContext(source, sandbox)
const { parse, isVideoUrl, biliArticle } = sandbox.window.CoReadVideoUrl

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

test('B站图文地址：opus 与旧版 read/cv 都以整篇图文识别', () => {
  const opus = biliArticle('https://www.bilibili.com/opus/966723264948731941?from=search')
  assert.deepEqual({ ...opus }, { site: 'bilibili', kind: 'article', articleId: 'opus_966723264948731941',
    url: 'https://www.bilibili.com/opus/966723264948731941' })
  const cv = biliArticle('https://www.bilibili.com/read/cv30946284/?opus_fallback=1')
  assert.deepEqual({ ...cv }, { site: 'bilibili', kind: 'article', articleId: 'cv_30946284',
    url: 'https://www.bilibili.com/read/cv30946284' })
})

test('B站图文只认图文页，不把视频、动态页或别的站点当成图文', () => {
  for (const url of [
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'https://www.bilibili.com/read/cv',
    'https://www.bilibili.com/opus/abc',
    'https://m.bilibili.com/opus/123456',
    'https://www.bilibili.com.evil.com/opus/123456',
    'https://www.bilibili.com/space/123',
    '',
  ]) assert.equal(biliArticle(url), null, url)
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

test('抖音弹层优先于底下的视频，小红书搜索和个人页按笔记编号识别', () => {
  const { douyinId, douyinKind, xhsId } = sandbox.window.CoReadVideoUrl
  const id = '7520239167684250943'
  assert.equal(douyinId('https://www.douyin.com/jingxuan?modal_id=' + id), id)
  assert.equal(douyinId('https://www.douyin.com/video/7697619165984855396?modal_id=' + id), id)
  assert.equal(douyinId('https://example.com/?modal_id=' + id), '')
  assert.equal(douyinId('https://www.douyin.com/note/7704197667865267519'), '7704197667865267519')
  assert.equal(douyinKind('https://www.douyin.com/note/7704197667865267519'), 'note')
  assert.equal(douyinKind('https://www.douyin.com/video/7697619165984855396'), 'video')
  assert.equal(douyinKind('https://www.douyin.com/jingxuan?modal_id=' + id), '', '推荐流弹层看不出作品类型，不能猜')
  const note = 'a'.repeat(24)
  assert.equal(xhsId('https://www.xiaohongshu.com/board/' + 'b'.repeat(24) + '/' + note), note)
  assert.equal(xhsId('https://www.xiaohongshu.com/board/' + note), '')
  assert.equal(xhsId('https://www.xiaohongshu.com/search_result/' + note + '?x=1'), note)
  assert.equal(xhsId('https://www.xiaohongshu.com/user/profile/' + 'b'.repeat(24) + '/' + note), note)
  assert.equal(xhsId('https://www.xiaohongshu.com/user/profile/' + note), '')
})
