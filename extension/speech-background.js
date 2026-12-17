/* global localSpeech */
const RECEIVER = 'http://127.0.0.1:7239'
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.action !== 'coreadTranscribeFavorite' || sender.tab || sender.id !== chrome.runtime.id) return
  localSpeech.transcribeVideo(message.media, message.key).then(
    result => respond(result),
    error => respond({ error: error.message }),
  )
  return true
})
