/**
 * 小红书图文笔记的「图片文字识别」（OCR）。
 *
 * 为什么需要：小红书图文笔记的正文有两种存法——描述文字（`note.desc`）和图片。
 * 很多笔记 desc 是空的、干货全画在图片里；平台页面数据和接口里都没有任何图片文字
 * 字段（2026-12 查证：imageList 只有 url/宽高/livePhoto），所以只能把图交给视觉模型
 * 转成文字。行业里的同类工具（XHSOCR、xhsx、rednote-mind-mcp）全是这个做法。
 *
 * 怎么用：调用方拿到页面状态里的图片地址后调用 ocrNoteImages()，拿回拼好的正文。
 * 只做「图片 → 文字」；代读、分段、旧讨论检索都不在这里。
 *
 * 不做的事：不点页面、不读 cookie、不改页面数据；不发请求给小红书以外的域名（只取图床）。
 */
import { visionChat as defaultChat } from './translate-background.js'

/**
 * 图片 OCR 的提示词（照社区验证过的口径：先判"文字是不是这张图的主要信息"，
 * 非文字图返回空串；逐字转写、不总结不改写；不要任何前言后语）。
 * 空串是唯一的「跳过」信号——所以要求模型在没字时一个字符都别输出。
 */
export const NOTE_OCR_PROMPT = [
  '你在把一张小红书笔记图片里的可辨认文字转成纯文本，供后续阅读使用。',
  '规则：',
  '1. 逐字转写图片里所有清晰可辨的文字，包含标题、正文、图表标注和图片说明，按从上到下、从左到右的顺序保留换行；不要总结、改写、翻译、纠错。',
  '2. 不要因为图片同时包含照片、插画、背景或装饰，就跳过其中可辨认的文字。纯照片等确实没有可辨认正文文字时，才返回空内容；只有水印、logo、用户名、时间戳时也返回空内容。',
  '3. 不要输出任何前言、后语、解释或标题（例如"以下是图片中的文字"）。',
  '4. 不要用 Markdown 代码块包裹输出。',
].join('\n')

/** 一条笔记最多识别几张图：控制成本与耗时（超出的部分明确不读，不静默截断正文）。 */
export const MAX_NOTE_IMAGES = 50
/** 单张图上限，超过就不下载（小红书长图实测多在几百 KB～几 MB）。 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000
const CONCURRENCY = 3

/** 图片地址清洗：只收 http(s)、去重、按传入顺序保序、最多 MAX_NOTE_IMAGES 张。 */
export function noteImageUrls(list) {
  const urls = []
  for (const value of Array.isArray(list) ? list : []) {
    const url = String(value || '').trim()
    if (!/^https?:\/\//i.test(url) || urls.includes(url)) continue
    urls.push(url)
  }
  return urls.slice(0, MAX_NOTE_IMAGES)
}

/** 把每张图识别结果按顺序拼成正文（空结果跳过，图与图之间空一行）。 */
export function joinOcrTexts(texts) {
  return (Array.isArray(texts) ? texts : [])
    .map(text => String(text || '').trim())
    .filter(Boolean)
    .join('\n\n')
}

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** 下载一张图并转成 data URL（模型接口要的是 base64，不是外链）。 */
async function fetchImageDataUrl(url) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : 0
  try {
    const resp = await fetch(url, controller ? { signal: controller.signal } : {})
    if (!resp.ok) throw Error('下载图片失败（HTTP ' + resp.status + '）')
    const type = String(resp.headers.get('content-type') || '').split(';')[0].trim()
    if (!/^image\//i.test(type)) throw Error('图片地址返回的不是图片')
    const buffer = await resp.arrayBuffer()
    if (buffer.byteLength > MAX_IMAGE_BYTES) throw Error('图片超过 10 MiB，跳过')
    return 'data:' + (type || 'image/jpeg') + ';base64,' + bytesToBase64(buffer)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * MV3 的 service worker 空闲约 30 秒会被回收。一次识别要顺序发好几轮模型请求，
 * 中途被回收会让用户看到"一直在识别"却永远不结束。调一个无害的扩展 API 续命。
 */
function startKeepAlive() {
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.getPlatformInfo) return () => {}
    const timer = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}) }, 20_000)
    return () => clearInterval(timer)
  } catch (e) { return () => {} }
}

/**
 * 识别一组图片里的文字。
 *
 * @param {string[]} urls 图片地址（顺序 = 笔记里的阅读顺序）
 * @param {{ onProgress?: (done:number, total:number)=>void, chat?: Function, fetchImage?: Function }} [opts]
 *   chat / fetchImage 只为测试注入用，正常调用不要传。
 * @returns {Promise<{ok:true, text:string, images:Array, failed:number, total:number}
 *   | {ok:false, error:string}>}
 */
export async function ocrNoteImages(urls, opts = {}) {
  const all = (Array.isArray(urls) ? urls : [])
    .map(url => String(url || '').trim())
    .filter(url => /^https?:\/\//i.test(url))
  const list = noteImageUrls(urls)
  if (!list.length) return { ok: false, error: '这条笔记没有可识别的图片' }
  const chat = typeof opts.chat === 'function' ? opts.chat : defaultChat
  const fetchImage = typeof opts.fetchImage === 'function' ? opts.fetchImage : fetchImageDataUrl
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null
  const stopKeepAlive = startKeepAlive()

  try {
    const results = new Array(list.length)
    let next = 0
    let done = 0
    let fatal = null
    async function worker() {
      while (next < list.length) {
        if (fatal) return
        const index = next++
        try {
          const dataUrl = await fetchImage(list[index])
          const reply = await chat({ prompt: NOTE_OCR_PROMPT, dataUrl })
          if (reply && reply.ok) {
            results[index] = { ok: true, text: String(reply.text || '').trim() }
          } else {
            const message = reply?.error?.message || '模型没有返回内容'
            // 模型根本不支持图片：后面的图也不用试了，直接把原因交给用户
            if (reply?.error?.code === 'MODEL_NO_VISION') fatal = message
            results[index] = { ok: false, error: message }
          }
        } catch (e) {
          results[index] = { ok: false, error: String((e && e.message) || e) }
        }
        done++
        if (onProgress) onProgress(done, list.length)
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, () => worker()))
    if (fatal) return { ok: false, error: fatal }

    const images = results.map((r, index) => ({
      index: index + 1,
      ok: !!r?.ok,
      chars: r?.ok ? r.text.length : 0,
      error: r?.ok ? '' : (r?.error || '未知错误'),
    }))
    const text = joinOcrTexts(results.map(r => (r?.ok ? r.text : '')))
    // 每张图都没成功（不是"图上没字"，是模型/网络/下载本身失败）：把第一张的原因交出去，
    // 别让调用方误报成"图片里没有文字"。
    if (!text && images.length && images.every(image => !image.ok)) {
      return { ok: false, error: '图片文字识别失败：' + images[0].error }
    }
    return {
      ok: true,
      text,
      images,
      failed: images.filter(image => !image.ok).length,
      total: list.length,
      // 笔记里一共找到几张图：大于 total 说明按上限只读了前 MAX_NOTE_IMAGES 张（调用方要如实告知）
      found: all.length,
      recognized: images.filter(image => image.ok && image.chars > 0).length,
    }
  } finally { stopKeepAlive() }
}
