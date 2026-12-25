import { AudioBufferSink, BlobSource, Input, MP4, UrlSource } from './vendor/mediabunny-mp4.mjs'

const RATE = 16000
const BLOCK_SECONDS = 10
const CHUNK_SECONDS = 110

// 以原音轨上的位置拼接，再交给浏览器降采样。逐帧取整会让 48 kHz 的长音频每半小时短约 1.76 秒。
async function render(block, length, rate) {
  const count = Math.round(length * RATE / rate)
  if (!count) return new Int16Array()
  const context = new OfflineAudioContext(1, count, RATE)
  const source = context.createBufferSource()
  source.buffer = context.createBuffer(1, length, rate)
  source.buffer.copyToChannel(block.subarray(0, length), 0)
  source.connect(context.destination)
  source.start()
  const samples = (await context.startRendering()).getChannelData(0)
  return Int16Array.from(samples, value => Math.round(Math.max(-1, Math.min(1, value)) * 32767))
}

// 同时只保留一块原声、一个待识别段。过大的时间跳变视为损坏，避免凭空生成并上传大量静音。
export async function collectAudio(frames, onChunk, convert = render, signal) {
  let rate, block, used = 0, offset = 0
  let chunk = new Int16Array(RATE * CHUNK_SECONDS)
  let filled = 0, sent = 0, chunks = 0
  async function flush() {
    signal?.throwIfAborted()
    const data = filled === chunk.length ? chunk : chunk.slice(0, filled)
    await onChunk(data.buffer, sent / RATE)
    signal?.throwIfAborted()
    sent += filled
    chunks++
    chunk = new Int16Array(RATE * CHUNK_SECONDS)
    filled = 0
  }
  async function drain() {
    const samples = await convert(block, used, rate)
    signal?.throwIfAborted()
    chunk.set(samples, filled)
    filled += samples.length
    offset += used
    used = 0
    block.fill(0)
    if (filled === chunk.length) await flush()
  }
  for await (const { buffer, timestamp } of frames) {
    signal?.throwIfAborted()
    if (!block) {
      rate = buffer.sampleRate
      block = new Float32Array(rate * BLOCK_SECONDS)
    }
    if (rate !== buffer.sampleRate || !Number.isFinite(timestamp)) throw Error('音轨格式或时间异常。')
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i))
    let start = Math.round(timestamp * rate) - offset
    if (start - used > rate * 30) throw Error('音轨时间不连续，请重试。')
    // 正间隔保留静音，负起点（编码器预留的开头）和重叠部分跳过。
    while (start + buffer.length > used) {
      const end = Math.min(block.length, start + buffer.length)
      for (const channel of channels) {
        for (let i = Math.max(start, used); i < end; i++) block[i] += channel[i - start] / channels.length
      }
      used = end
      if (used < block.length) break
      start -= block.length
      await drain()
    }
  }
  signal?.throwIfAborted()
  if (used) await drain()
  if (filled) await flush()
  if (!chunks) throw Error('没有读取到可识别的音频。')
  return { duration: sent / RATE, chunks }
}

// 少数服务器只返回整份文件。分片 MP4 可能先读尾部索引再回到开头，
// 这时用浏览器的 Blob 暂存压缩文件，仍逐块解码，避免把整段声音展开。
async function compressedFile(response) {
  const limit = 512 * 1024 * 1024
  const size = Number(response.headers.get('content-length'))
  if (size > limit) {
    await response.body.cancel()
    throw Error('媒体文件超过 512 MiB。')
  }
  let length = 0
  const bounded = response.body.pipeThrough(new TransformStream({
    transform(data, controller) {
      length += data.length
      if (length > limit) throw Error('媒体文件超过 512 MiB。')
      controller.enqueue(data)
    },
  }))
  return new Response(bounded).blob()
}

export async function transcribeVideoUrl(url, { onChunk, expectedDuration, signal }) {
  signal?.throwIfAborted()
  const maxCacheSize = 8 * 1024 * 1024
  let file
  const source = new UrlSource(url, {
    requestInit: { credentials: 'omit', cache: 'no-store', redirect: 'error' },
    maxCacheSize,
    parallelism: 1,
    getRetryDelay: attempts => !signal?.aborted && !file && attempts < 2 ? 1 : null,
    fetchFn: async (target, options) => {
      signal?.throwIfAborted()
      const response = await fetch(target, { ...options,
        signal: AbortSignal.any([signal, options.signal, AbortSignal.timeout(90000)].filter(Boolean)) })
      if (response.status === 200 && response.body) {
        file = await compressedFile(response)
        throw Error('媒体服务器仅提供完整文件。')
      }
      if (response.status !== 206 && response.status !== 416) {
        await response.body?.cancel()
        throw Error('媒体下载失败（HTTP ' + response.status + '）。')
      }
      return response
    },
  })
  let started = false
  async function read(source) {
    signal?.throwIfAborted()
    const input = new Input({ source, formats: [MP4] })
    const dispose = () => input.dispose()
    signal?.addEventListener('abort', dispose, { once: true })
    try {
      const track = await input.getPrimaryAudioTrack()
      if (!track || !await track.canDecode()) throw Error('当前浏览器无法读取这条音轨。')
      const result = await collectAudio(new AudioBufferSink(track).buffers(), (pcm, start) => {
        started = true
        return onChunk(pcm, start)
      }, render, signal)
      if (expectedDuration > result.duration + 3) throw Error('音轨提前结束，请刷新视频页后重试。')
      return result
    } finally {
      signal?.removeEventListener('abort', dispose)
      if (!signal?.aborted) dispose()
    }
  }
  try { return await read(source) } catch (error) {
    signal?.throwIfAborted()
    if (!file || started) throw error
    return read(new BlobSource(file, { maxCacheSize }))
  }
}
