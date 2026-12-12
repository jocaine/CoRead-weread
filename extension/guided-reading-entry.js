/* 选段入口共用通道：只准备范围，不自动提交，不创建引用或书籍。 */
;(() => {
  if (globalThis.CoreadGuidedReading) return
  function notice(message) {
    const el = document.createElement('div')
    el.className = 'coread-guided-ui'
    el.textContent = message
    el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);max-width:85vw;background:#26332d;color:#fff;padding:10px 16px;border-radius:8px;font:14px/1.6 sans-serif;z-index:2147483647;'
    document.body.appendChild(el)
    setTimeout(() => el.remove(), 5000)
  }
  async function openSelection(ref) {
    const selectedText = String(ref?.selectedText || '').trim()
    if (!selectedText || selectedText.length > 80000) { notice('请选择 80,000 个字符以内的正文。'); return { ok: false } }
    const request = { id: crypto.randomUUID(), timestamp: Date.now(), ref: { ...ref, selectedText } }
    // 在第一次等待之前尝试打开侧栏；浏览器不允许时保留请求，并明确提示手动打开。
    const opening = chrome.runtime.sendMessage({ action: 'openPanel' }).catch(() => ({ opened: false }))
    try {
      await chrome.storage.local.set({ pendingGuidedReading: request })
      await chrome.runtime.sendMessage({ action: 'coreadOpenGuidedReading', request }).catch(() => {})
      const result = await opening
      if (!result?.opened && !result?.alreadyOpen) notice('选段已准备，请打开 CoRead 侧栏确认代读范围。')
      return { ok: true }
    } catch { notice('无法准备选段代读，请重新加载 CoRead 扩展后重试。'); return { ok: false } }
  }
  globalThis.CoreadGuidedReading = { openSelection }
})()
