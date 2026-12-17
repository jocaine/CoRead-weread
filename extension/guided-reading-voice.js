// local-speech.js 最初只装在侧栏，依赖侧栏提供的这两个全局。代读结果页也要用它，
// 所以在加载 local-speech.js 之前先补上同名的地址与提示条实现。
const RECEIVER = 'http://127.0.0.1:7239'
let guidedVoiceToastTimer

function showToast(text, isErr) {
  const el = document.getElementById('page-notice')
  if (!el) return
  el.textContent = text
  el.hidden = false
  el.classList.toggle('is-error', !!isErr)
  clearTimeout(guidedVoiceToastTimer)
  guidedVoiceToastTimer = setTimeout(() => { el.hidden = true }, 4000)
}
