/* 仅扩展自己的页面加载。观察指定控件和回答是否可见，不读取正文、标题、链接。 */
;(() => {
  const base = 'http://127.0.0.1:7239/usage'
  const surface = location.pathname.endsWith('/reader.html') ? 'reader' : 'sidebar'
  const settings = document.getElementById('usage-open')
  const dialog = document.getElementById('usage-dialog')
  const toggle = document.getElementById('usage-toggle')
  const label = document.getElementById('usage-status')
  let enabled = false, loaded = false, connected = false, currentBook = '', typed = false
  let installedToday = false
  let configured, lastModelStatus
  async function loadInstalledToday() {
    try {
      const local = await chrome.storage.local.get('installedWithFunnels')
      installedToday = local.installedWithFunnels === Math.floor((Date.now() + 8 * 3600000) / 86400000)
    } catch { installedToday = false }
    return installedToday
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
    if (!res.ok) throw Object.assign(Error(), { status: res.status })
    return res.json()
  }
  function emit(name, data = {}) {
    if (enabled) {
      try {
        void call({ name, surface, ...data, version: chrome.runtime.getManifest().version,
          ...(name === 'entry_visible' && installedToday && { installedToday: true }) }).catch(() => {})
      } catch {}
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
    // 无法确认接收网站时，仍能撤回已有授权，但不接受新的同意。
    const recipient = status.ready ? status.recipient || '' : ''
    enabled = !!recipient && status.enabled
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
    if (!settings) return
    document.getElementById('usage-desc').textContent = !status.enabled ? '已关闭' : status.ready ? '已开启' : '已暂停'
    document.getElementById('usage-recipient').textContent = recipient
    if (!status.ready) {
      label.textContent = '尚未配置使用统计服务，当前不采集。'
      label.dataset.state = 'warn'
    } else if (!recipient) {
      label.textContent = '请更新本机程序，确认接收网站后再开启。'
      label.dataset.state = 'warn'
    } else if (!enabled) {
      label.textContent = '已关闭'
      label.dataset.state = 'off'
    } else {
      label.textContent = (status.failed ? '发送失败，将自动重试' : '已开启') + ' · 待发送 ' + status.pending + ' 条'
      label.dataset.state = status.failed ? 'warn' : 'on'
    }
    toggle.disabled = !recipient && !status.enabled
    toggle.textContent = status.enabled ? '关闭并清空待发记录' : '同意并开启'
    toggle.dataset.on = String(status.enabled)
    toggle.dataset.recipient = recipient
  }
  async function refresh() {
    await loadInstalledToday()
    try {
      update(await call())
    } catch {
      if (label) {
        label.dataset.state = 'error'
        label.textContent = '本机服务未连接或版本过旧，请启动或更新后重试。'
        document.getElementById('usage-desc').textContent = '状态未知'
        toggle.disabled = true
      }
    }
  }
  settings?.addEventListener('click', () => {
    dialog.showModal()
    dialog.focus?.()
    void refresh()
  })
  // 先关闭统计弹窗，保留下面的模型配置和未保存的输入。
  dialog?.addEventListener('keydown', event => {
    if (event.key === 'Escape') event.stopPropagation()
  })
  toggle?.addEventListener('click', async () => {
    toggle.disabled = true
    const on = toggle.dataset.on !== 'true'
    const recipient = toggle.dataset.recipient
    try {
      const status = await call({ name: 'consent', enabled: on, recipient,
        installedToday: on && await loadInstalledToday(), version: chrome.runtime.getManifest().version })
      update(status)
      await chrome.storage.local.set({ usageChangedAt: Date.now(), installedWithFunnels: false }).catch(() => {})
      installedToday = false
    } catch (error) {
      if (on && error.status === 409) {
        // 打开弹窗后本机程序可能重启并换了接收网站，刷新地址但不自动重试授权。
        await refresh()
        if (toggle.disabled || toggle.dataset.on === 'true') return
        if (toggle.dataset.recipient !== recipient) {
          label.dataset.state = 'warn'
          label.textContent = '接收网站已变更，请确认新地址后再开启。'
          return
        }
      }
      label.dataset.state = 'error'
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
