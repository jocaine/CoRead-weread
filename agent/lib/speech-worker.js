import { parentPort, workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'

const require = createRequire(workerData.runtimePackage)
const { OfflineRecognizer, Vad } = require('sherpa-onnx-node')
const sampleRate = 16000
const { model, tokens, vad } = workerData
const recognizer = new OfflineRecognizer({
  featConfig: { sampleRate, featureDim: 80 },
  modelConfig: {
    senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
    tokens, numThreads: 2, provider: 'cpu', debug: 0,
  },
})
const detector = new Vad({
  sileroVad: { model: vad, threshold: 0.5, minSilenceDuration: 0.35,
    minSpeechDuration: 0.1, maxSpeechDuration: 25, windowSize: 512 },
  sampleRate, numThreads: 1, provider: 'cpu', debug: 0,
}, 32)
const frame = 480 // 补扫用 30ms 一帧

/**
 * 找 VAD 没报出来的短音：能量要够开口（不是麦克风底噪），而且不能是真静音。
 * 30ms 一帧里，软静音 /  breaths 的 RMS 约 150~450（安静房间中的本机测试）；
 * 低于 0.04 的片段一律不送识别——否则带一点底噪的录音会让模型对闭口音“幻听出字”。
 * 返回的是原始样本下标 [start, end)，时长仍由调用方判。
 */
function residualSpeechRuns(samples, coveredFrames) {
  const active = []
  for (let i = 0; i < coveredFrames.length; i++) {
    if (coveredFrames[i]) { active.push(false); continue }
    let sum = 0
    const end = Math.min(samples.length, (i + 1) * frame)
    for (let j = i * frame; j < end; j++) sum += samples[j] * samples[j]
    active.push(Math.sqrt(sum / Math.max(1, end - i * frame)) > 0.04)
  }
  const runs = []
  let gap = 0, startFrame = -1, lastFrame = -1, loudFrame = -1
  function flushRun() {
    // 只给确有（明显高于底噪的）字音的片段送去补扫；阈值 0.1，留够输出余量。
    if (startFrame >= 0 && loudFrame >= 0) {
      runs.push([Math.max(0, loudFrame * frame - Math.round(sampleRate * 0.2)),
        Math.min(samples.length, (lastFrame + 1) * frame + Math.round(sampleRate * 0.2))])
    }
    startFrame = -1; lastFrame = -1; gap = 0; loudFrame = -1
  }
  for (let i = 0; i < active.length; i++) {
    if (active[i]) {
      if (startFrame < 0) startFrame = i
      lastFrame = i; gap = 0
      let sum = 0
      const end = Math.min(samples.length, (i + 1) * frame)
      for (let j = i * frame; j < end; j++) sum += samples[j] * samples[j]
      if (Math.sqrt(sum / Math.max(1, end - i * frame)) > 0.1) { if (loudFrame < 0) loudFrame = i }
    } else if (startFrame >= 0 && ++gap >= 20) flushRun()
  }
  flushRun()
  return runs
}

/** 把 VAD 切出来的一段原样解码；输入不满意时，给两端多留一点样本再解一次。 */
function decodeSegment(recognizer, samples, start, end, { fallback = false } = {}) {
  const decode = (from, to) => {
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate, samples: samples.subarray(from, to) })
    recognizer.decode(stream)
    return recognizer.getResult(stream).text.trim()
  }
  const text = decode(start, end)
  if (fallback || text) return { start, end, text }
  // 一字短答（如“对。”）：Silero 把字头/字尾的可听部分挡在了 speech 段外，到这一步只剩很短的中段时
  // 向两边借 0.15 秒，直到 VAD 报出的是真正清晰的音（或已经顶到整段录音两端）。
  const wideStart = Math.max(0, start - Math.round(sampleRate * 0.2))
  const wideEnd = Math.min(samples.length, end + Math.round(sampleRate * 0.2))
  return { start: wideStart, end: wideEnd, text: decode(wideStart, wideEnd) }
}

parentPort.on('message', (audio) => {
  try {
    detector.reset()
    const pcm = new DataView(audio)
    const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
    const segments = []
    /**
     * VAD 只负责找说话段：找到就原样转写；没到 minSpeechDuration 的短字也不丢。
     * 原来的 0.2 秒下限让一句话开头的单字（对、好、嗯）、句尾短字和整段短答直接被静音掉
     * （2026-12-17 用户实测：一语。今天天气很好。二三。 只转出中间句；整个 对。 为空）。
     * 因此把下限降到 0.1 秒，并在 flush 后补扫被漏掉的语音样本。
     */
    function drain() {
      while (!detector.isEmpty()) {
        const segment = detector.front(false)
        const start = Math.max(0, segment.start - Math.round(sampleRate * 0.2))
        const end = Math.min(samples.length, segment.start + segment.samples.length)
        segments.push(decodeSegment(recognizer, samples, start, end))
        detector.pop()
      }
    }
    for (let offset = 0; offset < samples.length; offset += 512) {
      detector.acceptWaveform(samples.subarray(offset, offset + 512))
      drain()
    }
    detector.flush()
    drain()
    /**
     * VAD 有 0.35 秒静音判定、窗口要攒满才判：超过 maxSpeechDuration 的结尾、短于下限的语气词、
     * 或整段一句就结束的情况都没被成立成段。把 VAD 没报的语音按能量聚成区间，再补扫一遍；
     * 已经转写过且与现有段重叠的区间不重复解码。低能量阈值远低于正常说话，仅用来找字头字尾。
     */
    const covered = new Uint8Array(Math.ceil(samples.length / frame))
    for (const segment of segments) for (let i = Math.floor(segment.start / frame); i < Math.ceil(segment.end / frame); i++) covered[i] = 1
    // 连续语音加 40ms 帧间容忍，两侧各伸 0.2 秒；中间停 0.6 秒以上切成两句。
    for (const [start, end] of residualSpeechRuns(samples, covered)) {
      const decoded = decodeSegment(recognizer, samples, start, end, { fallback: true })
      if (decoded.text && !segments.some(s => s.text === decoded.text && s.start < decoded.end && s.end > decoded.start)) segments.push(decoded)
    }
    segments.sort((a, b) => a.start - b.start)
    parentPort.postMessage({ text: segments.map(segment => segment.text).filter(Boolean).join('\n'),
      segments: segments.filter(segment => segment.text).map(({ start, end, text }) => ({ start: start / sampleRate, end: end / sampleRate, text })) })
  } catch (error) {
    parentPort.postMessage({ error: error.message })
  }
})
