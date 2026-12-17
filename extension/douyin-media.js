(() => {
  if (window.CoReadDouyinMedia) return
  window.CoReadDouyinMedia = {
    request(id, timeout = 25000) {
      return new Promise(resolve => {
        const token = crypto.randomUUID()
        const finish = media => {
          clearTimeout(timer)
          window.removeEventListener('message', receive)
          resolve(media?.id === id ? media : null)
        }
        const receive = event => {
          if (event.source === window && event.data?.type === 'coread-douyin-media-response' &&
            event.data.token === token) finish(event.data.media)
        }
        const timer = setTimeout(() => finish(null), Number.isFinite(timeout) && timeout > 0 ? timeout : 25000)
        window.addEventListener('message', receive)
        window.postMessage({ type: 'coread-douyin-media-request', token, id }, location.origin)
      })
    },
  }
})()
