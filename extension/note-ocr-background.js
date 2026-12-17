// 图文笔记图片 OCR 的后台入口：侧栏（经典脚本）通过消息让 service worker 去识别。
// 放在独立模块里而不是塞进 translate-background，是为了避免两个模块互相 import 成环。
import { ocrNoteImages } from './note-ocr.js'

export function installNoteOcrBackground() {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.action !== 'noteOcr') return undefined
    // 只允许扩展自己的页面（侧栏 / 阅读器）调用，网页内容脚本不能替用户发起
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) return undefined
    ocrNoteImages(msg.urls).then(
      result => sendResponse(result),
      error => sendResponse({ ok: false, error: String((error && error.message) || error) }),
    )
    return true
  })
}
