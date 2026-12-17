// 页面最早加载时监听它自己的详情/推荐响应，按作品编号保留音轨与图文数据。
(() => {
  if (window.__coreadDouyinMedia) return
  window.__coreadDouyinMedia = true
  const entries = new Map()
  const imageHost = url => typeof url === 'string' && /^https:\/\/[^/]+\.douyinpic\.com\//.test(url)
  function pickImageUrl(image) {
    if (typeof image === 'string') return imageHost(image) ? image : ''
    // 抖音同一个图给一组 URL，最后一张通常是原图；逐张只留一张，避免同一张图被 OCR 两次。
    for (const list of [image?.url_list, image?.download_url_list]) {
      if (!Array.isArray(list)) continue
      for (let i = list.length - 1; i >= 0; i--) {
        if (imageHost(list[i])) return list[i]
      }
    }
    return ''
  }
  function noteImages(value) {
    const urls = []
    const seen = new Set()
    for (const list of [value.images, value.image_post_info?.images]) {
      for (const image of Array.isArray(list) ? list : []) {
        const url = pickImageUrl(image)
        if (!url || seen.has(url)) continue
        seen.add(url)
        urls.push(url)
      }
    }
    return urls.slice(0, 30)
  }
  function hasPlayableVideo(video) {
    return !!(video && [video.play_addr_h264, video.play_addr, video.download_addr]
      .some(source => Array.isArray(source?.url_list) && source.url_list.length))
  }
  function noteTitle(value) {
    return (String(value.desc || value.caption || '')
      .split(/\r?\n/).map(line => line.trim()).find(Boolean) || '').slice(0, 200)
  }
  function collect(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12) return
    const awemeId = /^\d{15,25}$/.test(value.aweme_id || '') ? String(value.aweme_id) : ''
    if (awemeId) {
      const video = value.video && typeof value.video === 'object' ? value.video : null
      const images = noteImages(value)
      const awemeType = Number(value.aweme_type)
      const imageNote = awemeType === 2 || awemeType === 68 || (images.length > 0 && !hasPlayableVideo(video))
      const previous = entries.get(awemeId)
      const owner = String(value.author?.nickname || previous?.owner || '')
      if (imageNote) {
        // 图文用作品详情里的图片 + 描述；没有图片的残缺响应不要覆盖已经拿到的完整结果。
        const nextImages = images.length ? images : previous?.images || []
        if (!nextImages.length) return
        entries.set(awemeId, {
          id: awemeId, kind: 'note',
          title: noteTitle(value) || previous?.title || '',
          text: String(value.desc || value.caption || previous?.text || ''),
          images: nextImages,
          cover: images[0] || previous?.cover || '',
          owner,
          duration: 0,
          audioAddresses: [],
          videoAddresses: [],
        })
        if (entries.size > 60) entries.delete(entries.keys().next().value)
        return
      }
      if (!video) return
      const cover = [video.cover, video.origin_cover, video.dynamic_cover]
        .flatMap(source => Array.isArray(source?.url_list) ? source.url_list : [])
        .find(imageHost)
      const tracks = (Array.isArray(video.bit_rate_audio) ? video.bit_rate_audio : []).map(track => track.audio_meta)
        .filter(track => track?.media_type === 'audio')
        .sort((a, b) => (a.bitrate || Infinity) - (b.bitrate || Infinity))
      const addresses = tracks.flatMap(track => [track.url_list?.main_url, track.url_list?.backup_url])
        .filter(url => typeof url === 'string' && /^https:\/\/[^/]+\.douyinvod\.com\//.test(url))
      // 分离播放时 <video>.currentSrc 可能只有 blob:。从同一作品的详情取可直接访问的备选媒体。
      const videoAddresses = [video.play_addr_h264, video.play_addr, video.download_addr]
        .flatMap(source => Array.isArray(source?.url_list) ? source.url_list : [])
        .filter(url => typeof url === 'string' && /^https:\/\/[^/]+\.douyinvod\.com\//.test(url))
      if (addresses.length || videoAddresses.length) {
        entries.set(awemeId, { id: awemeId, kind: 'video',
          audioAddresses: addresses.length ? addresses : previous?.audioAddresses || [],
          videoAddresses: videoAddresses.length ? videoAddresses : previous?.videoAddresses || [],
          cover: cover || previous?.cover || '',
          title: value.desc || previous?.title || '', duration: Number(video.duration || value.duration) / 1000,
          owner, text: '', images: [] })
        if (entries.size > 60) entries.delete(entries.keys().next().value)
      }
      return
    }
    for (const child of Object.values(value)) collect(child, depth + 1)
  }
  const originalFetch = window.fetch
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args)
    const url = response.url
    if (url.startsWith(location.origin + '/aweme/') &&
      (response.headers.get('content-type')?.includes('json') || /\/(?:detail|feed)\//.test(new URL(url).pathname))) {
      void response.clone().json().then(collect).catch(() => {})
    }
    return response
  }
  const open = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (...args) {
    this.addEventListener('load', () => {
      if (!this.responseURL.includes('/aweme/')) return
      try { collect(this.responseType === 'json' ? this.response : JSON.parse(this.responseText)) } catch {}
    }, { once: true })
    return open.apply(this, args)
  }
  window.addEventListener('message', async event => {
    const request = event.data
    if (event.source !== window || request?.type !== 'coread-douyin-media-request' ||
      !/^\d{15,25}$/.test(request.id || '') || typeof request.token !== 'string') return
    if (!entries.has(request.id)) {
      try {
        const raw = document.getElementById('RENDER_DATA')?.textContent
        if (raw) collect(JSON.parse(decodeURIComponent(raw)))
      } catch {}
      // 扩展更新前已经打开的页面，复用本页已发送的详情请求。
      const urls = performance.getEntriesByType('resource').map(entry => entry.name)
        .filter(url => url.startsWith(location.origin + '/aweme/') && /\/detail\/|\/feed\//.test(new URL(url).pathname))
        .slice(-4)
      for (const url of urls) {
        if (entries.has(request.id)) break
        try {
          const response = await originalFetch.call(window, url, { credentials: 'include', signal: AbortSignal.timeout(5000) })
          if (response.ok) collect(await response.json())
        } catch {}
      }
    }
    const media = entries.get(request.id)
    window.postMessage({ type: 'coread-douyin-media-response', token: request.token,
      media: media ? { id: media.id, kind: media.kind || 'video', title: media.title, duration: media.duration,
        cover: media.cover, owner: media.owner || '', text: media.text || '', images: media.images || [],
        addresses: [...new Set([...media.audioAddresses, ...media.videoAddresses])] } : null }, location.origin)
  })
})()
