import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { transcribeLocalSpeech } from '../lib/local-speech.js'

const MAX_FILE = 60 * 1024 * 1024
function send(message) { process.stdout.write(JSON.stringify(message) + '\n') }
function wavToPcm(buffer) {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') throw Error('仅支持 PCM WAV 音频。')
  let offset = 12, format, channels, rate, bits, data
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4), size = buffer.readUInt32LE(offset + 4), start = offset + 8
    if (start + size > buffer.length) throw Error('WAV 文件不完整。')
    if (id === 'fmt ') { format = buffer.readUInt16LE(start); channels = buffer.readUInt16LE(start + 2); rate = buffer.readUInt32LE(start + 4); bits = buffer.readUInt16LE(start + 14) }
    if (id === 'data') data = buffer.subarray(start, start + size)
    offset = start + size + (size & 1)
  }
  if (format !== 1 || channels !== 1 || rate !== 16000 || bits !== 16 || !data) throw Error('音频需为 16 kHz、单声道、16 位 PCM WAV。')
  return data
}
let input = ''
for await (const chunk of process.stdin) {
  input += chunk.toString('utf8')
  while (true) {
    const split = input.indexOf('\n')
    if (split < 0) break
    const line = input.slice(0, split).trim()
    input = input.slice(split + 1)
    if (!line) continue
    let req
    try { req = JSON.parse(line) } catch { continue }
    const reply = async () => {
      if (req.method === 'initialize') return { protocolVersion: req.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'coread-sensevoice', version: '1.0.0' } }
      if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') return null
      if (req.method === 'ping') return {}
      if (req.method === 'tools/list') return { tools: [{ name: 'transcribe_local_wav', description: '使用本机 CoRead SenseVoice 模型转写 16kHz 单声道 16 位 PCM WAV 文件。', inputSchema: { type: 'object', properties: { path: { type: 'string', description: '音频 WAV 文件的绝对路径' } }, required: ['path'] } }] }
      if (req.method === 'tools/call') {
        if (req.params?.name !== 'transcribe_local_wav') throw Error('未知工具')
        const file = path.resolve(String(req.params.arguments?.path || ''))
        const stat = await fs.stat(file)
        if (!stat.isFile() || stat.size > MAX_FILE) throw Error('文件不存在或超过 60 MiB。')
        const result = await transcribeLocalSpeech(wavToPcm(await fs.readFile(file)))
        return { content: [{ type: 'text', text: result.text }], structuredContent: result }
      }
      throw Error('不支持的方法：' + req.method)
    }
    if (req.id !== undefined) try { send({ jsonrpc: '2.0', id: req.id, result: await reply() }) } catch (e) { send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: e.message } }) }
  }
}
