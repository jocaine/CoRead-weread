/* 仅扩展自己的页面加载。观察指定控件和回答是否可见，不读取正文、标题、链接。 */
;(() => {
  const base = 'http://127.0.0.1:7239/usage'
  const surface = location.pathname.endsWith('/reader.html') ? 'reader' : 'sidebar'
  const menu = document.getElementById('mm-usage')
  const dialog = document.getElementById('usage-dialog')
  const toggle = document.getElementById('usage-toggle')
  const label = document.getElementById('usage-status')
  let enabled = false, loaded = false, connected = false, currentBook = '', typed = false
  const intro = document.getElementById('usage-intro')
  let configured, lastModelStatus
  async function installedToday() {
    try {
      const local = await chrome.storage.local.get('installedWithFunnels')
      return local.installedWithFunnels === Math.floor((Date.now() + 8 * 3600000) / 86400000)
    } catch { return false }
  }
  function modelStatus(ready) {
    configured = ready
    if (!enabled || !connected || typeof ready !== 'boolean' || ready === lastModelStatus) return
    lastModelStatus = ready
    emit(ready ? 'model_ready' : 'model_missing')
  }
  const seen = new Set()
  const watches = new Map()
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const item = watches.get(entry.target)
      if (!item) continue
      item.visible = entry.isIntersecting && entry.intersectionRect.height > 0 && entry.intersectionRect.width > 0
      check(entry.target, item)
    }
  })
  function check(el, item) {
    if (!enabled || document.hidden || !item.visible || !el.isConnected ||
        getComputedStyle(el).visibility !== 'visible') return
    observer.unobserve(el)
    watches.delete(el)
    item.run()
  }
  function visible(el, run, result = false) {
    if (!el) return
    if (watches.size >= 100) {
      for (const target of watches.keys()) {
        if (target.isConnected) continue
        observer.unobserve(target)
        watches.delete(target)
      }
    }
    observer.unobserve(el)
    watches.set(el, { run, result })
    observer.observe(el)
  }
  async function call(data) {
    const res = await fetch(base, {
      cache: 'no-store', signal: AbortSignal.timeout(3000),
      ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
    })
    if (!res.ok) throw Error()
    return res.json()
  }
  function emit(name, data = {}) {
    if (enabled) {
      try { void call({ name, surface, ...data, version: chrome.runtime.getManifest().version }).catch(() => {}) } catch {}
    }
  }
  function once(name, mode, source = surface) {
    const key = [name,mode,source].join('/')
    if (!enabled || seen.has(key)) return
    seen.add(key)
    emit(name, { mode, surface: source })
  }
  function book(key) {
    if (currentBook !== key) {
      currentBook = key
      typed = false
      seen.clear()
    }
    if (key && surface === 'reader') once('book_ready', 'selection')
    if (key) visible(document.getElementById('input'), () => {
      if (currentBook === key) once('book_ready', 'question')
    })
  }
  function enter() {
    if (!enabled || document.hidden || connected || window.top !== window ||
        !/\/(sidebar|reader)\.html$/.test(location.pathname)) return
    connected = true
    emit('entry_visible')
    emit('connected')
    modelStatus(configured)
  }
  function update(status) {
    loaded = true
    enabled = status.enabled && status.ready
    if (intro) intro.hidden = !status.ready || status.enabled
    if (enabled) {
      enter()
      if (currentBook) book(currentBook)
      for (const [el, item] of watches) check(el, item)
    } else {
      seen.clear()
      connected = typed = false
      lastModelStatus = undefined
      for (const [el, item] of watches) {
        if (item.result) { observer.unobserve(el); watches.delete(el) }
      }
    }
    if (!menu) return
    document.getElementById('mm-usage-desc').textContent = enabled ? '已开启' : '已关闭'
    label.textContent = !status.ready ? '尚未配置火山应用，当前不采集。'
      : !enabled ? '已关闭' : (status.failed ? '发送失败，将自动重试' : '已开启') + ' · 待发送 ' + status.pending + ' 条'
    toggle.disabled = !status.ready && !status.enabled
    toggle.textContent = status.enabled ? '关闭并清空待发记录' : '同意并开启'
    toggle.dataset.on = String(status.enabled)
  }
  async function refresh() {
    try {
      update(await call())
    } catch {
      if (label) {
        label.textContent = '本机服务未连接或版本过旧，请启动或更新后重试。'
        document.getElementById('mm-usage-desc').textContent = '状态未知'
        toggle.disabled = true
      }
    }
  }
  function openSettings() {
    document.getElementById('more-menu').classList.remove('on')
    document.getElementById('more-btn').setAttribute('aria-expanded', 'false')
    dialog.showModal()
    void refresh()
  }
  menu?.addEventListener('click', openSettings)
  intro?.addEventListener('click', openSettings)
  toggle?.addEventListener('click', async () => {
    toggle.disabled = true
    try {
      const on = toggle.dataset.on !== 'true'
      const status = await call({ name: 'consent', enabled: on, installedToday: on && await installedToday(),
        version: chrome.runtime.getManifest().version })
      update(status)
      await chrome.storage.local.set({ usageChangedAt: Date.now(), installedWithFunnels: false }).catch(() => {})
    } catch {
      label.textContent = '未能保存设置，请检查本机服务后重试。'
      toggle.disabled = false
    }
  })
  chrome.storage.onChanged.addListener(changes => { if (changes.usageChangedAt) void refresh() })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      enter()
      for (const [el, item] of watches) check(el, item)
    }
  })
  document.getElementById('input')?.addEventListener('input', e => {
    if (enabled && currentBook && !typed && e.target.value.trim() && !e.target.value.startsWith('/')) {
      typed = true
      emit('input_started', { mode: 'question' })
    }
  })
  for (const [id, source] of [['nb-favorite-shortcut','shortcut'], ['mm-toolbox','toolbox']]) {
    visible(document.getElementById(id), () => once('settings_visible', 'favorite', source))
  }
  window.CoreadUsage = {
    emit, book, refresh, modelStatus,
    submit(mode, source = surface) {
      if (!enabled) return
      if (mode !== 'favorite') typed = false
      const meta = { mode, surface: source, flow: crypto.randomUUID() }
      if (mode !== 'followup') emit(mode === 'favorite' ? 'bind_submit' : 'submitted', meta)
      return meta
    },
    modes(fixed, onward, chapter) {
      for (const [el, mode] of [[fixed,'selection'], [onward,'onward'], [chapter,'chapter']]) {
        visible(el, () => once('mode_visible', mode))
      }
    },
    view(el, result, kind = 'reading') {
      if ((!loaded || enabled) && Number(result)) visible(el, () => {
        emit('view', { result: Number(result), kind, active: navigator.userActivation?.isActive === true })
      }, true)
    },
  }
  void refresh()
})()
