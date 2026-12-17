/* global RECEIVER, showToast */
// local-speech.js 原本依赖侧栏提供的两个全局；阅读器里的评论框也要用语音，
// 所以在加载 local-speech.js 之前补上同名的地址与提示条实现。
const RECEIVER = 'http://127.0.0.1:7239'
let readerPageToastTimer

function showToast(text, isErr) {
  const el = document.getElementById('rd-toast')
  if (!el) return
  el.textContent = text
  el.classList.toggle('is-error', !!isErr)
  el.hidden = false
  clearTimeout(readerPageToastTimer)
  readerPageToastTimer = setTimeout(() => { el.hidden = true }, isErr ? 6000 : 2600)
}
