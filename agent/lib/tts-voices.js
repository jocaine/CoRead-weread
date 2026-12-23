import { speechType } from './tts-provider.js'
import fallback from './doubao-voices.json' with { type: 'json' }

const source = 'https://docs.volcengine.com/docs/doubao-voice/voice-list-3-0-1?lang=zh'
const prefix = 'https://portal.volccdn.com/obj/volcfe/cloud-universal-doc/'
export function parseCatalog(html) {
  const rows = new Map()
  const page = html.replaceAll('\\u002F','/').replaceAll('\\u003C','<').replaceAll('\\u003E','>')
  for (const [row] of page.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
    const cells = Array.from(row.matchAll(/<td\b[\s\S]*?<\/td>/gi), ([x]) => x.replace(/<[^>]*>|\u200b/g,'').trim())
    const [scene,name,id,language] = cells
    if (!name || !/^[\w-]+_bigtts$/.test(id)) continue
    const file = row.split(prefix)[1]?.match(/^upload_\w+\.(wav|mp3)/)?.[0]
    if (!rows.has(id) || file) rows.set(id,{id,name,language,scene,file})
  }
  return [...rows.values()]
}

let cache
async function catalog(refresh) {
  if (!refresh && cache?.expires > Date.now()) return cache.value
  try {
    // 官方文档偶尔仅返回编辑器数据，遇到这种版本再取一次。
    const signal = AbortSignal.timeout(6500)
    let voices = []
    for (let i = 0; i < 2 && !voices.length; i++) {
      const r = await fetch(source,{signal,redirect:'error'})
      if (!r.ok) throw Error()
      voices = parseCatalog(await r.text())
    }
    if (voices.length < fallback.length || !voices.some(v=>v.file)) throw Error()
    const value = {voices,source:'官方清单'}
    cache = {value,expires:Date.now()+86400000}
    return value
  } catch {
    return {voices:cache?.value.voices || fallback,source:'更新失败，使用本地清单'}
  }
}

export async function voiceList(c,refresh=false) {
  const type = speechType(c)
  if (type === 'custom' && c.speech.template) {
    const {voicesPath} = JSON.parse(c.speech.template)
    if (voicesPath) {
      const url = new URL(voicesPath,c.apiBase)
      if (url.origin !== new URL(c.apiBase).origin || !c.apiKey) throw Error('查询音色需要同一服务地址和密钥。')
      const r = await fetch(url,{headers:{Authorization:'Bearer '+c.apiKey},signal:AbortSignal.timeout(5000),redirect:'error'})
      if (!r.ok) throw Error('查询音色失败，请手填编号。')
      const data = await r.json()
      const rows = data.voices || data.data || data
      if (!Array.isArray(rows)) throw Error('服务没有返回音色列表。')
      const voices = rows.slice(0,500).map(v=>({id:v.voice_id || v.id,name:v.name || v.voice_id || v.id}))
        .filter(v=>typeof v.id==='string' && typeof v.name==='string')
      return {type,source:'服务返回',voices}
    }
  }
  if (type === 'doubao') {
    const {voices,source} = await catalog(refresh)
    return {type,source,voices:voices.map(({file,...v})=>({...v,
      gender:v.id.includes('_female_')?'女声':v.id.includes('_male_')?'男声':'',
      dialect:/话|粤语|方言/.test(v.language),
      sample:file ? prefix+file : ''
    }))}
  }
  if (type === 'openai') {
    const ids = 'alloy ash coral echo fable onyx nova sage shimmer'.split(' ')
    if (!/^tts-1/.test(c.model)) ids.push('ballad','verse','marin','cedar')
    return {type,source:'内置参考',voices:ids.map(id=>({id,name:id}))}
  }
  return {type,source:'内置',voices:type==='deepseek' ? [{id:'stella',name:'女声',gender:'女声'},{id:'tide',name:'男声',gender:'男声'}]:[]}
}
