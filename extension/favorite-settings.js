// 工具箱里的收藏夹设置。后台检查独立于侧栏运行。
(() => {
  const el = id => document.getElementById('nb-favorite-' + id)
  const input = el('input'), status = el('status'), error = el('error'), preview = el('preview')
  const save = el('save'), check = el('check'), remove = el('remove'), existing = el('existing')
  const edit = el('edit'), cancel = el('cancel'), form = el('form'), actions = el('bound-actions')
  const site = el('site')
  const description = el('description'), helpCopy = el('help-copy')
  const AUTO = globalThis.CoReadAutoReadSettings
  const pollMinutes = el('poll-minutes'), pollHint = el('poll-hint'), pollValue = el('poll-value')
  const scheduleEnabled = el('schedule-enabled'), scheduleFields = el('schedule-fields')
  const scheduleStart = el('schedule-start'), scheduleEnd = el('schedule-end')
  const scheduleValue = el('schedule-value')
  const autoError = el('auto-error')
  const platforms = {
    douyin: ['coreadDouyinFavoriteBinding', 'video_dy_'],
    bilibili: ['coreadFavoriteBinding', 'video_'],
    xiaohongshu: ['coreadXhsFavoriteBinding', 'video_xhs_'],
  }
  const bindings = new Map()
  const preparing = new Map()
  let checkOutcome = ''
  /**
   * 每个平台的文案。description / help 必须**三条都写出来、叠在同一格**（见下面挂 DOM 那段）：
   * 只改当前那条的 textContent 时，说明行数不同会让工具箱忽长忽短（2026-12 用户报"点到抖音整块界面
   * 会变长一点点"）。叠起来后占位恒等于最长那条；现在三条都压到一行，但机制保留。
   */
  const POLL_HELP = '检查会打开收藏夹/专辑页面。间隔太短可能被平台限制（实测小红书每 2 分钟一次，约 21 小时后触发「安全限制 300013」），被限制会自动暂停。定时任务时段外只记录、不代读；「立即检查」不受时段限制。'
  const SITE_COPY = {
    bilibili: {
      label: 'B 站收藏夹',
      placeholder: '收藏夹链接或数字编号',
      description: '收藏到指定收藏夹，自动获取新视频的推荐度。',
      help: POLL_HELP + '保持浏览器和 CoRead 运行并登录；默认只检查新增收藏并先给出推荐度，深度代读由你在视频列表里点「深度代读」决定；多分 P 视频先读第 1 P。',
    },
    xiaohongshu: {
      label: '小红书收藏专辑',
      placeholder: '小红书网页版专辑链接',
      description: '粘贴专辑链接，自动获取新笔记的推荐度。',
      help: POLL_HELP + '保持浏览器和 CoRead 运行并登录；默认只检查新增收藏并先给出推荐度，深度代读由你在视频列表里点「深度代读」决定；检查时会在后台打开专辑或笔记。',
    },
    douyin: {
      label: '抖音收藏夹名称',
      placeholder: '输入收藏夹名称，或填「全部收藏」',
      description: '填写收藏夹名称，自动获取新作品的推荐度。',
      help: POLL_HELP + '保持浏览器和 CoRead 运行并登录；默认只检查新增收藏并先给出推荐度，深度代读由你在视频列表里点「深度代读」决定；视频先设置语音识别（30 分钟内、128 MiB 以内），图文读描述，必要时识别图片文字。',
    },
  }
  for (const box of [description, helpCopy]) {
    for (const [id, copy] of Object.entries(SITE_COPY)) {
      const line = document.createElement('p')
      line.dataset.site = id
      line.textContent = box === helpCopy ? copy.help : copy.description
      box.append(line)
    }
  }
  function showCopy() {
    const current = selectedSite()
    for (const box of [description, helpCopy]) {
      for (const line of box.children) line.dataset.active = String(line.dataset.site === current)
    }
  }
  // 「运行说明」浮层（浮在顶层，不占版面，所以打开它不会改变工具箱高度）。
  // 落在平台切换条的下方、和面板正文同宽：平台条要一直看得见、点得着（点另一个平台 =
  // 浮层自己关掉 + 切过去，不用先关浮层）。滚动时收起，免得它停在和内容无关的地方。
  const helpButton = el('help-btn'), helpPanel = el('help-panel')
  const toolboxPanel = document.querySelector('#toolbox .tb-panel')
  const toolboxBody = document.querySelector('#toolbox .tb-body')
  if (helpButton && helpPanel && toolboxPanel) {
    const placeHelp = () => {
      if (!helpPanel.matches(':popover-open')) return
      const box = toolboxPanel.getBoundingClientRect()
      const top = Math.round(site.getBoundingClientRect().bottom + 8)
      helpPanel.style.top = top + 'px'
      helpPanel.style.left = Math.round(box.left + 16) + 'px'
      helpPanel.style.right = 'auto'
      helpPanel.style.width = Math.round(box.width - 32) + 'px'
      // 窗口矮的时候内容要在浮层里自己滚，别顶出可视区（页面本身不滚）。
      helpPanel.style.maxHeight = Math.max(120, innerHeight - top - 16) + 'px'
    }
    helpPanel.addEventListener('toggle', event => { if (event.newState === 'open') placeHelp() })
    window.addEventListener('resize', placeHelp)
    toolboxBody?.addEventListener('scroll', () => {
      if (helpPanel.matches(':popover-open')) helpPanel.hidePopover()
    }, { passive: true })
  }
  const selectedSite = () => site.querySelector('input:checked').value
  const isXhs = () => selectedSite() === 'xiaohongshu'
  let working = false, current = null, editing = false
  let siteVersion = 0
  let autoSettings = AUTO.normalizeSettings(null)
  function controls() {
    for (const button of [save, check, remove, edit, cancel]) button.disabled = working
    save.disabled = working || !input.value.trim()
    input.disabled = existing.disabled = site.disabled = working
    form.setAttribute('aria-busy', String(working))
  }
  function validPollMinutes(raw) {
    const minutes = Number(raw)
    return Number.isInteger(minutes) && minutes >= AUTO.MIN_POLL_MINUTES && minutes <= AUTO.MAX_POLL_MINUTES ? minutes : null
  }
  function paintPollHint(raw) {
    const minutes = validPollMinutes(raw)
    pollHint.dataset.warn = String(minutes == null || minutes < AUTO.DEFAULT_POLL_MINUTES)
    if (minutes == null) {
      pollHint.textContent = `请填 ${AUTO.MIN_POLL_MINUTES}–${AUTO.MAX_POLL_MINUTES} 的整数分钟。`
      return
    }
    pollHint.textContent = minutes < AUTO.DEFAULT_POLL_MINUTES
      ? '低于 30 分钟更容易触发平台风控；建议 30 分钟以上。'
      : '推荐 30 分钟，可设 15–1440；实际间隔随机浮动 20%。'
  }
  /** 两条折叠行的右侧摘要；定时行还要负责展开/收起起止时间。 */
  function paintAutoSummary() {
    const minutes = validPollMinutes(pollMinutes.value)
    pollValue.textContent = minutes == null ? '—' : `${minutes} 分钟`
    const enabled = scheduleEnabled.checked
    scheduleFields.hidden = !enabled
    const start = scheduleStart.value
    const end = scheduleEnd.value
    if (!enabled) { scheduleValue.textContent = '未开启'; return }
    if (AUTO.parseClock(start) == null || AUTO.parseClock(end) == null || start === end) {
      scheduleValue.textContent = '请选择时段'
      return
    }
    scheduleValue.textContent = start > end ? `每天 ${start}–次日 ${end}` : `每天 ${start}–${end}`
  }
  /** 等待定时窗口时给一个时间点：“22:00 / 明天 22:00”。 */
  function formatWaitAt(schedule) {
    const now = new Date()
    const at = AUTO.nextAllowedAt(schedule, now)
    if (!at) return ''
    const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
    if (at.toDateString() === now.toDateString()) return time
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    return at.toDateString() === tomorrow.toDateString() ? `明天 ${time}` : `${at.getMonth() + 1}月${at.getDate()}日 ${time}`
  }
  function favoriteQueue(history = []) {
    const known = new Map(history.map(item => [item.key, item]))
    const waitAt = formatWaitAt(autoSettings.schedule)
    const outOfWindow = !AUTO.isWithinAutoReadWindow(autoSettings.schedule)
    const items = []
    for (const [name, state] of bindings) {
      const prefix = platforms[name][1]
      for (const [id, job] of Object.entries(state?.jobs || {})) {
        const key = prefix + id
        const prior = known.get(key)
        if (job.status !== 'waiting' || prior?.pending || (prior && !job.readdedAt && !job.requestedAt)) continue
        const fetching = preparing.get(name)?.has(id) === true
        const favoritePhase = fetching ? '正在读取内容…'
          : state.paused ? '自动代读已暂停'
            : job.error ? '读取失败，等待重试'
              : outOfWindow ? `等待定时 · ${waitAt} 起` : '排队待代读'
        items.push({ ...prior, key, title: job.title, favoritePhase, fetching, cover: job.cover, error: job.error,
          favoriteSite: name !== 'xiaohongshu' && job.kind !== 'note' ? name : '', favoriteId: id })
      }
    }
    return items.sort((a, b) => Number(b.fetching) - Number(a.fetching))
  }
  window.coreadFavoriteQueue = favoriteQueue
  function showAutoError(message) {
    autoError.textContent = message
    autoError.hidden = !message
  }
  function applyAutoSettings(raw) {
    autoSettings = AUTO.normalizeSettings(raw)
    const s = autoSettings.schedule
    pollMinutes.value = String(autoSettings.pollMinutes)
    scheduleEnabled.checked = s.enabled
    scheduleStart.value = s.start
    scheduleEnd.value = s.end
    showAutoError('')
    paintPollHint(pollMinutes.value)
    paintAutoSummary()
    paint(current)
  }
  async function saveAutoSettings() {
    const minutes = validPollMinutes(pollMinutes.value)
    const enabled = scheduleEnabled.checked
    const start = scheduleStart.value
    const end = scheduleEnd.value
    if (minutes == null) {
      showAutoError(`检查间隔请填 ${AUTO.MIN_POLL_MINUTES}–${AUTO.MAX_POLL_MINUTES} 的整数分钟`)
      paintPollHint(pollMinutes.value)
      paintAutoSummary()
      return
    }
    if (enabled) {
      if (AUTO.parseClock(start) == null || AUTO.parseClock(end) == null) {
        showAutoError('请选择开始和结束时间')
        paintAutoSummary()
        return
      }
      if (start === end) {
        showAutoError('开始和结束不能相同（可跨零点，如 22:00–06:00）')
        paintAutoSummary()
        return
      }
    }
    const value = AUTO.normalizeSettings({ pollMinutes: minutes, schedule: { enabled, start, end } })
    autoSettings = value
    showAutoError('')
    paintPollHint(pollMinutes.value)
    paintAutoSummary()
    paint(current)
    try {
      await chrome.storage.local.set({ [AUTO.KEY]: value })
    } catch {
      showAutoError('保存失败，请重新加载 CoRead 扩展后再试')
    }
  }
  async function loadAutoSettings() {
    try {
      const data = await chrome.storage.local.get(AUTO.KEY)
      applyAutoSettings(data?.[AUTO.KEY])
    } catch {
      applyAutoSettings(null)
    }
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
      preview.title = ''
      preview.textContent = ''
      preview.dataset.error = 'false'
      status.textContent = ''
      return
    }
    const jobs = Object.values(state.jobs || {})
    const waiting = jobs.filter(j => j.status === 'waiting')
    const errors = waiting.filter(j => j.error)
    const unit = isXhs() ? '条笔记' : '支视频'
    // 被平台拦住（安全限制/要求登录）时自动检查已停，等用户点「立即检查」再试一次。
    const paused = state.paused ? (state.paused.reason || state.error || '平台要求处理') : ''
    const retryIssue = paused && state.error && state.error !== paused ? state.error : ''
    const issue = paused || state.error || (errors.length ? `${errors.length} ${unit}暂未读到：${errors[0].title}（${errors[0].error}）。稍后自动重试。` : '')
    const waitingForWindow = !paused && waiting.length > 0 && !AUTO.isWithinAutoReadWindow(autoSettings.schedule, new Date())
    const waitAt = waitingForWindow ? formatWaitAt(autoSettings.schedule) : ''
    const stateChip = paused ? '已暂停' : issue ? '需要处理' : waitingForWindow ? '等待定时' : waiting.length ? '' : '自动检查中'
    const title = state.title || el('label').textContent
    preview.textContent = stateChip ? `${title} · ${stateChip}` : title
    preview.title = state.title || state.id
    preview.dataset.error = String(!!issue)
    // 用“上次尝试”而不是“上次成功”：失败时也要让用户看见它确实在检查，而不是停在旧时间上。
    const attemptedAt = state.lastAttemptAt || state.checkedAt
    const time = attemptedAt ? new Date(attemptedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
    const preparingIds = [...(preparing.get(selectedSite()) || [])]
    const fetching = preparingIds.map(id => state.jobs?.[id]).find(Boolean)
    status.textContent = fetching ? `正在读取「${fetching.title || '收藏内容'}」${preparingIds.length > 1 ? ` 等 ${preparingIds.length} 项` : ''}…` : checkOutcome || (waitingForWindow
      ? `${waiting.length} ${unit}待处理${waitAt ? ' · ' + waitAt + ' 起' : ''}`
      : `${waiting.length ? waiting.length + ' ' + unit + '待处理 · ' : ''}${time ? (paused ? '上次尝试 ' : '') + time + (paused ? '' : ' 检查') : (paused ? '已暂停' : '')}`)
    if (issue) {
      error.textContent = paused
        ? `${issue}。${retryIssue ? '本次重试失败：' + retryIssue + '。' : ''}已暂停自动检查；先别连续重试，恢复后再点「立即检查」。`
        : issue + (state.error && !/重试|立即检查|启动|重新加载|登录后/.test(issue) ? '。可点「立即检查」重试。' : '')
      error.hidden = false
    }
  }
  async function run(operation) {
    if (working) return
    working = true
    checkOutcome = ''
    controls()
    const usage = operation === 'bind' && globalThis.CoreadUsage?.submit('favorite', selectedSite())
    const button = operation === 'bind' ? save : operation === 'check' ? check : null
    const oldText = button?.textContent
    if (button) button.textContent = operation === 'bind' ? '正在绑定…' : '正在检查…'
    error.hidden = true
    try {
      const result = await chrome.runtime.sendMessage({ action: 'coreadFavoriteBinding', operation,
        site: selectedSite(), input: input.value, includeExisting: existing.checked })
      if (!result?.ok) throw Error(result?.error || '后台未响应，请重新加载 CoRead 扩展')
      if (usage) globalThis.CoreadUsage?.emit('bind_ok', usage)
      if (operation === 'bind' || operation === 'unbind') editing = false
      if (operation === 'unbind') { input.value = ''; existing.checked = false }
      if (operation === 'check') checkOutcome = result.outcome || ''
      paint(result.state)
    } catch (e) {
      if (usage) globalThis.CoreadUsage?.emit('bind_failed', usage)
      error.textContent = String(e.message || e); error.hidden = false
    }
    finally {
      working = false
      if (button) button.textContent = operation === 'bind' ? (current ? '保存绑定' : '绑定收藏夹') : oldText
      controls()
    }
  }
  form.addEventListener('submit', event => { event.preventDefault(); if (input.value.trim()) void run('bind') })
  input.addEventListener('input', controls)
  async function selectSite() {
    const version = ++siteVersion
    const siteName = selectedSite()
    const [key] = platforms[siteName]
    checkOutcome = ''
    editing = false
    input.value = ''
    existing.checked = false
    const copy = SITE_COPY[selectedSite()]
    el('label').textContent = copy.label
    input.placeholder = copy.placeholder
    showCopy()
    paint(null)
    controls()
    // 先问后台要状态：后台会顺手确认本机服务，服务若已恢复就清掉上次留下的“未响应”旧错误。
    try {
      const result = await chrome.runtime.sendMessage({ action: 'coreadFavoriteBinding', operation: 'status', site: siteName })
      if (result?.ok) {
        if (version === siteVersion && !working) paint(result.state)
        return
      }
    } catch {}
    // 后台暂时没响应（例如刚更新还没唤醒）时，退回直接读本地记录。
    try {
      const data = await chrome.storage.local.get(key)
      if (version === siteVersion && !working) paint(data[key])
    } catch {
      if (version === siteVersion && !working) {
        error.textContent = '无法读取收藏夹设置，请重新加载 CoRead 扩展'
        error.hidden = false
      }
    }
  }
  site.addEventListener('change', selectSite)
  check.addEventListener('click', () => run('check'))
  remove.addEventListener('click', () => run('unbind'))
  edit.addEventListener('click', () => {
    editing = true
    input.value = current?.url || current?.id || ''
    existing.checked = false
    paint(current)
    controls()
    input.focus()
  })
  cancel.addEventListener('click', () => { editing = false; paint(current); check.focus() })
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && current && !working) { event.preventDefault(); editing = false; paint(current); edit.focus() }
  })
  pollMinutes.addEventListener('input', () => {
    paintPollHint(pollMinutes.value)
    paintAutoSummary()
  })
  pollMinutes.addEventListener('change', () => void saveAutoSettings())
  scheduleEnabled.addEventListener('change', () => {
    paintAutoSummary()
    if (scheduleEnabled.checked && (!scheduleStart.value || !scheduleEnd.value)) scheduleStart.focus()
    void saveAutoSettings()
  })
  scheduleStart.addEventListener('change', () => {
    paintAutoSummary()
    void saveAutoSettings()
  })
  scheduleEnd.addEventListener('change', () => {
    paintAutoSummary()
    void saveAutoSettings()
  })
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    if (changes[AUTO.KEY]) applyAutoSettings(changes[AUTO.KEY].newValue)
    const bindingChange = changes[platforms[selectedSite()][0]]
    if (bindingChange) {
      siteVersion++
      checkOutcome = ''
      paint(bindingChange.newValue)
    }
    let bindingChanged = false
    for (const [name, [key]] of Object.entries(platforms)) {
      if (!changes[key]) continue
      bindings.set(name, changes[key].newValue)
      bindingChanged = true
    }
    if ((bindingChanged || changes[AUTO.KEY]) && typeof paintVideoHistory === 'function') paintVideoHistory()
    if (bindingChanged && typeof refreshVideoHistory === 'function') void refreshVideoHistory()
  })
  chrome.runtime.onMessage?.addListener((msg, sender) => {
    if (msg?.action !== 'coreadFavoritePreparing' || sender.id !== chrome.runtime.id || sender.tab
      || !Object.hasOwn(platforms, msg.site)) return
      const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : (msg.id ? [String(msg.id)] : [])
      if (ids.length) preparing.set(msg.site, new Set(ids))
      else preparing.delete(msg.site)
    if (msg.site === selectedSite()) paint(current)
    if (typeof paintVideoHistory === 'function') paintVideoHistory()
  })
  for (const [name, [key]] of Object.entries(platforms)) {
    void chrome.storage.local.get(key).then(data => {
      if (!bindings.has(name)) bindings.set(name, data[key])
      if (typeof paintVideoHistory === 'function') {
        paintVideoHistory()
        if (data[key]) void refreshVideoHistory()
      }
    }).catch(() => {})
    void chrome.runtime.sendMessage({ action: 'coreadFavoriteBinding', operation: 'status', site: name }).then(result => {
      if (!result?.ok) return
      const ids = Array.isArray(result.preparingIds) ? result.preparingIds.map(String)
        : (result.preparingId ? [String(result.preparingId)] : [])
      if (ids.length) preparing.set(name, new Set(ids))
      else if (!preparing.has(name)) preparing.delete(name)
      if (name === selectedSite()) paint(current)
      if (typeof paintVideoHistory === 'function') paintVideoHistory()
    }).catch(() => {})
  }
  void loadAutoSettings()
  selectSite()
})()
