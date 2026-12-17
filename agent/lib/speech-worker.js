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
    minSpeechDuration: 0.2, maxSpeechDuration: 25, windowSize: 512 },
  sampleRate, numThreads: 1, provider: 'cpu', debug: 0,
}, 32)

parentPort.on('message', (audio) => {
  try {
    detector.reset()
    const pcm = new DataView(audio)
    const samples = Float32Array.from({ length: pcm.byteLength / 2 }, (_, i) => pcm.getInt16(i * 2, true) / 32768)
    const segments = []
    function drain() {
      while (!detector.isEmpty()) {
        const segment = detector.front(false)
        const start = Math.max(0, segment.start - Math.round(sampleRate * 0.2))
        const end = Math.min(samples.length, segment.start + segment.samples.length)
        const stream = recognizer.createStream()
        stream.acceptWaveform({ sampleRate, samples: samples.subarray(start, end) })
        recognizer.decode(stream)
        const text = recognizer.getResult(stream).text.trim()
        if (text) segments.push({ start: start / sampleRate, end: end / sampleRate, text })
        detector.pop()
      }
    }
    for (let offset = 0; offset < samples.length; offset += 512) {
      detector.acceptWaveform(samples.subarray(offset, offset + 512))
      drain()
    }
    detector.flush()
    drain()
    parentPort.postMessage({ text: segments.map(segment => segment.text).join('\n'), segments })
  } catch (error) {
    parentPort.postMessage({ error: error.message })
  }
})
