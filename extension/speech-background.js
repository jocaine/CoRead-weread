/* global localSpeech */
const RECEIVER = 'http://127.0.0.1:7239'
const activeSpeech = new Map()
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.tab || sender.id !== chrome.runtime.id || !message?.taskId) return
  const { taskId } = message
  if (message.action === 'coreadStopFavoriteSpeech') {
    activeSpeech.get(taskId)?.abort()
    respond({ ok: true })
    return
  }
  if (message.action !== 'coreadTranscribeFavorite') return
  const controller = new AbortController()
  activeSpeech.set(taskId, controller)
  localSpeech.transcribeVideo(message.media, message.key, controller.signal).then(
    result => respond(result),
    error => respond({ error: error.message }),
  ).finally(() => activeSpeech.delete(taskId))
  return true
})
