/** 后台（service worker）没有音频解码能力：临时开扩展自己的隐藏文档，复用手动代读的下载与转写。 */
export async function transcribeOffscreen(media, key, failureMessage = '视频转写失败') {
  if (!await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.createDocument({ url: 'speech-background.html', reasons: ['BLOBS'],
      justification: '下载并解码收藏视频的音频，交给语音识别转写' })
  }
  try {
    const result = await chrome.runtime.sendMessage({ action: 'coreadTranscribeFavorite', media, key })
    if (!result?.text?.trim()) throw Error(result?.error || failureMessage)
    return result
  } finally {
    await chrome.offscreen.closeDocument().catch(() => {})
  }
}
