/**
 * QQ 语音解码：NapCat 的 get_record 能把 QQ 语音转成 WAV；这里把 WAV 解成
 * CoRead 现有语音识别入口要求的 16 kHz、16 位、单声道 PCM（未压缩的原始音频采样）。
 * 不依赖第三方库，只处理常见的 RIFF/WAVE 文件（PCM 8/16/24/32 位或 32 位浮点）。
 */
export const QQ_VOICE_SAMPLE_RATE = 16000
/** 一段约 30 秒朗读（与侧栏「朗读」同为 300 计费字符：中文算 2，其他字符算 1）。 */
export const QQ_VOICE_CHUNK_BILLED_CHARS = 300

function tag(buffer, offset) {
  return buffer.toString('ascii', offset, offset + 4)
}

function readSample(data, offset, format, bits) {
  if (format === 3) return data.readFloatLE(offset)
  if (bits === 8) return (data[offset] - 128) / 128
  if (bits === 16) return data.readInt16LE(offset) / 32768
  if (bits === 24) return data.readIntLE(offset, 3) / 8388608
  return data.readInt32LE(offset) / 2147483648
}

/** 按声道混合，必要时用简单的平均/线性插值重采样到目标采样率。 */
function resample(samples, sourceRate, targetRate) {
  if (sourceRate === targetRate) return samples
  const ratio = sourceRate / targetRate
  const length = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(length)
  if (ratio > 1) {
    // 降采样：每个输出点取对应时间段内的源样本平均值，减少高频混叠。
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * ratio)
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
      let sum = 0
      for (let j = start; j < end; j++) sum += samples[j]
      out[i] = sum / (end - start)
    }
  } else {
    for (let i = 0; i < length; i++) {
      const position = i * ratio
      const left = Math.floor(position)
      const right = Math.min(samples.length - 1, left + 1)
      const weight = position - left
      out[i] = samples[left] * (1 - weight) + samples[right] * weight
    }
  }
  return out
}

export function decodeWavToPcm(input, { sampleRate = QQ_VOICE_SAMPLE_RATE } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  if (buffer.length < 12 || tag(buffer, 0) !== 'RIFF' || tag(buffer, 8) !== 'WAVE') {
    throw new Error('不是有效的 WAV 音频')
  }
  let format = null
  let data = null
  let pos = 12
  while (pos + 8 <= buffer.length) {
    const id = tag(buffer, pos)
    const size = buffer.readUInt32LE(pos + 4)
    const start = pos + 8
    const end = Math.min(buffer.length, start + size)
    if (id === 'fmt ' && end - start >= 16) {
      let audioFormat = buffer.readUInt16LE(start)
      const channels = buffer.readUInt16LE(start + 2)
      const rate = buffer.readUInt32LE(start + 4)
      const bits = buffer.readUInt16LE(start + 14)
      if (audioFormat === 0xfffe && end - start >= 26) audioFormat = buffer.readUInt16LE(start + 24)
      format = { audioFormat, channels, rate, bits }
    } else if (id === 'data') {
      data = buffer.subarray(start, end)
    }
    if (size === 0xffffffff) break
    pos = start + size + (size & 1)
  }
  if (!format) throw new Error('WAV 缺少格式信息')
  if (!data || !data.length) throw new Error('WAV 里没有音频数据')
  const { audioFormat, channels, rate, bits } = format
  if (audioFormat !== 1 && audioFormat !== 3) throw new Error('不支持的 WAV 音频编码')
  if (audioFormat === 3 && bits !== 32) throw new Error('不支持的 WAV 浮点格式')
  if (![8, 16, 24, 32].includes(bits)) throw new Error('不支持的 WAV 采样位数')
  if (!channels || channels > 8 || !rate || rate > 384000) throw new Error('WAV 声道或采样率无效')
  if (audioFormat === 1 && bits === 16 && channels === 1 && rate === sampleRate) return Buffer.from(data)
  const bytesPerSample = bits / 8
  const frameSize = bytesPerSample * channels
  const frames = Math.floor(data.length / frameSize)
  if (!frames) throw new Error('WAV 里没有完整的音频帧')
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (let c = 0; c < channels; c++) {
      sum += readSample(data, i * frameSize + c * bytesPerSample, audioFormat, bits)
    }
    mono[i] = sum / channels
  }
  const resampled = resample(mono, rate, sampleRate)
  const pcm = Buffer.alloc(resampled.length * 2)
  for (let i = 0; i < resampled.length; i++) {
    const value = Math.max(-1, Math.min(1, resampled[i]))
    pcm.writeInt16LE(Math.round(value < 0 ? value * 32768 : value * 32767), i * 2)
  }
  return pcm
}

export function speechBilledChars(text) {
  let count = 0
  for (const char of String(text)) count += /\p{Script=Han}/u.test(char) ? 2 : 1
  return count
}

/** 把助手回答的 Markdown 变成适合朗读的纯文字：不读代码块、链接地址和排版符号。 */
export function speechTextFromMarkdown(markdown) {
  let text = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n')
  text = text.replace(/```[\s\S]*?```/g, '\n').replace(/~~~[\s\S]*?~~~/g, '\n')
  text = text.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.split('\n').map((line) => {
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) return ''
    if (/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) return ''
    return line
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s{0,3}>\s?/, '')
      .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/\|/g, '，')
  }).join('\n')
  text = text.replace(/[*_`~]{1,3}/g, '')
  return text.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function splitSpeechSentences(text) {
  const source = String(text)
  const out = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    const hard = '。！？；\n'.includes(char)
    const soft = '.!?;'.includes(char) && (i + 1 === source.length || /\s/.test(source[i + 1]))
    if (hard || soft) {
      out.push(source.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < source.length) out.push(source.slice(start))
  return out
}

function splitSpeechClauses(sentence) {
  const source = String(sentence)
  const out = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    if ('，,、：:'.includes(source[i])) {
      out.push(source.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < source.length) out.push(source.slice(start))
  return out
}

/** 按段落长度切分朗读文字：优先在句末切，长句再在逗号等处分，避免从词中间切开。 */
export function splitReplySpeechChunks(text, maxBilled = QQ_VOICE_CHUNK_BILLED_CHARS) {
  const limit = Number.isFinite(Number(maxBilled)) && Number(maxBilled) > 0
    ? Math.floor(Number(maxBilled)) : QQ_VOICE_CHUNK_BILLED_CHARS
  const chunks = []
  let current = ''
  let currentBilled = 0
  const push = () => {
    const value = current.trim()
    if (value) chunks.push(value)
    current = ''
    currentBilled = 0
  }
  const addPiece = (sentence, billed) => {
    if (current && currentBilled + 1 + billed > limit) push()
    if (current) {
      current += ' '
      currentBilled += 1
    }
    current += sentence
    currentBilled += billed
  }
  const addOverlong = (sentence) => {
    push()
    let piece = ''
    let pieceBilled = 0
    for (const clause of splitSpeechClauses(sentence)) {
      const clauseBilled = speechBilledChars(clause)
      if (piece && pieceBilled + clauseBilled > limit) {
        chunks.push(piece)
        piece = ''
        pieceBilled = 0
      }
      if (clauseBilled <= limit) {
        piece += clause
        pieceBilled += clauseBilled
        continue
      }
      for (const char of clause) {
        const weight = /\p{Script=Han}/u.test(char) ? 2 : 1
        if (piece && pieceBilled + weight > limit) {
          chunks.push(piece)
          piece = ''
          pieceBilled = 0
        }
        piece += char
        pieceBilled += weight
      }
    }
    if (piece) {
      current = piece
      currentBilled = pieceBilled
    }
  }
  for (const part of splitSpeechSentences(text)) {
    const sentence = part.trim()
    if (!sentence) continue
    const billed = speechBilledChars(sentence)
    if (billed <= limit) {
      addPiece(sentence, billed)
      continue
    }
    addOverlong(sentence)
  }
  push()
  return chunks
}
