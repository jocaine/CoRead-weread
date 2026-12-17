// 在正文出现前恢复外观；纸面、预览与周围界面共用这份配色。
// 依据 Apple HIG 的清晰度与深浅层次原则自配，非苹果官方色板。
;(() => {
  if (window.CoReadReaderAppearance) return
  const ownPage = location.protocol === 'chrome-extension:' || (!globalThis.chrome?.runtime?.id && !!document.currentScript)
  let selectedId = 'original'
  let revision = 0
  const presets = [
    { id: 'original', name: '原色', foreground: '#23262b', background: '#ffffff' },
    { id: 'soft', name: '米白', foreground: '#302d28', background: '#f5efdf', surround: '#e6e1d6', secondary: '#555047', muted: '#71695d', line: '#d6cebf', hover: '#eae3d5' },
    { id: 'gray', name: '浅灰', foreground: '#292b2e', background: '#e9eaec', surround: '#d9dbde', secondary: '#50545a', muted: '#626870', line: '#c9ccd1', hover: '#dcdfe3' },
    { id: 'sage', name: '淡绿', foreground: '#29332d', background: '#e5ece3', surround: '#d4ded2', secondary: '#4b584e', muted: '#5e6b60', line: '#c3cfc0', hover: '#d7e1d4' },
    { id: 'night', name: '夜间', foreground: '#d4d1c9', background: '#27282b', surround: '#1c1d1f', secondary: '#c1c3c7', muted: '#aaadb3', line: '#4b4d52', hover: '#36383d' },
  ].map(Object.freeze)
  const root = document.documentElement
  const darkColors = {
    'accent': '#79c99d', 'accent-soft': '#233e30', 'accent-border': '#48775b',
    'ref-line': '#79c99d', 'locate-line': '#e8b86a',
    'ai-rail': '#9399a3', 'ai-rail-strong': '#bbc0c8', 'ai-soft': 'rgba(187,192,200,.1)',
    'ai-flag-bg': '#303236', 'ai-flag-border': '#55585e', 'ai-text': '#d4d6db', 'ai-muted': '#aaadb3',
    'danger': '#f28b82', 'danger-strong': '#ffaca5', 'danger-soft': '#482b2c', 'warn': '#e8b86a',
    'link-hot': 'rgba(121,201,157,.18)', 'primary-bg': '#245b3d', 'primary-hover': '#2d704c',
  }
  const keys = ['bg', 'card', 'fg', 'text-2', 'muted', 'line', 'hover', 'hover-strong', 'bar-bg', ...Object.keys(darkColors)]
  function get() { return presets.find(p => p.id === selectedId) || presets[0] }
  function applyTo(element, id = selectedId) {
    const preset = presets.find(p => p.id === id) || presets[0]
    element.dataset.appearance = preset.id
    element.style.colorScheme = preset.id === 'night' ? 'dark' : 'light'
    for (const key of keys) element.style.removeProperty('--rd-' + key)
    const colors = {
      bg: preset.surround || '#f2f3f5', card: preset.background, fg: preset.foreground,
      'text-2': preset.secondary || '#4b5563', muted: preset.muted || '#6b7280', line: preset.line || '#dfe3e8',
      hover: preset.hover || '#f2f4f6', 'hover-strong': preset.line || '#e9edf1', 'bar-bg': preset.background,
      accent: '#0a7d43', 'accent-soft': '#eaf7f0', 'accent-border': '#bfe3cd',
      danger: '#c0392b', 'primary-bg': '#0a7d43', 'primary-hover': '#069f4e',
      ...(preset.surround ? { 'ai-flag-bg': preset.hover, 'ai-flag-border': preset.line, 'ai-text': preset.foreground, 'ai-muted': preset.muted } : {}),
      ...(preset.id === 'night' ? darkColors : {}),
    }
    for (const [key, value] of Object.entries(colors)) element.style.setProperty('--rd-' + key, value)
    // 独立带读页与隔离结果面板使用同一组颜色角色，不另配一份色板。
    const aliases = {
      'ink-1': 'fg', 'ink-2': 'text-2', 'ink-3': 'muted', 'ink-4': 'muted',
      canvas: 'card', 'fill-1': 'hover', 'fill-2': 'bg', hairline: 'line',
      accent: 'accent', 'accent-text': 'accent', 'accent-soft': 'accent-soft', danger: 'danger', focus: 'accent',
      'source-popup-surface': 'card', 'co-text-1': 'fg', 'co-text-3': 'muted', 'co-focus': 'accent',
    }
    for (const [key, role] of Object.entries(aliases)) element.style.setProperty('--' + key, 'var(--rd-' + role + ')')
  }
  function set(id, save = false) {
    const previous = selectedId
    selectedId = (presets.find(p => p.id === id) || presets[0]).id
    if (ownPage) applyTo(root)
    if (ownPage) { try { localStorage.setItem('rd:appearance', selectedId) } catch {} }
    if (save) {
      revision++
      try { Promise.resolve(chrome.storage.local.set({ readerAppearance: selectedId })).catch(() => {}) } catch {}
    }
    if (previous !== selectedId) window.dispatchEvent(new CustomEvent('coread-appearance-change', { detail: { id: selectedId } }))
  }
  window.CoReadReaderAppearance = Object.freeze({ presets: Object.freeze(presets), get, set, applyTo })
  let saved
  if (ownPage) { try { saved = localStorage.getItem('rd:appearance') } catch {} }
  set(saved)
  // 同源阅读页先用本地缓存直接上色，再与扩展保存的统一偏好对齐。
  try {
    Promise.resolve(chrome.storage.local.get('readerAppearance')).then(result => {
      if (revision) return
      if (presets.some(p => p.id === result?.readerAppearance)) set(result.readerAppearance)
      else if (ownPage && presets.some(p => p.id === saved)) set(saved, true)
    }).catch(() => {})
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.readerAppearance) set(changes.readerAppearance.newValue)
    })
  } catch {}
  if (ownPage) window.addEventListener('storage', event => {
    if (event.key === 'rd:appearance') set(event.newValue)
  })
})()
