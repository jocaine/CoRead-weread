import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../speech-stretch.js', import.meta.url), 'utf8')
const SAMPLE_RATE = 24000

function load() {
  const context = vm.createContext({})
  vm.runInContext(source, context)
  return context.CoreadSpeechStretch
}

function sine(seconds, frequency, amplitude = 0.5) {
  const length = Math.round(seconds * SAMPLE_RATE)
  const samples = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    samples[i] = amplitude * Math.sin(2 * Math.PI * frequency * i / SAMPLE_RATE)
  }
  return samples
}

function signal(seconds) {
  const length = Math.round(seconds * SAMPLE_RATE)
  const samples = new Float32Array(length)
  let seed = 0x1234567
  for (let i = 0; i < length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    const noise = seed / 0x100000000 * 2 - 1
    const t = i / SAMPLE_RATE
    samples[i] = 0.35 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 520 * t) + 0.15 * noise
  }
  return samples
}

function collect(stretch, input, factor, chunkSize) {
  const processor = stretch.createSpeechStretcher(factor, SAMPLE_RATE)
  const parts = []
  let total = 0
  for (let offset = 0; offset < input.length; offset += chunkSize) {
    const part = processor.push(input.subarray(offset, Math.min(input.length, offset + chunkSize)))
    if (part.length) { parts.push(part); total += part.length }
  }
  const tail = processor.flush()
  if (tail.length) { parts.push(tail); total += tail.length }
  const result = new Float32Array(total)
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}

function tonePower(samples, frequency) {
  let real = 0
  let imaginary = 0
  for (let i = 0; i < samples.length; i++) {
    const angle = 2 * Math.PI * frequency * i / SAMPLE_RATE
    real += samples[i] * Math.cos(angle)
    imaginary += samples[i] * Math.sin(angle)
  }
  return real * real + imaginary * imaginary
}

test('语速拉伸改变时长但保留原音高：0.75 倍更慢，1.25/1.5 倍更快', () => {
  const stretch = load()
  const input = sine(1, 440)
  for (const speed of [0.75, 1.25, 1.5]) {
    const output = collect(stretch, input, 1 / speed, 4096)
    assert.equal(output.length, Math.round(input.length / speed), '输出时长应按速度缩放')
    const middle = output.subarray(Math.round(output.length * 0.15), Math.round(output.length * 0.85))
    const original = tonePower(middle, 440)
    const shifted = tonePower(middle, 440 * speed)
    assert.ok(original > shifted * 4, `${speed} 倍速不应把 440 Hz 变成 ${440 * speed} Hz（原音高 ${original}，错位 ${shifted}）`)
  }
})

test('分段大小不影响结果：流式处理与整段输入逐样本一致', () => {
  const stretch = load()
  const input = signal(1)
  for (const speed of [0.75, 1.25, 1.5]) {
    const factor = 1 / speed
    const whole = collect(stretch, input, factor, input.length)
    for (const chunkSize of [97, 1000]) {
      const streamed = collect(stretch, input, factor, chunkSize)
      assert.equal(streamed.length, whole.length)
      assert.deepEqual(Array.from(streamed), Array.from(whole), `${speed} 倍速、${chunkSize} 样本一块时结果应一致`)
    }
  }
})

test('首段数据到齐后就开始返回已能播放的输出，不等到整段结束', () => {
  const stretch = load()
  const processor = stretch.createSpeechStretcher(0.8, SAMPLE_RATE)
  const first = processor.push(sine(0.024, 440))
  assert.ok(first.length > 0, '第一段输入后应该已有输出')
  assert.ok(first.length < Math.round(0.024 * SAMPLE_RATE * 0.8), '只应返回已经算出来的那一部分')
  const tail = processor.flush()
  assert.equal(first.length + tail.length, Math.round(0.024 * SAMPLE_RATE * 0.8))
})

test('输入不足一段时仍能完整收尾，正常语速直接透传', () => {
  const stretch = load()
  const short = sine(0.01, 440)
  const processor = stretch.createSpeechStretcher(1.25, SAMPLE_RATE)
  assert.equal(processor.push(short).length, 0)
  assert.equal(processor.flush().length, Math.round(short.length * 1.25))

  const passthrough = stretch.createSpeechStretcher(1, SAMPLE_RATE)
  assert.deepEqual(Array.from(passthrough.push(short)), Array.from(short))
  assert.equal(passthrough.flush().length, 0)
  assert.throws(() => stretch.createSpeechStretcher(0, SAMPLE_RATE), /语速比例/)
})
