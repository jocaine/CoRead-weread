import test from 'node:test'
import assert from 'node:assert/strict'
import { publicReadingUrl, extractReadingPage, loadReadingUrl } from '../lib/reading-source.js'

test('B站完整正文从页面数据提取，不使用会截断长文章的desc', () => {
  const state = { modules: [{ module_type: 'MODULE_TYPE_CONTENT', module_content: { paragraphs: [
    { text: { nodes: [{ word: { words: '第一段包含转义："和}，不是脚本终点。' } }] } },
    { heading: { nodes: [{ word: { words: '第二部分' } }] } },
    { text: { nodes: [{ word: { words: '末尾正文。' } }] } },
  ] } }] }
  const html = `<title>文章 - 哔哩哔哩</title><script>window.__INITIAL_STATE__=${JSON.stringify(state)};(function(){})();</script>`
  const source = extractReadingPage(html, 'https://www.bilibili.com/opus/123')
  assert.match(source.text, /末尾正文/)
  assert.match(source.text, /"和}/)
  assert.equal(source.title, '文章')
  assert.throws(() => extractReadingPage('<title>验证码</title>', 'https://www.bilibili.com/opus/123'), /没有返回文章正文/)
})

test('普通网页只取明确的文章区域，实体正确还原，不执行脚本', () => {
  const source = extractReadingPage('<title>标题</title><nav>导航</nav><article><p>正文 &amp; 证据。</p><script>危险内容</script><p>末段。</p></article><footer>广告</footer>', 'https://example.com/a')
  assert.match(source.text, /正文 & 证据/)
  assert.doesNotMatch(source.text, /导航|危险内容|广告/)
  assert.throws(() => extractReadingPage('<div>找不到文章容器</div>', 'https://example.com/a'), /无法可靠识别/)
})

test('不能读内网、本机或凭证地址；重定向和DNS解析也检查', async () => {
  for (const u of ['http://127.0.0.1:3000/a', 'http://10.0.0.1', 'http://[::1]', 'https://localhost', 'file:///data', 'https://user:pass@example.com']) assert.throws(() => publicReadingUrl(u))
  let fetched = 0
  await assert.rejects(loadReadingUrl('https://example.com/a', { lookup: async () => [{ address: '127.0.0.1' }], fetchImpl: async () => { fetched++ } }), /内网/)
  assert.equal(fetched, 0)
  await assert.rejects(loadReadingUrl('https://example.com/a', {
    lookup: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1' } }),
  }), /内网/)
})
