// 语音输入落点：先在当前最上层的弹窗里找文本框，没有弹窗才看焦点，最后才用调用方给的兜底输入框。
// 弹窗打开却没有可输入文字的地方时返回 barrier —— 不能越过它往后面的界面里写。
const CoreadVoiceFocus = (() => {
  const TEXT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'password'])

  function visible(el) {
    if (!el || !(el instanceof Element)) return false
    if (el.closest('[hidden]')) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    return el.getClientRects().length > 0
  }

  function editable(el) {
    if (!el || !(el instanceof Element)) return false
    if (el.disabled || el.readOnly) return false
    if (el.isContentEditable) return true
    if (el.tagName === 'TEXTAREA') return true
    if (el.tagName === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      return type === '' || TEXT_TYPES.has(type)
    }
    return false
  }

  function layers() {
    // data-voice-modal 是“非模态的小浮窗，但语音仍要先落到它”：例如阅读器里选段的
    // AI 代读确认框。它自己声明 aria-modal="false"（不挡其他操作），不能靠 aria-modal 找。
    return [...document.querySelectorAll('dialog[open], [aria-modal="true"], [data-voice-modal]')].filter(visible)
  }

  function pick(fallback, options = {}) {
    const allowed = typeof options.allowed === 'function' ? options.allowed : () => true
    const usable = el => editable(el) && visible(el) && allowed(el)
    const open = layers()
    const top = open[open.length - 1]
    if (top) {
      const active = document.activeElement
      if (top.contains(active) && usable(active)) return { input: active, modal: true }
      const first = [...top.querySelectorAll('textarea, input, [contenteditable="true"]')]
        .find(usable)
      if (first) return { input: first, modal: true }
      return { barrier: true, modal: true, reason: 'modal' }
    }
    const active = document.activeElement
    // 焦点在一个明确“不支持语音”的输入框里时，直接拒绝，不能因为旁边还有别的框就偷偷换地方。
    if (editable(active) && visible(active)) {
      return allowed(active)
        ? { input: active, modal: false }
        : { barrier: true, modal: false, reason: 'not-allowed' }
    }
    const candidate = typeof fallback === 'function' ? fallback() : fallback
    if (usable(candidate)) return { input: candidate, modal: false }
    return { barrier: true, modal: false, reason: 'none' }
  }

  /** 当前文档里是否有打开着的弹窗（不判断弹窗里有没有可输入的框）。 */
  function hasModal() {
    return layers().length > 0
  }

  return { pick, hasModal }
})()
