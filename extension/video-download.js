// 来源信息由 Chrome 网络规则设置。规则仅匹配本扩展发往视频媒体站的下载请求：
// 抖音（口播音轨）和 B 站（无字幕时的独立音轨）各用一条规则，互不覆盖。
const RULES = {
  douyin: {
    id: 1724001,
    requestDomains: ['douyinvod.com', 'douyinstatic.com', 'douyinpic.com'],
    referer: 'https://www.douyin.com/',
  },
  bilibili: {
    id: 1724002,
    requestDomains: ['bilivideo.com', 'bilivideo.cn', 'akamaized.net'],
    referer: 'https://www.bilibili.com/',
  },
}

export function installVideoDownload() {
  const ready = new Map()
  function prepare(site) {
    const rule = RULES[site]
    if (!rule) return Promise.reject(Error('不支持的视频下载来源'))
    if (ready.has(site)) return ready.get(site)
    const pending = chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [rule.id],
      addRules: [{
        id: rule.id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [
          { header: 'Referer', operation: 'set', value: rule.referer },
        ] },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          requestDomains: rule.requestDomains,
          resourceTypes: ['xmlhttprequest'],
          regexFilter: '^https://',
        },
      }],
    }).catch(error => { ready.delete(site); throw error })
    ready.set(site, pending)
    return pending
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.action !== 'coreadPrepareVideoDownload' || sender.tab ||
      ![chrome.runtime.getURL('sidebar.html'), chrome.runtime.getURL('speech-background.html')].includes(sender.url)) return
    prepare(message.site).then(() => respond({ ok: true }), error => respond({ ok: false, error: error.message }))
    return true
  })
}
