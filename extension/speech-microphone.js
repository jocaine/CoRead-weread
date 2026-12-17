const button = document.getElementById('allow')
const status = document.getElementById('status')

button.onclick = async () => {
  button.disabled = true
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stream.getTracks().forEach(track => track.stop())
    status.textContent = '麦克风已开启。返回侧栏，再点一次「语音输入」即可录音。'
    const tab = await chrome.tabs.getCurrent()
    if (tab?.id) {
      button.textContent = '返回侧栏'
      button.disabled = false
      button.onclick = () => chrome.tabs.remove(tab.id)
    }
  } catch {
    status.textContent = '麦克风无法开启。请检查 Chrome 的麦克风权限和 Windows 的输入设备。'
    button.disabled = false
  }
}
