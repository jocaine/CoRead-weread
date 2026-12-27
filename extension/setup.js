import { readDesktopStatus } from './desktop-connection.js'
import { reportExtensionToHost, RECEIVER_URL } from './translate-protocol.js'
import { compareVersions, fetchDesktopRelease, prepareDesktopDownload, selectDesktopUpdate } from './desktop-update.js'
import { extensionReleaseNotes } from './release-notes.js'

const title = document.getElementById('title')
const status = document.getElementById('status')
const offline = document.getElementById('offline')
const ready = document.getElementById('ready')
const retry = document.getElementById('retry')
const installDownload = document.getElementById('install-download')
const installStatus = document.getElementById('install-status')
const installOpen = document.getElementById('install-open')
const showInstall = document.getElementById('show-install')
const checkUpdate = document.getElementById('check-update')
const updateStatus = document.getElementById('update-status')
const updateSection = document.getElementById('update')
const updateDownload = document.getElementById('update-download')
const updateDownloadStatus = document.getElementById('update-download-status')
const updateOpen = document.getElementById('update-open')
const { os } = await chrome.runtime.getPlatformInfo()
const extensionVersion = chrome.runtime.getManifest().version
// 这台浏览器之前连上过本机 CoRead 没有：决定离线页主按钮是「下载」还是「启动」。
let knownDesktop = false
try {
  knownDesktop = Boolean((await chrome.storage.local.get('setupDesktopSeen'))?.setupDesktopSeen)
} catch {}

const since = new URLSearchParams(location.search).get('since')
const sinceIsVersion = Boolean(since && /^\d+\.\d+\.\d+$/.test(since))
const notes = sinceIsVersion
  ? extensionReleaseNotes.filter(release => compareVersions(release.version, since) > 0)
  : extensionReleaseNotes

if (notes.length) {
  const versions = document.getElementById('release-versions')
  const changes = document.getElementById('release-changes')
  function showNotes(release) {
    for (const button of versions.children) {
      button.setAttribute('aria-pressed', String(button.textContent === release.version))
    }
    changes.replaceChildren(...release.changes.map(change => {
      const item = document.createElement('li')
      item.textContent = change
      return item
    }))
  }
  for (const release of notes) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = release.version
    button.addEventListener('click', () => showNotes(release))
    versions.append(button)
  }
  showNotes(notes[0])
  // 首次安装：更新内容收起，只留一个安静的可展开入口，不与「下载 Windows 程序」抢主操作。
  // 扩展升级后打开本页（?since=旧版本）：自动展开，直接看到这次改了什么。
  const details = document.getElementById('release-notes-details')
  if (details) {
    details.open = sinceIsVersion
    document.getElementById('release-notes-summary').textContent = sinceIsVersion ? '本次更新内容' : '查看本版更新内容'
  }
  document.getElementById('release-notes').hidden = false
}

function formatSize(bytes) {
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(bytes / 1e6)
}

function downloadFailure(code) {
  if (code === 'NETWORK_FAILED') return '网络错误'
  if (code === 'SERVER_FAILED') return '下载服务器出错'
  if (code === 'USER_CANCELED') return '已取消'
  return code || '下载中断'
}

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

async function waitForDownload(id, onProgress) {
  for (;;) {
    const [item] = await chrome.downloads.search({ id })
    if (!item) throw new Error('找不到下载记录')
    if (item.state === 'complete') return item
    if (item.state === 'interrupted') throw new Error(downloadFailure(item.error))
    onProgress(item)
    await sleep(500)
  }
}

// 下载统一走 Chrome 自己的下载：saveAs 会弹系统“另存为”，用户可以自己选文件夹。
// 这里不做浏览器内解压（便携包约 340 MB，整包进内存风险大），下载完把文件交给用户。
async function downloadRelease(release, statusEl, openButton) {
  const label = 'CoRead ' + release.version + '（' + formatSize(release.size) + ' MB）'
  statusEl.textContent = '正在下载 ' + label + '…'
  openButton.hidden = true
  // 先让发往发布源的请求带上本扩展的标识，否则整包会被 OSS 的 Bucket Policy 拒绝（403）。
  await prepareDesktopDownload()
  let id
  try {
    id = await chrome.downloads.download({
      url: release.url,
      filename: release.file,
      saveAs: true,
      conflictAction: 'uniquify',
    })
  } catch (error) {
    if (/cancel|取消/i.test(String(error?.message || ''))) { statusEl.textContent = '已取消下载。'; return null }
    throw error
  }
  if (!Number.isInteger(id)) { statusEl.textContent = '已取消下载。'; return null }

  const item = await waitForDownload(id, progress => {
    const total = Number(progress.totalBytes || 0)
    const received = Number(progress.bytesReceived || 0)
    statusEl.textContent = total > 0 && received > 0
      ? '正在下载 ' + label + '：' + formatSize(received) + ' / ' + formatSize(total) + ' MB'
      : '正在下载 ' + label + '…'
  })
  statusEl.textContent = '下载完成：' + String(item.filename || release.file).split(/[\\/]/).pop()
  openButton.hidden = false
  openButton.onclick = () => { chrome.downloads.show(item.id) }
  return item
}

if (os !== 'win') {
  title.textContent = '请在 Windows 上使用 CoRead'
  status.textContent = 'CoRead 需要配合 Windows 本机程序使用。'
} else {
  let checking = false
  let desktop
  let release
  let installBusy = false
  let updateBusy = false

  function showUpdate() {
    updateSection.hidden = true
    if (!desktop || !release) return
    const update = selectDesktopUpdate(release, desktop)
    if (!update) {
      const installed = desktop.desktopVersion
      updateStatus.textContent = compareVersions(installed, release.version) > 0
        ? 'Windows 程序 ' + installed + ' 比当前插件 ' + extensionVersion + ' 配套的 ' + release.version + ' 更新；若要同步，请更新插件。'
        : 'Windows 程序 ' + installed + ' 与当前插件 ' + extensionVersion + ' 配套。'
      return
    }
    if (updateDownload.dataset.version && updateDownload.dataset.version !== update.version) {
      updateDownloadStatus.textContent = ''
      updateOpen.hidden = true
    }
    updateDownload.textContent = '一键更新（' + formatSize(update.size) + ' MB）'
    updateStatus.textContent = update.installed
      ? '当前插件 ' + extensionVersion + ' 配套 Windows 程序 ' + update.version + '，本机是 ' + desktop.desktopVersion + '。'
      : '当前插件 ' + extensionVersion + ' 配套 Windows 程序 ' + update.version + '；本机版本无法识别，可下载这个版本。'
    updateSection.hidden = false
  }

  async function refreshUpdate() {
    if (checkUpdate.disabled) return
    checkUpdate.disabled = true
    updateStatus.textContent = '正在检查 Windows 更新…'
    try {
      release = await fetchDesktopRelease(extensionVersion)
      showUpdate()
    } catch {
      release = null
      updateSection.hidden = true
      updateStatus.textContent = '暂时无法检查 Windows 更新，请稍后重试。'
    } finally {
      checkUpdate.disabled = false
    }
  }

  async function downloadInstall() {
    if (installBusy) return
    installBusy = true
    installDownload.disabled = true
    installStatus.textContent = '正在获取下载信息…'
    try {
      let manifest
      try {
        manifest = await fetchDesktopRelease(extensionVersion)
      } catch {
        installStatus.textContent = '暂时无法获取下载信息，请检查网络后重试。'
        return
      }
      try {
        await downloadRelease(manifest, installStatus, installOpen)
      } catch (error) {
        installStatus.textContent = '下载失败：' + (error?.message || '请稍后重试')
      }
    } finally {
      installBusy = false
      installDownload.disabled = false
    }
  }

  // 让「电脑上的后端」自己去更新：扩展只发一个 POST，receiver 拉起 self-update.ps1 的更新窗口。
  // 返回 false（旧版后端没有这个接口 / 开发目录）时，调用方退回原来的"浏览器下载 zip + 拖给 Update-CoRead.cmd"。
  async function startDesktopSelfUpdate() {
    try {
      const response = await fetch(RECEIVER_URL + '/desktop/self-update', {
        method: 'POST',
        cache: 'no-store',
        signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) return false
      const result = await response.json().catch(() => null)
      return Boolean(result?.ok)
    } catch {
      return false
    }
  }

  async function downloadUpdate() {
    if (updateBusy || !desktop || !release) return
    const update = selectDesktopUpdate(release, desktop)
    if (!update) return
    updateBusy = true
    updateDownload.disabled = true
    updateDownload.dataset.version = update.version
    try {
      updateDownloadStatus.textContent = '正在启动更新…'
      updateOpen.hidden = true
      if (await startDesktopSelfUpdate()) {
        updateDownloadStatus.textContent = '已开始更新：请在电脑上弹出的 CoRead 更新窗口里确认。更新会先保存当前对话，再替换并重启 CoRead。'
        return
      }
      updateDownloadStatus.textContent = ''
      await downloadRelease(update, updateDownloadStatus, updateOpen)
    } catch (error) {
      updateDownloadStatus.textContent = '下载失败：' + (error?.message || '请稍后重试')
    } finally {
      updateBusy = false
      updateDownload.disabled = false
    }
  }

  async function refresh() {
    if (checking || document.hidden) return
    checking = true
    retry.disabled = true
    try {
      const previous = desktop
      desktop = await readDesktopStatus()
      if (previous !== undefined && Boolean(previous) === Boolean(desktop) &&
          previous?.desktopVersion === desktop?.desktopVersion) return
      if (desktop && !knownDesktop) {
        knownDesktop = true
        try { await chrome.storage.local.set({ setupDesktopSeen: true }) } catch {}
      }
      title.textContent = desktop ? 'CoRead 已连接' : '连接 CoRead'
      status.textContent = desktop
        ? (desktop.desktopVersion ? 'Windows 程序 ' + desktop.desktopVersion : '本机程序已启动，当前版本无法识别。')
        : knownDesktop ? 'CoRead 现在没有运行。' : '还没有连上这台电脑上的 CoRead。'
      if (!desktop && offline.hidden) offline.dataset.mode = knownDesktop ? 'known' : 'new'
      offline.hidden = Boolean(desktop)
      ready.hidden = !desktop
      if (desktop) {
        if (!previous) void reportExtensionToHost()
        if (release) showUpdate()
        else void refreshUpdate()
      }
    } finally {
      checking = false
      retry.disabled = false
    }
  }

  checkUpdate.addEventListener('click', refreshUpdate)
  installDownload.addEventListener('click', () => { void downloadInstall() })
  updateDownload.addEventListener('click', () => { void downloadUpdate() })
  retry.addEventListener('click', refresh)
  showInstall?.addEventListener('click', () => {
    offline.dataset.mode = 'new'
    installDownload.focus()
  })
  document.addEventListener('visibilitychange', refresh)
  setInterval(refresh, 3000)
  void refresh()
}
