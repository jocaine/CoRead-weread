import test from 'node:test'
import assert from 'node:assert/strict'
import {voiceList,parseCatalog} from '../lib/tts-voices.js'
import catalog from '../lib/doubao-voices.json' with {type:'json'}

test('豆包清单去重、保留方言和官方样例，断网时仍可用',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error()})
  const {voices}=await voiceList({apiBase:'https://voice.cn-beijing.volces.com'})
  assert.equal(voices.length,new Set(catalog.map(v=>v.id)).size)
  assert.ok(voices.some(v=>v.dialect))
  assert.ok(voices.every(v=>v.sample.startsWith('https://portal.volccdn.com/')))
  const row='<tr><td>通用</td><td>团子</td><td>demo_bigtts</td><td>中文</td></tr>'
  assert.equal(parseCatalog(row+row).length,1)
})
test('按模型提供参考音色，自定义只向同一服务请求列表',async t=>{
  const apiBase='https://example.org/v1'
  assert.equal((await voiceList({apiBase,model:'tts-1'})).voices.length,9)
  assert.equal((await voiceList({apiBase})).voices[1].id,'tide')
  const custom=voicesPath=>voiceList({apiBase,apiKey:'test',speech:{type:'custom',template:JSON.stringify({voicesPath})}})
  await assert.rejects(custom('https://other.example/list'),/同一服务/)
  t.mock.method(globalThis,'fetch',async()=>Response.json({voices:[{voice_id:'a',name:'A'}]}))
  assert.deepEqual((await custom('/list')).voices,[{id:'a',name:'A'}])
})
