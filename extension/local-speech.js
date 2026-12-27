/* global RECEIVER, showToast */
const localSpeech = (() => {
  // 视频转写按 110 秒分段上传，时长不再由语音接口的单次上限限制。
  // 仅整文件兼容路径设 512 MiB 上限，避免异常地址把扩展内存拖垮。
  const maxMediaBytes = 512 * 1024 * 1024
  // 只有抖音和 B 站的视频会走语音转写。下载地址来自各自播放接口，
  // 这里仍限定媒体站域名，避免把任意地址当成音轨去下载。
  // B 站的 PCDN 域名会轮换；追不上时播放接口还会给出 *.bilivideo.com 的备用地址。
  const mediaHosts = {
    douyin: /(^|\.)(douyinvod\.com|douyinstatic\.com|douyinpic\.com)$/i,
    bilibili: /(^|\.)(bilivideo\.com|bilivideo\.cn|akamaized\.net|mountaintoys\.cn|szbdyd\.com|nexusedgeio\.com)$/i,
  }
  function videoSiteOfKey(key) {
    if (/^video_dy_(?:\d{15,25}|feed_[a-f0-9]{24})$/.test(key)) return 'douyin'
    if (/^video_BV[0-9A-Za-z]+(?:_p[1-9]\d*)?$/.test(key)) return 'bilibili'
    return ''
  }
  let recording
  let microphoneBusy = false
  let microphoneAborted = false
  const videoJobs = new Map()

  /**
   * 麦克风转写写进输入框（或自动发送）前，把服务的分段换行接回同一句话。
   * 本地识别每遇到停顿就切一段，每段各占一行（worker 用 '\n' 串起来）；
   * 换行只是分段时间轴的分隔符，不是用户说的话，原样放进输入框会让一句话被拆成多行。
   * 中文/全角标点之间直接相接，明文两边都是西文可见字符时补一个空格。
   */
  function joinDictationText(value) {
    const text = String(value || '').trim()
    return text.replace(/[ \t]*\r?\n+[ \t]*/g, (match, offset, whole) => {
      const before = whole[offset - 1] || ''
      const after = whole[offset + match.length] || ''
      return /[\x21-\x7E]/.test(before) && /[\x21-\x7E]/.test(after) ? ' ' : ''
    })
  }

  async function transcriptCache(key, input, signal) {
    if (!key) throw Error('无法确认视频编号，请重新打开视频')
    const response = await fetch(RECEIVER + '/video-transcript?key=' + encodeURIComponent(key), input ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    } : { signal })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result || !Object.hasOwn(result, 'transcript')) {
      throw Error(result?.error || '请重启 CoRead 主程序，以启用视频字幕缓存')
    }
    return result.transcript
  }

  async function cachedVideo(key, load, signal) {
    signal?.throwIfAborted()
    if (videoJobs.has(key)) return videoJobs.get(key)
    const run = async () => {
      const saved = await transcriptCache(key, undefined, signal)
      signal?.throwIfAborted()
      if (saved) return saved
      const transcript = await load()
      signal?.throwIfAborted()
      if (!transcript) return null
      const complete = await transcriptCache(key, transcript)
      if (globalThis.indexedDB) {
        try { await (await import('./video-transcript-parts.js')).forgetParts(key) } catch {}
      }
      return complete
    }
    // 同一视频被侧栏和收藏队列同时打开时，只转写一次。
    const job = (globalThis.navigator?.locks
      ? navigator.locks.request('coread-video-' + key, { signal }, run)
      : run()).finally(() => videoJobs.delete(key))
    videoJobs.set(key, job)
    return job
  }

  async function request(route, body, type = 'application/json', signal) {
    signal?.throwIfAborted()
    const options = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': type },
      body: type === 'application/json' ? JSON.stringify(body) : body,
    }
    if (signal) options.signal = signal
    const response = await fetch(RECEIVER + '/speech/' + route, options)
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      throw Error(error?.error || '语音功能暂不可用，请确认本机 CoRead 已启动并更新。')
    }
    return response.json()
  }

  async function prepare(status = null) {
    status ??= await request('status')
    if (status.ready) return true
    if (typeof window !== 'undefined' && typeof window.CoreadOpenSpeechRecognition === 'function') {
      window.CoreadOpenSpeechRecognition()
    }
    if (typeof showToast === 'function') showToast('请在「模型配置 → 语音识别」完成设置后再试', true)
    return false
  }

  async function decodeRecording(media, signal) {
    signal?.throwIfAborted()
    if (media.byteLength > maxMediaBytes) throw Error('媒体文件超过 512 MiB。')
    const context = new AudioContext()
    let audio
    try {
      audio = await context.decodeAudioData(media)
    } catch {
      throw Error('这段音频无法读取，请重试。')
    } finally {
      await context.close()
    }
    signal?.throwIfAborted()
    if (!audio.duration) throw Error('这段音频没有可识别的时长。')
    const mono = new OfflineAudioContext(1, Math.ceil(audio.duration * 16000), 16000)
    const source = mono.createBufferSource()
    source.buffer = audio
    source.connect(mono.destination)
    source.start()
    const samples = (await mono.startRendering()).getChannelData(0)
    signal?.throwIfAborted()
    const pcm = new DataView(new ArrayBuffer(samples.length * 2))
    for (let i = 0; i < samples.length; i++) {
      pcm.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true)
    }
    return pcm.buffer
  }

  async function transcribe(media, signal) {
    const result = await request('transcribe', await decodeRecording(media, signal), 'application/octet-stream', signal)
    if (!result.text) throw Error('这段音频里没有识别到人声。')
    return result
  }

  async function prepareVideoAddress(address, site) {
    const label = site === 'bilibili' ? 'B 站' : '抖音'
    const url = new URL(address)
    // B 站 PCDN 的音频地址自带端口（实测 8082 / 4483），所以只对抖音要求默认端口。
    if (url.protocol !== 'https:' || url.username || url.password || !mediaHosts[site]?.test(url.hostname) ||
        (site === 'douyin' && url.port)) {
      throw Error(site === 'bilibili' ? '这个视频没有可直接读取的 B 站音轨地址。'
        : '这个视频没有可直接读取的抖音媒体地址。')
    }
    const prepared = await chrome.runtime.sendMessage({ action: 'coreadPrepareVideoDownload', site })
    if (!prepared?.ok) throw Error('下载来源信息未能设置，请重新加载 CoRead 扩展。' + (prepared?.error || ''))
    return { label, url }
  }

  async function downloadVideo(address, site, signal) {
    const { label, url } = await prepareVideoAddress(address, site)
    let response
    try {
      signal?.throwIfAborted()
      const timeout = AbortSignal.timeout(90_000)
      response = await fetch(url, { credentials: 'omit', cache: 'no-store', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    } catch (error) {
      signal?.throwIfAborted()
      throw Error(error.name === 'TimeoutError' ? label + '媒体下载超过 90 秒，请重试。'
        : label + '媒体请求未完成，可能是网络失败或地址发生跳转。')
    }
    const declaredBytes = Number(response.headers.get('content-length'))
    if (response.status !== 200 || !response.body || declaredBytes > maxMediaBytes) {
      await response.body?.cancel()
      if (response.status !== 200) throw Error(label + '媒体下载失败：HTTP ' + response.status + '（服务器返回的状态编号）。')
      if (!response.body) throw Error(label + '媒体下载未返回文件内容。')
      throw Error(label + '媒体文件大小为 ' + declaredBytes + ' 字节，超过 536870912 字节（512 MiB）限制。')
    }
    const reader = response.body.getReader()
    const chunks = []
    let length = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        signal?.throwIfAborted()
        if (done) break
        length += value.length
        if (length > maxMediaBytes) throw Error(label + '媒体文件超过 512 MiB。')
        chunks.push(value)
      }
      return await new Blob(chunks).arrayBuffer()
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  async function videoText(tabId, url, key, options = {}) {
    return cachedVideo(key, () => readVideoText(tabId, url, key, options), options.signal)
  }

  async function readVideoText(tabId, url, key, options) {
    if (/^video_BV/.test(key)) return readBiliVideoText(tabId, url, key, options)
    const id = key.match(/^video_dy_(\d{15,25})$/)?.[1]
    const [entry] = await chrome.scripting.executeScript({
      target: { tabId }, args: [url, id],
      func: async (expected, id) => {
        if (location.href !== expected) return null
        const media = id ? await window.CoReadDouyinMedia?.request(id) : null
        if (location.href !== expected) return null
        const player = window.CoReadVideoUrl?.douyinPlayer()
        const matchingPlayer = player && (!id || player.id === id) ? player : null
        return media ? { ...media, address: matchingPlayer?.address } : matchingPlayer
      },
    })
    let media = entry?.result
    options.signal?.throwIfAborted()
    if (!media?.addresses?.length && !media?.address) {
      if (!id) throw Error('当前播放页没有给出可识别的视频编号，请打开视频的独立页面后再试。')
      const current = await chrome.tabs.get(tabId).catch(() => null)
      if (current?.url !== url) throw Error('视频已切换，请在当前视频重新发起代读。')
      const result = await chrome.runtime.sendMessage({ action: 'coreadDouyinMediaFallback', id })
      if (!result?.media) throw Error(result?.error || '抖音的播放页和独立视频页都未返回可读取的音频。')
      media = result.media
    }
    return transcribeAddresses(media, 'douyin', key, options)
  }

  /**
   * B 站视频没有可用字幕时走这里：向当前视频页要播放接口里的独立音轨，
   * 再交给和抖音同一条下载、解码、识别流程。
   */
  async function readBiliVideoText(tabId, url, key, options) {
    const match = key.match(/^video_(BV[0-9A-Za-z]+)(?:_p([1-9]\d*))?$/)
    if (!match) throw Error('B 站视频编号无效')
    const bvid = match[1]
    const p = Number(match[2]) || 1
    const current = await chrome.tabs.get(tabId).catch(() => null)
    if (!current || current.url !== url) throw Error('视频已切换，请在当前视频重新发起代读。')
    let media
    try {
      media = await chrome.tabs.sendMessage(tabId, { action: 'coreadVideoAudio', video: { bvid, p } })
    } catch {
      throw Error('视频页还没接上 CoRead，请刷新视频页后重试。')
    }
    if (!media?.ok || !Array.isArray(media.addresses) || !media.addresses.length) {
      throw Error(media?.error || 'B 站没有给这支视频提供可直接读取的音轨。')
    }
    return transcribeAddresses(media, 'bilibili', key, options)
  }

  async function transcribeAddresses(media, site, key, options) {
    const signal = options?.signal
    const status = await request('status', undefined, undefined, signal)
    signal?.throwIfAborted()
    if (!status.ready) {
      if (!options || options.background) throw Error('请先在「模型配置 → 语音识别」准备好识别方式（使用对话模型、本机模型或其他 API）')
      await prepare(status)
      return null
    }
    const duration = Number(media.duration) || 0
    const provider = status.provider === 'local' ? 'local' : status.provider === 'custom' ? 'custom' : 'deepseek'
    const legacy = !status.videoChunkSeconds
    if (legacy && duration > 1800) throw Error('长视频转写需要更新并重启 CoRead 主程序。')
    if (duration > 1800 && provider !== 'local' && options?.confirmCloud &&
        !await options.confirmCloud(duration)) return null

    signal?.throwIfAborted()
    let resume
    if (!legacy && globalThis.indexedDB) {
      const { videoParts } = await import('./video-transcript-parts.js')
      resume = await videoParts(key, provider)
    }
    const addresses = new Set([...(media.addresses || []), media.address])
    const errors = new Set()
    const info = { title: media.title, cover: media.cover || '', duration }
    for (const address of addresses) {
      signal?.throwIfAborted()
      if (!address?.startsWith('https://')) continue
      const texts = []
      const segments = []
      let started = false
      const onChunk = async (buffer, start) => {
        signal?.throwIfAborted()
        started = true
        const send = () => request('video-chunk/' + provider, buffer, 'application/octet-stream', signal)
        const result = await (resume ? resume(buffer, start, send) : send())
        signal?.throwIfAborted()
        if (result.text) texts.push(result.text)
        for (const segment of result.segments || []) {
          segments.push({ ...segment, start: segment.start + start, end: segment.end + start })
        }
        options?.progress?.(start + buffer.byteLength / 32000, duration)
      }
      try {
        if (legacy || typeof AudioDecoder === 'undefined') {
          const mediaBytes = await downloadVideo(address, site, signal)
          if (legacy) {
            started = true
            return { ...info, ...await transcribe(mediaBytes, signal) }
          }
          const pcm = await decodeRecording(mediaBytes, signal)
          const size = 110 * 32000
          for (let i = 0; i < pcm.byteLength; i += size) await onChunk(pcm.slice(i, i + size), i / 32000)
        } else {
          const { url } = await prepareVideoAddress(address, site)
          const { transcribeVideoUrl } = await import('./video-stream-transcriber.js')
          await transcribeVideoUrl(url.toString(), { onChunk, expectedDuration: duration, signal })
        }
        if (!texts.length) throw Error('这段音频里没有识别到人声。')
        return { ...info, text: texts.join('\n'), segments }
      } catch (failure) {
        signal?.throwIfAborted()
        // 识别开始后换另一个音源可能重复计费。只在第一段之前自动换地址。
        if (started) throw failure
        errors.add(failure.message.replace(/https?:\/\/\S+/g, '媒体地址'))
      }
    }
    throw Error(errors.size ? [...errors].join('；') : '暂未取得这条视频的音频地址，请刷新视频后重试')
  }

  /**
   * 点麦克风按钮或按语音快捷键。
   * @param {{autoSend?: boolean, onTranscribed?: (text: string) => void}} [options]
   *   autoSend = 转写完成后交给 onTranscribed 自动提交（懒人模式）；不传则只把文字放进输入框。
   */
  async function microphone(input, button, options = {}) {
    if (recording) { recording.stop(); return }
    if (microphoneBusy) return
    microphoneAborted = false
    microphoneBusy = true
    // 同一个页面里可能有两个都要显示状态的语音落点（阅读器的评论框 / 代读确认框）：
    // 调用方可用 statusId 指定自己的状态条，避免抢到别人的那个。
    const status = document.getElementById(typeof options.statusId === 'string' ? options.statusId : 'speech-mic-status')
    const [statusLabel, clock] = status?.children || []
    const [micIcon, stopIcon] = button ? button.querySelectorAll('svg') : []
    // 顶部浮层：侧栏里任何位置都能看见「正在听 / 正在识别」。
    const indicator = document.getElementById('voice-indicator')
    const indicatorText = document.getElementById('voice-indicator-text')
    const indicatorTime = document.getElementById('voice-indicator-time')
    function paint(state, text = '') {
      button.dataset.state = state
      button.disabled = state === 'busy'
      const label = state === 'recording' ? '结束录音' : text || '语音输入'
      button.setAttribute('aria-label', label)
      button.title = label
      micIcon?.toggleAttribute('hidden', state === 'recording')
      stopIcon?.toggleAttribute('hidden', state !== 'recording')
      if (status && statusLabel) {
        status.hidden = !text
        statusLabel.textContent = text
        if (clock) clock.textContent = state === 'recording' ? ' · 00:00' : ''
      }
      if (indicator) {
        indicator.hidden = !(state === 'recording' || state === 'busy')
        indicator.dataset.state = state
        if (indicatorText) {
          // 与输入框里那枚小状态用同一套文案；顶部浮层只是更醒目，不另说一套话。
          indicatorText.textContent = text || (state === 'recording' ? '正在聆听…' : '正在准备…')
        }
        if (indicatorTime) indicatorTime.textContent = state === 'recording' ? '00:00' : ''
      }
    }
    paint('busy')
    let stream
    let transcribedText = ''
    try {
      if (!await prepare()) return
      const hasConversation = typeof effectiveBook === 'function'
      const conversation = hasConversation ? effectiveBook()?.base : null
      const permission = await navigator.permissions.query({ name: 'microphone' }).catch(() => null)
      if (permission?.state === 'prompt') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('speech-microphone.html') })
        return
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      const chunks = []
      recording = recorder
      const audio = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => chunks.push(event.data)
        recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }))
        recorder.onerror = () => reject(Error('录音失败，请重试。'))
      })
      recorder.start()
      const began = Date.now()
      const tick = setInterval(() => {
        const elapsed = Math.floor((Date.now() - began) / 1000)
        const elapsedText = String(Math.floor(elapsed / 60)).padStart(2, '0') + ':' + String(elapsed % 60).padStart(2, '0')
        if (clock) clock.textContent = ' · ' + elapsedText
        if (indicatorTime) indicatorTime.textContent = elapsedText
      }, 1000)
      const timeout = setTimeout(() => { if (recorder.state === 'recording') recorder.stop() }, 120_000)
      paint('recording', '正在聆听…')
      let blob
      try { blob = await audio } finally { clearTimeout(timeout); clearInterval(tick) }
      recording = null
      stream.getTracks().forEach(track => track.stop())
      if (microphoneAborted) return
      paint('busy', '正在识别…')
      const result = await transcribe(await blob.arrayBuffer())
      const text = joinDictationText(result.text)
      if (hasConversation && conversation !== effectiveBook()?.base) {
        throw Error('对话已切换，请在要输入的对话中重新录音。')
      }
      // 录音开始时锁定的输入框，可能在识别完成前随弹窗一起被移除。
      // 这时不能退而求其次写进别的框（尤其不能写进被弹窗挡住的侧栏）。
      if (!input.isConnected || input.getClientRects().length === 0) throw Error('输入框已关闭，这次语音没有写入。')
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.focus()
      transcribedText = text
    } catch (error) {
      showToast(error.name === 'NotAllowedError' ? '麦克风权限未开启，请允许 CoRead 使用麦克风。' : error.message, true)
    } finally {
      stream?.getTracks().forEach(track => track.stop())
      recording = null
      microphoneBusy = false
      paint('idle')
      // 先恢复按钮状态，再交出去自动发送：发送/等回复期间按钮不该一直停在「转写中」。
      if (transcribedText && options && options.autoSend && typeof options.onTranscribed === 'function') {
        try { options.onTranscribed(transcribedText) } catch {}
      }
    }
  }

  async function transcribeVideo(media, key, signal) {
    return cachedVideo(key, async () => {
      const site = videoSiteOfKey(key)
      if (!site) throw Error('无法识别视频来源')
      return transcribeAddresses(media, site, key, { signal, background: true })
    }, signal)
  }

  /** 关掉弹窗时用：停止正在进行的录音，不识别、不写入。 */
  function cancel() {
    if (!recording) return
    microphoneAborted = true
    recording.stop()
  }

  return { videoText, microphone, cancel, transcribeVideo, transcriptCache, prepare, joinDictationText }
})()
