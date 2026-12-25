/** 后台（service worker）没有音频解码能力：临时开扩展自己的隐藏文档，复用手动代读的下载与转写。 */
// 各平台共用一个页面。只把开关页面的操作排队，不把不同视频的识别排成串。
let users = 0
let lifecycle = Promise.resolve()
function useDocument(open) {
  const next = lifecycle.then(async () => {
    if (open) {
      if (!users && !await chrome.offscreen.hasDocument()) {
        await chrome.offscreen.createDocument({ url: 'speech-background.html', reasons: ['BLOBS'],
          justification: '下载并解码收藏视频的音频，交给语音识别转写' })
      }
      users++
    } else if (--users === 0) await chrome.offscreen.closeDocument().catch(() => {})
  })
  lifecycle = next.catch(() => {})
  return next
}

export async function transcribeOffscreen(media, key, failureMessage = '视频转写失败', signal) {
  signal?.throwIfAborted()
  const taskId = crypto.randomUUID()
  const stop = () => {
    chrome.runtime.sendMessage({ action: 'coreadStopFavoriteSpeech', taskId }).catch(() => {})
  }
  await useDocument(true)
  try {
    signal?.throwIfAborted()
    signal?.addEventListener('abort', stop, { once: true })
    const result = await chrome.runtime.sendMessage({ action: 'coreadTranscribeFavorite', media, key, taskId })
    signal?.throwIfAborted()
    if (!result?.text?.trim()) throw Error(result?.error || failureMessage)
    return result
  } finally {
    signal?.removeEventListener('abort', stop)
    await useDocument(false)
  }
}
