import './video-url.js'
import { ocrNoteImages } from './note-ocr.js'
const { xhsId } = globalThis.CoReadVideoUrl
const ORIGIN = 'https://www.xiaohongshu.com'
const BOARD_PATH = /^\/board\/([a-z0-9_-]{1,80})\/?$/i
const NOTE_ID_RE = /^[0-9a-f]{24}$/i

function siteUrl(value) {
  try {
    const url = new URL(value)
    if (url.origin === ORIGIN && !url.username && !url.password) return url
  } catch {}
  return null
}

const RISK_TEXT = /安全限制|异常访问|请登录|需要登录|重新登录|登录失效|未登录|访问受限|安全验证|无权访问|无权限查看|当前内容无法展示/

/** 错误对象带上 risk 标记：后台看到它就把该平台的自动检查暂停，等人处理。 */
function riskError(message, code = '') {
  const error = Error(message)
  error.risk = true
  if (code) error.code = String(code)
  return error
}

/**
 * 小红书把页面跳到安全限制/登录页时，从地址里读出平台给的原因（error_code / error_msg）。
 * 返回 null 表示这个地址不是平台拦截页——比如 /404 只是因为链接签名不对，不算账号风控。
 */
export function xhsUrlRisk(value) {
  let url
  try { url = new URL(value) } catch { return null }
  if (!/(^|\.)xiaohongshu\.com$/i.test(url.hostname) || url.username || url.password) return null
  const code = url.searchParams.get('error_code') || ''
  const detail = url.searchParams.get('error_msg') || ''
  if (/^website-login\./i.test(url.hostname) || /^\/website-login(?:\/error)?\/?$/i.test(url.pathname)) {
    return {
      message: `小红书安全限制${code ? '（error_code=' + code + '）' : ''}${detail ? '：' + detail : ''}`,
      code,
    }
  }
  if (/^(passport|login|account)\./i.test(url.hostname) || /^\/(?:website-)?login(?:\/|$)/i.test(url.pathname)) {
    return { message: '小红书需要重新登录', code }
  }
  return null
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function parseXhsBoard(value) {
  const url = siteUrl(String(value || '').trim())
  const id = url?.pathname.match(BOARD_PATH)?.[1]
  if (!id) return null
  url.hash = ''
  return { id, url: url.href }
}

/**
 * 小红书的笔记页只认带分享签名的地址：裸 /explore/<id> 会被 302 到 /404/sec_…（error_code=300031），
 * 登录与否都一样。签名（xsec_token）从专辑页的页面状态里来（见 favorite-xhs-page.js）；
 * 拼法用 /discovery/item/ + source=webshare + xsec_source=pc_share（实测少了 xsec_source 也打不开）。
 */
export function xhsNoteUrl(noteId, token) {
  const id = String(noteId || '').toLowerCase()
  if (!NOTE_ID_RE.test(id) || !token) return ''
  const url = new URL('/discovery/item/' + id, ORIGIN)
  url.searchParams.set('source', 'webshare')
  url.searchParams.set('xhsshare', 'pc_web')
  url.searchParams.set('xsec_token', token)
  url.searchParams.set('xsec_source', 'pc_share')
  return url.href
}

/** 地址本身已经是「带签名的笔记页」就原样返回，否则空串。 */
function signedNoteUrl(value, noteId) {
  const url = siteUrl(value)
  if (!url || xhsId(url) !== noteId) return ''
  return url.searchParams.get('xsec_token') ? url.href : ''
}

async function waitComplete(tabId, timeout = 15000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    const page = await chrome.tabs.get(tabId).catch(() => null)
    if (!page) return false
    if (page.status === 'complete') return true
    await sleep(300)
  }
  return false
}

async function withXhsPage(url, message) {
  const tab = await chrome.tabs.create({ url, active: false })
  try {
    const until = Date.now() + 15000
    while (Date.now() < until) {
      const page = await chrome.tabs.get(tab.id)
      if (page.status === 'complete') {
        const actual = siteUrl(page.url)
        const target = new URL(url)
        const same = message.action === 'coreadXhsFavoritePage'
          ? parseXhsBoard(actual)?.id === parseXhsBoard(target)?.id
          : xhsId(actual) === xhsId(target)
        if (!actual || !same) {
          // 先看是不是被平台拦到了“安全限制”或登录页：这类错误要停掉自动检查。
          const risk = xhsUrlRisk(page.url)
          if (risk) throw riskError(risk.message, risk.code)
          throw Error('小红书未能打开目标页面，请确认已登录且能在网页版打开该链接')
        }
        const result = await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => null)
        if (result && !result.loading) {
          if (!result.ok) {
            const text = result.error || '小红书页面读取失败'
            // 页面自己报“请登录/访问受限/安全验证”时也停自动检查；其余失败照常下一轮再试。
            if (RISK_TEXT.test(text)) throw riskError(text)
            throw Error(text)
          }
          return result
        }
      }
      await sleep(500)
    }
    throw Error('小红书页面未能加载，请检查登录和网络后点「立即检查」')
  } finally { await chrome.tabs.remove(tab.id).catch(() => {}) }
}

export async function listXhsFavorite(board) {
  const result = await withXhsPage(board.url, { action: 'coreadXhsFavoritePage', boardId: board.id })
  const items = new Map()
  if (!Array.isArray(result.items)) throw Error('小红书专辑列表返回异常')
  for (const item of result.items) {
    const id = xhsId(item.url) || (NOTE_ID_RE.test(String(item.id || '')) ? String(item.id).toLowerCase() : '')
    if (!id) continue
    const url = siteUrl(item.url)
    if (url) url.hash = ''
    items.set(id, {
      id,
      url: xhsNoteUrl(id, item.token) || url?.href || '',
      // 有签名就带上；没有就不写这个键，后台刷新时会保留之前拿到的 token
      ...(item.token ? { token: item.token } : {}),
      title: item.title || '小红书笔记',
      cover: item.cover || '',
    })
  }
  if (result.items.length && !items.size) throw Error('专辑里的笔记链接无法识别')
  const complete = result.complete === true && items.size === result.items.length
  return { title: result.title || '小红书专辑', items: [...items.values()], complete, ordered: complete && result.ordered === true }
}

/**
 * 最后兜底：在专辑页里模拟点开这张卡片，让小红书自己把带签名的地址拼出来（地址栏里能看到），
 * 再把地址拿回来。只在页面状态里没有 token、或签名地址打不开时才走这一步。
 */
async function captureNoteUrl(board, noteId) {
  const opened = []
  const known = new Set(((await chrome.tabs.query({ url: ORIGIN + '/*' }).catch(() => [])) || []).map(t => t.id))
  const tab = await chrome.tabs.create({ url: board.url, active: false })
  known.add(tab.id)
  try {
    if (!await waitComplete(tab.id)) throw Error('专辑页面未能加载，请检查登录和网络后点「立即检查」')
    const until = Date.now() + 12000
    let clicked = false
    while (Date.now() < until) {
      if (!clicked) {
        const sent = await chrome.tabs.sendMessage(tab.id, { action: 'coreadXhsOpenNote', boardId: board.id, noteId },
          { frameId: 0 }).catch(() => null)
        if (sent?.ok) clicked = true
      }
      const page = await chrome.tabs.get(tab.id).catch(() => null)
      const blocked = xhsUrlRisk(page?.url)
      if (blocked) throw riskError(blocked.message, blocked.code)
      const same = page && signedNoteUrl(page.url, noteId)
      if (same) return same
      const fresh = ((await chrome.tabs.query({ url: ORIGIN + '/*' }).catch(() => [])) || [])
        .find(t => !known.has(t.id) && signedNoteUrl(t.url, noteId))
      if (fresh) { opened.push(fresh.id); return fresh.url }
      await sleep(400)
    }
    throw Error('点开笔记后没拿到带签名的地址，请手动打开这条笔记后用「代读这条笔记」')
  } finally {
    for (const id of opened) await chrome.tabs.remove(id).catch(() => {})
    await chrome.tabs.remove(tab.id).catch(() => {})
  }
}

/**
 * 读一条小红书笔记的内容。地址按可信度依次尝试：
 *   1. 上次点卡片拿到的签名地址（job.noteUrl，缓存）；
 *   2. 用专辑列表里的 token 现拼的签名地址；
 *   3. 列表里原样的地址（没有 token 时，理论上多数笔记也能开，实际被拦就继续下一步）；
 *   4. 在专辑页里点开卡片，让页面自己生成签名地址。
 * 成功后把实际用的地址回传（noteUrl），供后台缓存。
 */
export async function readXhsFavoriteNote(job, board) {
  if (!job?.id) throw Error('小红书笔记信息不完整')
  const tried = new Set()
  let lastError = null
  // 同一次读取里可能因为换地址重开几次笔记页；图片 OCR 只做一次，别让用户为同一组图重复付费
  let ocrPromise = null
  const ocrOnce = images => {
    if (!ocrPromise) ocrPromise = ocrNoteImages(images)
    return ocrPromise
  }
  const attempt = async url => {
    if (!url || tried.has(url)) return null
    tried.add(url)
    try {
      const result = await withXhsPage(url, { action: 'coreadXhsNote', background: true })
      // 正文画在图片里的图文笔记（描述很短或为空、又有图）：交给视觉模型识别成文字，
      // 再把描述与识别结果拼成正文（描述是作者自己写的，优先保留）。
      if (result.kind === 'note' && result.needsImageText && Array.isArray(result.images) && result.images.length) {
        const ocr = await ocrOnce(result.images)
        if (!ocr.ok) throw Error(ocr.error || '图片文字识别失败')
        // 有图没识别成功时不能拿剩下的几张冒充整条笔记（2026-12-19 实报：16 张图只读出
        // 第一张就提交了代读）。停下来报出失败的是哪几张，等下一次检查重试。
        const failed = Array.isArray(ocr.images) ? ocr.images.filter(image => !image.ok) : []
        if (failed.length) {
          throw Error('有 ' + failed.length + ' 张图片没识别成功（'
            + failed.map(image => '第 ' + image.index + ' 张：' + image.error).join('；')
            + '），已停止本次代读，稍后重试')
        }
        const desc = String(result.text || '').trim()
        result.text = [desc, ocr.text].filter(Boolean).join('\n\n')
        result.chars = result.text.length
        result.ocrImages = ocr.images
        result.textSource = 'image-ocr'
      }
      if (result.noteId !== job.id || !result.text?.trim() || !['note', 'video'].includes(result.kind)) {
        throw Error('小红书笔记内容未能确认，请稍后重试')
      }
      return { ...result, noteUrl: url }
    } catch (e) {
      lastError = e
      // 被平台拦到安全限制/登录页：立刻停，不再换地址继续打开页面。
      if (e && e.risk) throw e
      return null
    }
  }
  for (const url of [job.noteUrl, xhsNoteUrl(job.id, job.token), job.url]) {
    const result = await attempt(url)
    if (result) return result
  }
  if (board?.url) {
    let captured = ''
    try { captured = await captureNoteUrl(board, job.id) } catch (e) {
      lastError = e
      if (e && e.risk) throw e
    }
    const result = captured ? await attempt(captured) : null
    if (result) return result
  }
  throw lastError || Error('这条笔记没有可用的打开地址，请手动打开后用「代读这条笔记」')
}
