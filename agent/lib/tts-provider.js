import { Readable } from 'node:stream'
// 请求模板只替换字符串，不执行脚本。密钥只允许出现在发往配置地址的请求头里。
export function validateSpeechOptions(o) {
  if (!o || !['auto','deepseek','openai','doubao','custom'].includes(o.type)) throw Error('请选择语音接口类型。')
  const { type, voice = '', resource = '', template = '' } = o
  if (![voice, resource, template].every(x => typeof x === 'string') || template.length > 16384) throw Error('语音参数无效或模板过长。')
  if (type === 'custom') parseTemplate(template)
  return { type, voice: voice.trim(), resource: resource.trim(), template }
}

function parseTemplate(source) {
  let t
  try { t = JSON.parse(source) } catch { throw Error('请检查语音模板的 JSON 格式。') }
  if (!t?.body || typeof t.body !== 'object' || !JSON.stringify(t.body).includes('{{text}}')) throw Error('模板的 body 中需要 {{text}}。')
  if (t.headers && (typeof t.headers !== 'object' || Array.isArray(t.headers))) throw Error('headers 应为键值对。')
  for (const [name,value] of Object.entries(t.headers || {})) {
    if (typeof value !== 'string' || /^(host|content-length|transfer-encoding|connection|cookie|proxy-authorization)$/i.test(name)
      || /key|token|authorization|secret/i.test(name) && !value.includes('{{key}}')) throw Error('密钥请填在密钥栏，请求头用 {{key}} 引用。')
  }
  if (t.field && typeof t.field !== 'string') throw Error('音频字段请填写文本。')
  if (!['pcm','wav','base64','url'].includes(t.response || 'pcm')) throw Error('返回格式请选择 pcm、wav、base64 或 url。')
  return t
}

export function speechType(c) {
  if (c.speech?.type && c.speech.type !== 'auto') return c.speech.type
  const url = new URL(c.apiBase)
  if (url.hostname === 'voice.cn-beijing.volces.com') return 'doubao'
  if (/^(gpt-.*-tts|tts-1)(-|$)/i.test(c.model) || url.hostname === 'api.openai.com' || /\/audio\/speech\/?$/.test(url.pathname)) return 'openai'
  return 'deepseek'
}

export function providerRequest(c, text) {
  const type = speechType(c)
  const { voice, resource, template } = c.speech || {}
  const url = new URL(c.apiBase)
  const headers = { 'content-type': 'application/json' }
  const vars = { voice: voice || (type === 'openai' ? 'alloy' : ''), resource, model: c.model, text }
  const fill = (s, values) => s.replace(/{{(\w+)}}/g, (_, k) => {
    if (!Object.hasOwn(values,k) || !values[k]) throw Error('请填写语音参数 ' + k)
    return values[k]
  })
  let t
  if (type === 'openai') {
    if (!/\/audio\/speech\/?$/.test(url.pathname)) url.pathname = (url.pathname === '/' ? '/v1' : url.pathname.replace(/\/$/,'')) + '/audio/speech'
    t = {body:{model:'{{model}}',input:'{{text}}',voice:'{{voice}}',response_format:'pcm'}}
  } else if (type === 'doubao') {
    vars.voice ||= 'multi_female_tuanzi_v3_uranus_bigtts'
    if (url.pathname === '/') url.pathname = '/api/v3/text-to-speech/{voice_id}/streaming'
    t = {headers:{'X-Api-Key':'{{key}}',...(resource ? {'X-Api-Resource-Id':'{{resource}}'} : {})},
      response:'events',body:{model_id:'{{model}}',text:'{{text}}',output_format:{format:'pcm',sample_rate:24000}}}
  } else t = parseTemplate(template)
  const endpoint = url.href.replace(/(?:%7B|\{){1,2}voice(?:_id)?(?:%7D|\}){1,2}/gi, () => encodeURIComponent(fill('{{voice}}',vars)))
  for (const [k,v] of Object.entries(t.headers || {Authorization:'Bearer {{key}}'})) {
    headers[k] = fill(v,{key:c.apiKey,resource,voice,model:c.model})
  }
  const body = JSON.stringify(t.body, (_,v) => typeof v === 'string' ? fill(v,vars) : v)
  return {endpoint, headers, body, response:t.response || 'pcm', field:t.field || 'audio', audio:t.audio || 'pcm'}
}

async function* doubaoAudio(body) {
  let pending = ''
  let received = false
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      const e = JSON.parse(line)
      if (e.error) throw Error(e.error.message || '豆包合成失败。')
      if (e.audio) {
        const bytes = Buffer.from(e.audio,'base64')
        if (!bytes.length || bytes.length % 2 || bytes.toString('ascii',0,3)==='ID3') throw Error('豆包音频格式异常。')
        received = true
        yield bytes
      }
      if (e.is_final && received) return
    }
  }
  if (pending.trim()) {
    const e = JSON.parse(pending)
    if (e.error) throw Error(e.error.message || '豆包合成失败。')
    if (e.is_final && received) return
  }
  throw Error(received ? '豆包语音传输中断。' : '豆包没有返回音频。')
}

export async function providerAudio(r, p, fetchImpl, signal) {
  if (p.response === 'events') {
    const chunks = doubaoAudio(r.body)
    const first = await chunks.next()
    return Readable.toWeb(Readable.from((async function* () {
      yield first.value
      yield* chunks
    })(),{objectMode:false}))
  }
  const mime = () => r.headers.get('content-type') || ''
  let data
  if (['url','base64'].includes(p.response)) {
    const value = p.field.split('.').reduce((obj,k) => obj?.[k], await r.json())
    if (typeof value !== 'string' || !value) throw Error('未找到音频字段 ' + p.field)
    if (p.response === 'url') {
      const url = new URL(value)
      if (url.origin !== new URL(p.endpoint).origin) throw Error('仅允许下载同一服务地址的音频。')
      r = await fetchImpl(url.href,{signal,redirect:'error'})
      if (!r.ok) throw Error('下载语音失败。')
    } else data = Buffer.from(value,'base64')
  }
  if (!data && !/^(audio\/(pcm|raw|x-pcm|wav|x-wav)|application\/octet-stream)(;|$)/i.test(mime())) throw Error('请将语音返回格式设为 PCM 或 WAV。')
  if (!data && p.response === 'pcm' && !/wav/i.test(mime())) return r.body
  data ??= Buffer.from(await r.arrayBuffer())
  if (data.toString('ascii',0,4) === 'RIFF' || p.response === 'wav' || p.audio === 'wav') {
    if (data.toString('ascii',8,12) !== 'WAVE' || data.readUInt16LE(20)!==1 || data.readUInt16LE(22)!==1 || data.readUInt32LE(24)!==24000 || data.readUInt16LE(34)!==16)
      throw Error('需要 24000 Hz、16 位、单声道 WAV。')
    let i = 12
    while (i+8 <= data.length && data.toString('ascii',i,i+4)!=='data') {
      const n = data.readUInt32LE(i+4)
      i += 8+n+n%2
    }
    data = data.subarray(i+8,i+8+data.readUInt32LE(i+4))
  }
  if (!data.length || data.length%2) throw Error('语音数据不完整。')
  return new Response(data).body
}
