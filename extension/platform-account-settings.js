(() => {
  const page = document.getElementById('nb-favorite-binding')
  const toolbox = document.getElementById('toolbox')
  const panel = document.getElementById('nb-platform-accounts')
  const refresh = panel.querySelector('[data-account-refresh]')
  const rows = [...panel.querySelectorAll('[data-account-site]')]
  const AUTO_REFRESH_TTL_MS = 5 * 60 * 1000
  let timer
  let panelOpen = false
  let lastRefreshAt = 0
  const isOpen = () => toolbox.classList.contains('on') && !page.hidden
  const visible = () => isOpen() && !document.hidden

  function paint(row, account) {
    const status = row.querySelector('[role="status"]')
    const retry = row.querySelector('[data-account-retry]')
    const login = row.querySelector('[data-account-login]')
    row.dataset.state = account.state
    const labels = { 'signed-in': account.name ? '已登录 · ' + account.name : '已登录',
      'signed-out': '未登录', waiting: '等待完成网站登录', unknown: '无法确认登录状态' }
    status.textContent = labels[account.state]
    status.title = status.textContent
    // 状态检查不出来（网页改版、检查脚本没跑起来等）时不能只给「重试」：
    // 登录入口必须一直在，否则用户被卡在「无法确认」里反复重试。
    retry.hidden = account.state !== 'unknown'
    login.hidden = account.state === 'signed-in'
    login.textContent = account.state === 'waiting' ? '返回登录页' : '登录'
    const site = row.querySelector('.nb-platform-account > span')?.textContent || ''
    retry.setAttribute('aria-label', '重试检查' + site + '登录状态')
    login.setAttribute('aria-label', login.textContent + ' ' + site)
  }

  async function request(row, operation) {
    if (row.dataset.busy === 'true') return
    row.dataset.busy = 'true'
    const buttons = [...row.querySelectorAll('button')]
    for (const button of buttons) button.disabled = true
    if (!row.dataset.state || operation === 'refresh') row.querySelector('[role="status"]').textContent = '正在检查…'
    try {
      const result = await chrome.runtime.sendMessage({ action: 'coreadPlatformAccount',
        operation, site: row.dataset.accountSite })
      paint(row, result?.ok ? result.account : { state: 'unknown' })
    } catch { paint(row, { state: 'unknown' }) }
    finally {
      row.dataset.busy = 'false'
      for (const button of buttons) button.disabled = false
      schedule()
    }
  }

  function schedule() {
    clearTimeout(timer)
    if (!visible()) return
    const waiting = rows.filter(row => row.dataset.state === 'waiting')
    if (!waiting.length) return
    timer = setTimeout(() => {
      if (!visible()) return
      for (const row of waiting) void request(row, 'status')
    }, 4000)
  }

  function refreshAll(force = false) {
    if (!visible()) return
    if (!force && Date.now() - lastRefreshAt < AUTO_REFRESH_TTL_MS) return
    lastRefreshAt = Date.now()
    for (const row of rows) void request(row, 'refresh')
  }
  for (const row of rows) {
    row.querySelector('[data-account-retry]').addEventListener('click', () => request(row, 'refresh'))
    row.querySelector('[data-account-login]').addEventListener('click', () => request(row, 'login'))
  }
  refresh.addEventListener('click', () => refreshAll(true))
  document.addEventListener('visibilitychange', schedule)
  function syncPanel() {
    const open = isOpen()
    if (open && !panelOpen) refreshAll()
    panelOpen = open
    schedule()
  }
  const visibility = new MutationObserver(syncPanel)
  visibility.observe(toolbox, { attributes: true, attributeFilter: ['class'] })
  visibility.observe(page, { attributes: true, attributeFilter: ['hidden'] })
  syncPanel()
})()
