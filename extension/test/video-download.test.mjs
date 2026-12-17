import test from 'node:test'
import assert from 'node:assert/strict'
import { installVideoDownload } from '../video-download.js'

test('手动和后台下载共用来源规则，抖音和 B 站互不覆盖，网页不能触发设置', async () => {
  const previous = globalThis.chrome
  let listener, updates = 0, failure = true
  const rules = new Map()
  globalThis.chrome = {
    runtime: { id: 'test', getURL: file => 'chrome-extension://test/' + file,
      onMessage: { addListener: fn => { listener = fn } } },
    declarativeNetRequest: { updateSessionRules: async request => {
      const rule = request.addRules[0]
      updates++
      if (failure) throw Error('临时错误')
      assert.deepEqual(request.removeRuleIds, [rule.id])
      assert.deepEqual(rule.condition.initiatorDomains, ['test'])
      assert.deepEqual(rule.condition.resourceTypes, ['xmlhttprequest'])
      assert.deepEqual(rule.action.requestHeaders,
        [{ header: 'Referer', operation: 'set', value: rule.id === 1724001 ? 'https://www.douyin.com/' : 'https://www.bilibili.com/' }])
      assert.ok(rule.condition.requestDomains.includes(rule.id === 1724001 ? 'douyinvod.com' : 'bilivideo.com'))
      assert.ok(rule.condition.requestDomains.includes(rule.id === 1724001 ? 'douyinpic.com' : 'akamaized.net'))
      rules.set(rule.id, rule)
    } },
  }
  try {
    installVideoDownload()
    const message = site => ({ action: 'coreadPrepareVideoDownload', site })
    assert.equal(listener(message('douyin'), { tab: { id: 1 }, url: 'https://www.douyin.com/' }, () => {}), undefined)
    assert.equal(updates, 0)
    const request = (file, site) => new Promise(resolve =>
      listener(message(site), { url: chrome.runtime.getURL(file) }, resolve))
    assert.equal((await request('sidebar.html', 'douyin')).ok, false)
    failure = false
    const results = await Promise.all([
      request('sidebar.html', 'douyin'),
      request('speech-background.html', 'bilibili'),
      request('sidebar.html', 'bilibili'),
    ])
    assert.ok(results.every(result => result.ok))
    assert.equal(updates, 3, '失败重试一次，B 站两条并发请求共用一次规则写入')
    assert.deepEqual([...rules.keys()].sort(), [1724001, 1724002])
    assert.equal((await request('sidebar.html', 'xiaohongshu')).ok, false)
    assert.equal(updates, 3)
  } finally { globalThis.chrome = previous }
})
