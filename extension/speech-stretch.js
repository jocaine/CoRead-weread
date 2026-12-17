/* 朗读语速：在不改变音高的情况下把声音拉长或压短。
 *
 * 这里用的是 WSOLA（Waveform Similarity Overlap-Add，波形相似叠加）：
 * 把输入切成一段一段，每段按目标速度挪到输入里对应的位置，再在接缝处
 * 用一小段交叉淡化接上。它只搬动原始采样，不做重采样，所以音高不变；
 * 代价是接缝处可能有一点点“拼接感”，因此每一段都会在 ±8 ms 内找一个
 * 和上一段尾巴最像的起点，让波形尽量接得顺。
 *
 * 只供扩展侧使用，算法处理的是 24 kHz 单声道 Float32 采样。
 */
(function (global) {
  'use strict'

  // 40 ms 一段、每段前进 60%（24 ms）、交叉 16 ms；8 ms 搜索范围。
  // 这是语音场景常用的参数：16 ms 大约是一个低音周期的量级，接缝更容易对齐。
  const FRAME_SECONDS = 0.04
  const HOP_RATIO = 0.6
  const SEARCH_SECONDS = 0.008

  function correlationAt(sampleAt, cont, start, length, step) {
    let xy = 0
    let xx = 0
    let yy = 0
    for (let i = 0; i < length; i += step) {
      const p = sampleAt(cont + i)
      const q = sampleAt(start + i)
      xy += p * q
      xx += p * p
      yy += q * q
    }
    return xy / Math.sqrt(xx * yy + 1e-30)
  }

  /**
   * 创建一个流式语速处理器。
   *
   * @param {number} factor 输出时长 / 输入时长。正常语速是 1；
   *   1.25 倍速对应 0.8，0.75 倍速对应 1.333…。
   * @param {number} [sampleRate] 输入采样率，扩展里固定 24000。
   * @returns {{ push: (samples: Float32Array) => Float32Array, flush: () => Float32Array }}
   */
  function createSpeechStretcher(factor, sampleRate = 24000) {
    const ratio = Number(factor)
    if (!Number.isFinite(ratio) || ratio <= 0) throw Error('语速比例无效。')
    if (ratio === 1) {
      return {
        push: samples => new Float32Array(samples),
        flush: () => new Float32Array(0),
      }
    }

    const rate = Number(sampleRate) || 24000
    const frame = Math.max(4, Math.round(FRAME_SECONDS * rate))
    const hop = Math.max(2, Math.min(frame - 1, Math.round(frame * HOP_RATIO)))
    const overlap = Math.min(frame - hop, hop)
    const search = Math.max(0, Math.round(SEARCH_SECONDS * rate))

    let input = new Float32Array(Math.max(8192, frame * 4))
    let inputBase = 0 // input[0] 对应的绝对输入样本下标
    let totalInput = 0
    let totalOutput = 0 // 已经生成的输出样本数
    let emitted = 0 // 已经交给播放器的输出样本数
    let segment = 0
    let continuation = 0
    let ended = false
    let output = new Float32Array(Math.max(hop * 4, 2048))
    let outputLength = 0

    function sampleAt(index) {
      const offset = index - inputBase
      return offset >= 0 && offset < totalInput - inputBase ? input[offset] : 0
    }

    function ensureInput(need) {
      if (need <= input.length) return
      let length = input.length
      while (length < need) length *= 2
      const next = new Float32Array(length)
      next.set(input.subarray(0, totalInput - inputBase))
      input = next
    }

    function ensureOutput(need) {
      if (need <= output.length) return
      let length = output.length
      while (length < need) length *= 2
      const next = new Float32Array(length)
      next.set(output.subarray(0, outputLength))
      output = next
    }

    function mapStart(index) {
      // 段 k 的输出中心是 k*hop + hop/2，输入中心按 factor 映射。
      const start = Math.round((index * hop + hop / 2) / ratio - hop / 2)
      return Math.max(0, start)
    }

    function ready() {
      if (segment === 0) return totalInput >= hop
      const start = mapStart(segment)
      return totalInput >= Math.max(start + search, continuation) + hop
    }

    function chooseStart(nominal) {
      // 先在 ±search 内隔一个样本粗找，再在最好的点附近逐样本细找。
      // 平手时保留时间映射给出的起点，避免速度整体漂移。
      const lo = Math.max(0, nominal - search)
      const hi = nominal + search
      let best = nominal
      let bestScore = correlationAt(sampleAt, continuation, best, overlap, 2)
      for (let start = lo; start <= hi; start += 2) {
        const score = correlationAt(sampleAt, continuation, start, overlap, 2)
        if (score > bestScore + 1e-9) {
          best = start
          bestScore = score
        }
      }
      const coarse = best
      bestScore = correlationAt(sampleAt, continuation, coarse, overlap, 1)
      for (let start = coarse - 1; start <= coarse + 1; start++) {
        if (start < lo || start > hi) continue
        const score = correlationAt(sampleAt, continuation, start, overlap, 1)
        if (score > bestScore + 1e-9) {
          best = start
          bestScore = score
        }
      }
      return { start: best, similarity: Math.max(-0.5, Math.min(1, bestScore)) }
    }

    function emit() {
      const target = ended ? Math.round(totalInput * ratio) : Math.floor(totalInput * ratio)
      const count = Math.max(0, Math.min(totalOutput, target) - emitted)
      if (!count) return new Float32Array(0)
      const result = output.slice(0, count)
      if (count < outputLength) output.copyWithin(0, count, outputLength)
      outputLength -= count
      emitted += count
      return result
    }

    function dropOldInput() {
      if (ended) return
      // 下一段还可能要用的最靠前位置：搜索下界、或上一段自然接下去的位置。
      const nextStart = segment === 0 ? 0 : mapStart(segment)
      const keep = Math.min(continuation, Math.max(0, nextStart - search))
      const cut = keep - inputBase
      if (cut <= 0) return
      input.copyWithin(0, cut, totalInput - inputBase)
      inputBase += cut
    }

    function run() {
      for (;;) {
        if (ended) {
          const target = Math.round(totalInput * ratio)
          if (totalOutput >= target) break
        } else if (!ready()) {
          break
        }

        let start = segment === 0 ? 0 : mapStart(segment)
        let similarity = 1
        if (segment > 0) {
          const chosen = chooseStart(start)
          start = chosen.start
          similarity = chosen.similarity
        }

        ensureOutput(outputLength + hop)
        let i = 0
        if (segment > 0) {
          for (; i < overlap; i++) {
            // 自适应交叉淡化：两段越像就越接近线性，越不像就越接近等功率，
            // 前者接得准，后者不会让声音在接缝处突然变小。
            const angle = (i + 0.5) / overlap * Math.PI / 2
            const cos = Math.cos(angle)
            const sin = Math.sin(angle)
            const gain = 1 / Math.sqrt(1 + 2 * similarity * cos * sin)
            output[outputLength + i] = gain * (cos * sampleAt(continuation + i) + sin * sampleAt(start + i))
          }
        }
        for (; i < hop; i++) output[outputLength + i] = sampleAt(start + i)

        outputLength += hop
        totalOutput += hop
        continuation = start + hop
        segment++
        dropOldInput()
      }
      return emit()
    }

    return {
      push(samples) {
        if (ended) throw Error('语速处理已经结束。')
        const chunk = samples instanceof Float32Array ? samples : Float32Array.from(samples)
        const active = totalInput - inputBase
        ensureInput(active + chunk.length)
        input.set(chunk, active)
        totalInput += chunk.length
        return run()
      },
      flush() {
        if (ended) return new Float32Array(0)
        ended = true
        return run()
      },
    }
  }

  global.CoreadSpeechStretch = { createSpeechStretcher }
})(typeof globalThis !== 'undefined' ? globalThis : this)
