import test from 'node:test'
import assert from 'node:assert/strict'
import {synthesizeSpeech, streamSpeech} from '../lib/local-speech.js'
import {providerRequest, validateSpeechOptions, speechType} from '../lib/tts-provider.js'
const config = {apiBase:'https://example.org/v1/audio/speech',apiKey:'fake-key',model:'m'}
const pcm = Buffer.from([1,0,2,0])
const audio = () => new Response(pcm,{headers:{'Content-Type':'audio/pcm'}})

test('旧页面试听返回 WAV，连续朗读保留原始声音', async () => {
  const options = {config,voice:'tide',fetch:(url,o)=>{
    assert.equal(url,config.apiBase)
    assert.deepEqual(JSON.parse(o.body),{input:'你好',model:'m',voice:'alloy',response_format:'pcm'})
    return audio()
  }}
  const wav = await synthesizeSpeech('你好',options)
  assert.equal(wav.readUInt32LE(24),24000)
  assert.deepEqual(wav.subarray(44),pcm)
  const chunks = []
  for await (const x of await streamSpeech('你好',options)) chunks.push(x)
  assert.deepEqual(Buffer.concat(chunks),pcm)
  assert.equal(speechType({...config,apiBase:'https://proxy.example/v1'}),'deepseek')
})
test('豆包完整地址和授权提示',async()=>{
  const c={...config,apiBase:'https://voice.cn-beijing.volces.com/api/v3/text-to-speech/{voice_id}/streaming'}
  const req = providerRequest(c,'你好')
  assert.equal(req.headers['X-Api-Resource-Id'],undefined)
  assert.equal(JSON.parse(req.body).model_id,'m')
  const events = '{"event":"ready"}\n{"audio":"AQACAA=="}\n{"is_final":true}'
  const wav = await synthesizeSpeech('你好',{config:c,fetch:()=>new Response(events)})
  assert.deepEqual(wav.subarray(44),pcm)
  c.speech={voice:'a/b',resource:'res'}
  const p=providerRequest(c,'你好')
  assert.match(p.endpoint,/a%2Fb\/streaming$/)
  assert.equal(p.headers['X-Api-Resource-Id'],'res')
  await assert.rejects(synthesizeSpeech('你好',{config:c,fetch:()=>Response.json({error:{message:'not granted'}},{status:500})}),/授权/)
})
test('自定义请求安全替换文本，读取内嵌音频和同源下载',async()=>{
  const text='a"\n{{key}}'
  for (const response of ['base64','url']) {
    const template=JSON.stringify({headers:{'x-key':'{{key}}'},body:{q:'{{text}}'},field:'data.file',response})
    const speech=validateSpeechOptions({type:'custom',template})
    const wav=await synthesizeSpeech(text,{config:{...config,speech},fetch:(url,o)=>{
      if (o.method) {
        assert.equal(JSON.parse(o.body).q,text)
        assert.equal(o.headers['x-key'],config.apiKey)
        return Response.json({data:{file:response==='base64'?pcm.toString('base64'):'https://example.org/file'}})
      }
      assert.equal(o.headers,undefined)
      return audio()
    }})
    assert.deepEqual(wav.subarray(44),pcm)
  }
})
