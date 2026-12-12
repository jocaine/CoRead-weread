export async function publishOnwardProgress(progress) {
  // 显示失败不阻断阅读本身，阅读器重连时可取最近一份位置。
  try {
    await fetch('http://127.0.0.1:' + Number(process.env.COREAD_PORT || 7239) + '/onward-progress', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(progress), signal: AbortSignal.timeout(2000),
    })
  } catch {}
}

/** 向打开的 PDF 阅读器按需取下一批原文；停止时同时取消等待。 */
export async function fetchOnwardPage(position, { checkStop = () => {} } = {}) {
  const controller = new AbortController()
  let stopped
  const timer = setInterval(() => {
    try { checkStop() } catch (e) { stopped = e; controller.abort() }
  }, 150)
  const timeout = setTimeout(() => controller.abort(), 22000)
  try {
    checkStop()
    const port = Number(process.env.COREAD_PORT || 7239)
    const response = await fetch('http://127.0.0.1:' + port + '/reader-onward', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(position), signal: controller.signal,
    })
    const value = await response.json()
    checkStop()
    if (!response.ok || value.error) throw Error(value.error || '无法取得 PDF 后续正文。')
    return value
  } catch (e) {
    if (stopped) throw stopped
    if (e.name === 'AbortError') throw Error('PDF 阅读器未响应，请保持这本书打开后重试。')
    throw e
  } finally {
    clearInterval(timer)
    clearTimeout(timeout)
  }
}
