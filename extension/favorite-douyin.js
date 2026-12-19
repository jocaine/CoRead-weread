import { ocrNoteImages } from './note-ocr.js'
import { transcribeOffscreen } from './offscreen-transcribe.js'

const profile = 'https://www.douyin.com/user/self'

/** 描述里真正算内容的字符数：抖音常带一串 #话题，标签不能算"已有正文"。 */
function meaningfulChars(value) {
  return (String(value || '').replace(/#[^\s#]+/g, ' ').match(/[\p{L}\p{N}]/gu) || []).length
}

/** 错误对象带上 risk 标记：后台看到它就把该平台的自动检查暂停，等人处理。 */
function riskError(message, code = '') {
  const error = Error(message)
  error.risk = true
  if (code) error.code = String(code)
  return error
}

/**
 * 页面被抖音踢到登录/验证页，或收藏页被踢回首页（通常就是登录态失效）时，
 * 返回要告诉用户的原因；返回 null 表示只是普通跳转/还没加载完。
 */
export function douyinPageRisk(pageUrl, targetUrl) {
  let page, target
  try { page = new URL(pageUrl); target = new URL(targetUrl) } catch { return null }
  if (!/(^|\.)douyin\.com$/i.test(page.hostname)) return null
  if (/^(verify|passport)\./i.test(page.hostname) || /^\/(?:login|passport|verify)(?:\/|$)/i.test(page.pathname)) {
    return { message: '抖音要求登录或安全验证，请处理后点「立即检查」', code: '' }
  }
  if (/^\/user\/self(?:\/|$)/.test(target.pathname) && page.pathname === '/') {
    return { message: '抖音登录已失效，请重新登录后点「立即检查」', code: '' }
  }
  return null
}

// 只操作本次任务创建的后台页。用户接手或跳离后立即停止。
async function withPage(url, func, args, timeoutMessage = '抖音页面未能加载，请确认已登录', timeoutMs = 20000) {
  const tab = await chrome.tabs.create({ url, active: false })
  let taken = false
  const onActive = info => { if (info.tabId === tab.id) taken = true }
  chrome.tabs.onActivated.addListener(onActive)
  const matches = page => page?.url?.split(/[?#]/)[0] === url.split('?')[0] && !page.active && !taken
  try {
    if (!url.startsWith(profile)) await chrome.tabs.update(tab.id, { muted: true })
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      const page = await chrome.tabs.get(tab.id)
      if (page.active || taken) throw Error('检查页面已被接管，请重试')
      const risk = douyinPageRisk(page.url, url)
      if (risk) throw riskError(risk.message, risk.code)
      if (matches(page) && page.status === 'complete') {
        const [entry] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args })
        if (entry?.result?.error) {
          if (entry.result.risk) throw riskError(entry.result.error, entry.result.code)
          throw Error(entry.result.error)
        }
        if (entry?.result) return entry.result
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw Error(timeoutMessage)
  } finally {
    const page = await chrome.tabs.get(tab.id).catch(() => null)
    chrome.tabs.onActivated.removeListener(onActive)
    if (matches(page) && !page.pendingUrl) await chrome.tabs.remove(tab.id).catch(() => {})
  }
}

export async function collectVideos(name) {
  const tab = document.getElementById('semiTabfavorite_collection')
  if (!tab) {
    const dialog = document.querySelectorAll('[id="douyin_login_comp_flat_panel"]')[0]
    if (dialog && dialog.getClientRects().length && /扫码登录/.test(dialog.textContent || '')) {
      return { error: '抖音登录已失效，请重新登录后点「立即检查」', risk: true }
    }
    return null
  }
  const wait = () => new Promise(resolve => setTimeout(resolve, 500))
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
  const all = name === '全部收藏'
  const sub = all ? 'video' : 'favorite_folder'
  const subTab = document.getElementById('semiTab' + sub)
  const folderName = name.trim()
  // 收藏夹列表和视频列表被 React 渲染到分栏之外（分栏自身是空壳），只能按页面里的
  // data-e2e="scroll-list" 找当前可见的列表；不能从 semiTabPanel… 里向下查。
  const scrollLists = () => [...document.querySelectorAll('[data-e2e="scroll-list"]')].filter(visible)
  // 收藏夹里视频和图文混排：视频链接是 /video/<id>，图文链接是 /note/<id>。
  const isContentLink = link => link.closest('li') && visible(link) &&
    link.origin === location.origin && /^\/(?:video|note)\/\d{15,25}\/?$/.test(link.pathname)
  const contentLinks = root => [...root.querySelectorAll('a[href]')].filter(isContentLink)
  const contentList = () => scrollLists().find(root => contentLinks(root).length) || null
  const emptyVideoText = () => /暂无收藏|还没有收藏|暂无作品|暂无内容/.test(document.body.innerText)
  function folderLabels() {
    const labels = []
    for (const root of scrollLists()) {
      for (const el of root.querySelectorAll('p,span,div,a,h3')) {
        if (!visible(el) || el.textContent.trim() !== folderName) continue
        if ([...el.children].some(child => child.textContent.trim() === folderName)) continue
        labels.push(el)
      }
    }
    return labels
  }
  let opened = false
  for (let n = 0; n < 20; n++) {
    await wait()
    if (!document.hidden) return { error: '收藏页已切到前台，请重试' }
    if (tab.getAttribute('aria-selected') !== 'true') {
      if (n === 2) tab.click()
      continue
    }
    if (subTab && subTab.getAttribute('aria-selected') !== 'true') {
      if (n === 3) subTab.click()
      continue
    }
    if (!all && !opened) {
      const labels = folderLabels()
      const folders = new Set(labels.map(el => el.closest('li')).filter(Boolean))
      if (folders.size > 1) return { error: '有多个同名收藏夹，请先改为不同名称' }
      if (folders.size === 1) {
        // 点收藏夹名字本身，点击会冒泡到卡片；只点 li 时，挂在名字上的处理函数收不到。
        labels.find(el => el.closest('li')).click()
        opened = true
      }
      if (!folders.size && n >= 3 && document.body.innerText.includes('暂无收藏夹')) {
        return { error: '抖音暂无收藏夹，可填写「全部收藏」绑定收藏的作品' }
      }
      continue
    }
    const root = contentList()
    if (!root) {
      if (n >= 3 && emptyVideoText()) return { title: name, items: [], complete: true, ordered: true }
      continue
    }
    const items = new Map()
    let stable = 0
    for (let step = 0; step < 60; step++) {
      if (!document.hidden) return { error: '收藏页已切到前台，请重试' }
      const list = contentList()
      if (!list) break
      const before = items.size
      let last
      for (const link of list.querySelectorAll('a[href]')) {
        if (!isContentLink(link)) continue
        const match = link.pathname.match(/^\/(video|note)\/(\d{15,25})\/?$/)
        if (!match) continue
        const kind = match[1] === 'note' ? 'note' : 'video'
        const id = match[2]
        const image = link.querySelector('img')
        items.set(id, { id, kind, url: location.origin + '/' + kind + '/' + id,
          title: (image?.alt || link.title || link.innerText || (kind === 'note' ? '抖音图文' : '抖音视频')).trim().slice(0, 200),
          cover: image?.currentSrc || '' })
        last = link
      }
      if (!last) break
      stable = before === items.size ? stable + 1 : 0
      if (stable >= 3) {
        // 短时间没加载出更多作品，可能只是网络慢。只有页面确实显示到末尾才确认清单读全。
        const complete = /(?:^|\n)\s*(?:暂无更多|没有更多了?|已经到底了?|已显示全部)[。！!…~～]*\s*(?:\n|$)/.test(list.innerText || '')
        return { title: name, items: [...items.values()], complete, ordered: complete }
      }
      last.scrollIntoView({ block: 'end' })
      await wait()
    }
    if (items.size) return { error: '收藏夹过大，请绑定较小的专用收藏夹' }
    if (emptyVideoText()) return { title: name, items: [], complete: true, ordered: true }
  }
  return { error: opened ? '没有读到抖音收藏里的作品' : '找不到这个抖音收藏夹，请核对完整名称' }
}

export function listDouyinFavorite(target) {
  const sub = target.id === '全部收藏' ? 'video' : 'favorite_folder'
  return withPage(profile + '?showSubTab=' + sub + '&showTab=favorite_collection', collectVideos, [target.id])
}

async function pageMedia(id, kind) {
  const path = '/' + (kind === 'note' ? 'note' : 'video') + '/' + id
  if (location.pathname !== path) return null
  const media = await window.CoReadDouyinMedia?.request(id)
  if (location.pathname !== path) return null
  if (media) {
    // 扩展更新前已打开的页面里可能是旧版页面桥，旧版不会收集图文，无法拿来读图。
    if (kind === 'note' && media.kind !== 'note') return { error: '这条链接没有返回图文内容，请刷新图文页后重试' }
    if (kind === 'video' && media.kind && media.kind !== 'video') return { error: '这条链接打开的是图文，不是视频' }
    if (kind === 'video' && media.duration > 1800) return { error: '这个视频超过 30 分钟' }
    return media
  }
  if (kind === 'note') return null
  const video = [...document.querySelectorAll('video')].find(el => el.readyState && el.getClientRects().length)
  if (!video) return null
  if (video.duration > 1800) return { error: '这个视频超过 30 分钟' }
  const address = [video.currentSrc, video.src, ...[...video.querySelectorAll('source')].map(el => el.src)]
    .find(url => url.startsWith('https://'))
  if (!address) return null
  return { address, duration: video.duration, title: document.querySelector('h1')?.textContent || document.title }
}

export function readDouyinMedia(id) {
  if (typeof id !== 'string' || !/^\d{15,25}$/.test(id)) throw Error('抖音视频编号无效')
  return withPage('https://www.douyin.com/video/' + id, pageMedia, [id, 'video'],
    '独立视频页未能加载完成，或未提供可下载的媒体地址。')
}

/** 打开独立图文页，只取原始图文数据（描述、图片地址、封面、作者），不在这里识别图片。 */
export function readDouyinNotePage(id) {
  if (typeof id !== 'string' || !/^\d{15,25}$/.test(id)) throw Error('抖音图文编号无效')
  return withPage('https://www.douyin.com/note/' + id, pageMedia, [id, 'note'],
    '独立图文页未能加载完成，或未取到图文正文。', 30000)
}

/**
 * 读一条抖音图文。描述里有足够文字时直接读描述；描述只是一句标题/话题时，
 * 用视觉模型把图片里的文字识别出来拼在描述后面（和图文笔记同一口径）。
 * @param {{id:string,title?:string,cover?:string}} job
 * @param {Function} [ocr] 测试注入用，正常调用不要传。
 */
export async function readDouyinNote(job, ocr = ocrNoteImages) {
  if (!/^\d{15,25}$/.test(String(job?.id || ''))) throw Error('抖音图文编号无效')
  const media = await readDouyinNotePage(job.id)
  if (media?.error) throw Error(media.error)
  if (!media || media.kind !== 'note') throw Error('这条链接没有返回图文内容')
  const desc = String(media.text || '').trim()
  const images = Array.isArray(media.images) ? media.images.filter(url => /^https:\/\//.test(url)) : []
  if (!desc && !images.length) throw Error('这条图文没有可读的正文，也没有取到图片')
  const ocrImages = images.length && meaningfulChars(desc) < 60
  let text = desc
  if (ocrImages) {
    const result = await ocr(images)
    if (!result?.ok) throw Error(result?.error || '图片文字识别失败')
    // 有图没识别成功时不拿剩下的几张冒充整条图文（和侧栏 / 小红书收藏同口径）。
    const failed = Array.isArray(result.images) ? result.images.filter(image => !image.ok) : []
    if (failed.length) {
      throw Error('有 ' + failed.length + ' 张图片没识别成功（'
        + failed.map(image => '第 ' + image.index + ' 张：' + image.error).join('；')
        + '），已停止本次代读，稍后重试')
    }
    text = [desc, String(result.text || '').trim()].filter(Boolean).join('\n\n')
    if (!text) throw Error('图片里没有识别出文字（可能不是文字图）')
  }
  return {
    kind: 'note',
    title: media.title || job.title || '抖音图文',
    text,
    chars: text.length,
    cover: media.cover || job.cover || images[0] || '',
    owner: media.owner || '',
    images,
    textSource: ocrImages ? 'image-ocr' : 'description',
    noteUrl: 'https://www.douyin.com/note/' + job.id,
  }
}

export async function readDouyinFavorite(job) {
  if (!/^\d{15,25}$/.test(job.id)) throw Error('抖音视频编号无效')
  if (job.kind === 'note') return readDouyinNote(job)
  const key = 'video_dy_' + job.id
  const response = await fetch('http://127.0.0.1:7239/video-transcript?key=' + key)
  const saved = await response.json().catch(() => null)
  if (!response.ok || !saved || !Object.hasOwn(saved, 'transcript')) throw Error('请重启 CoRead 主程序，以启用视频字幕缓存')
  if (saved.transcript?.text) return { ...saved.transcript, title: saved.transcript.title || job.title, cover: job.cover }
  const media = await readDouyinMedia(job.id)
  const result = await transcribeOffscreen(media, key, '抖音视频转写失败')
  return { text: result.text, segments: result.segments, title: media.title || job.title, duration: media.duration,
    cover: media.cover || job.cover }
}
