// 绑定设置留在视频页签；关闭侧栏不影响后台检查。
(() => {
  const el = id => document.getElementById('nb-favorite-' + id)
  const input = el('input'), status = el('status'), error = el('error'), preview = el('preview')
  const save = el('save'), check = el('check'), remove = el('remove'), existing = el('existing')
  const edit = el('edit'), cancel = el('cancel'), form = el('form'), actions = el('bound-actions')
  let working = false, current = null, editing = false
  function controls() {
    for (const button of [save, check, remove, edit, cancel]) button.disabled = working
    save.disabled = working || !input.value.trim()
    input.disabled = existing.disabled = working
    form.setAttribute('aria-busy', String(working))
  }
  function paint(state) {
    current = state || null
    form.hidden = !!state && !editing
    actions.hidden = !state || editing
    remove.hidden = cancel.hidden = !state
    save.textContent = state ? '保存绑定' : '绑定收藏夹'
    error.hidden = true
    error.textContent = ''
    if (!state) {
      preview.textContent = '手机收藏，电脑自动读'
      preview.dataset.error = 'false'
      status.textContent = ''
      return
    }
    const jobs = Object.values(state.jobs || {})
    const waiting = jobs.filter(j => j.status === 'waiting')
    const errors = waiting.filter(j => j.error)
    const issue = state.error || (errors.length ? `${errors.length} 支视频暂未读到字幕。${errors[0].title}：${errors[0].error}。稍后自动重试，也可点「立即检查」。` : '')
    preview.textContent = `${state.title || 'B 站收藏夹'} · ${issue ? '需要处理' : waiting.length ? waiting.length + ' 支待处理' : '自动检查中'}`
    preview.title = state.title || state.id
    preview.dataset.error = String(!!issue)
    const time = state.checkedAt ? new Date(state.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
    status.textContent = `${waiting.length ? waiting.length + ' 支视频待处理' : '暂无待处理视频'}${time ? ' · ' + time + ' 已检查' : ''}`
    if (issue) {
      error.textContent = issue + (state.error && !/重试|立即检查|启动|重新加载|登录后/.test(issue) ? '。请检查登录和网络后，点「立即检查」重试。' : '')
      error.hidden = false
    }
  }
  async function run(operation) {
    if (working) return
    working = true
    controls()
    const button = operation === 'bind' ? save : operation === 'check' ? check : null
    const oldText = button?.textContent
    if (button) button.textContent = operation === 'bind' ? '正在绑定…' : '正在检查…'
    error.hidden = true
    try {
      const result = await chrome.runtime.sendMessage({ action: 'coreadFavoriteBinding', operation,
        input: input.value, includeExisting: existing.checked })
      if (!result?.ok) throw Error(result?.error || '后台未响应，请重新加载 CoRead 扩展')
      if (operation === 'bind' || operation === 'unbind') editing = false
      if (operation === 'unbind') { input.value = ''; existing.checked = false }
      paint(result.state)
    } catch (e) { error.textContent = String(e.message || e); error.hidden = false }
    finally {
      working = false
      if (button) button.textContent = operation === 'bind' ? (current ? '保存绑定' : '绑定收藏夹') : oldText
      controls()
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); if (input.value.trim()) void run('bind') })
  input.addEventListener('input', controls)
  check.addEventListener('click', () => run('check'))
  remove.addEventListener('click', () => run('unbind'))
  edit.addEventListener('click', () => {
    editing = true
    input.value = current?.id || ''
    existing.checked = false
    paint(current)
    controls()
    input.focus()
  })
  cancel.addEventListener('click', () => { editing = false; paint(current); check.focus() })
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && current && !working) { event.preventDefault(); editing = false; paint(current); edit.focus() }
  })
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.coreadFavoriteBinding) {
      paint(changes.coreadFavoriteBinding.newValue)
      if (typeof refreshVideoHistory === 'function') refreshVideoHistory()
    }
  })
  void run('status')
})()
