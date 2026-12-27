import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const speechSource = fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')

function load(fetch, extra = {}) {
  const context = vm.createContext({
    RECEIVER: 'http://127.0.0.1:7239', fetch, showToast() {}, ...extra,
  })
  vm.runInContext(speechSource, context)
  return vm.runInContext('localSpeech', context)
}

test('语音设置都在模型配置的页签里，旧的独立入口已经移除', () => {
  const ids = new Set()
  for (const source of [speechSource, sidebarSource]) {
    for (const match of source.matchAll(/getElementById\((['"])((?:api-)?(?:speech|tts)[^'"]*)\1\)/g)) ids.add(match[2])
  }
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), '侧栏缺少 #' + id)
  assert.match(html, /id="api-speech-tab"/)
  assert.match(html, /id="api-tts-tab"/)
  assert.match(html, /id="api-speech-page"/)
  assert.match(html, /id="api-tts-page"/)
  assert.match(html, /id="speech-local-recheck"/)
  assert.match(html, /id="speech-remove"/)
  assert.match(sidebarSource, /voiceRequest\('remove'/)
  // 模型文件没到位就要有下载入口；运行组件缺失不能把下载按钮一起藏掉。
  assert.match(sidebarSource, /download\.hidden = status\.downloading \|\| status\.localReady \|\| status\.modelPresent\r?\n/)
  assert.doesNotMatch(html, /id="speech-setup"/)
  assert.doesNotMatch(html, /id="mm-speech-config"/)
  assert.doesNotMatch(html, /id="speech-existing"/)
  assert.doesNotMatch(html, /id="speech-directory"/)
  assert.doesNotMatch(html, /id="speech-use-directory"/)
  assert.doesNotMatch(html, /使用已有模型/)
  assert.doesNotMatch(sidebarSource, /speech-use-directory|speech-directory|\/speech\/directory/)
})

test('语音合成页提供本机朗读语速选项，并用扩展存储记住选择', () => {
  assert.match(html, /id="tts-speed-choice"/)
  assert.match(html, /name="tts-speed" value="0\.75"/)
  assert.match(html, /name="tts-speed" value="1"/)
  assert.match(html, /name="tts-speed" value="1\.25"/)
  assert.match(html, /name="tts-speed" value="1\.5"/)
  assert.match(html, /id="tts-speed-label">语速</)
  assert.match(html, /<script src="speech-stretch\.js"><\/script>[\s\S]{0,120}<script src="sidebar\.js"><\/script>/)
  assert.match(sidebarSource, /chrome\.storage\.local\.get\(TTS_SPEED_KEY\)/)
  assert.match(sidebarSource, /chrome\.storage\.local\.set\(\{ \[TTS_SPEED_KEY\]: speed \}\)/)
  assert.match(sidebarSource, /audio\.preservesPitch = true/)

  const start = sidebarSource.indexOf("const TTS_SPEED_KEY = 'ttsSpeed'")
  const end = sidebarSource.indexOf('function speechBilledChars(', start)
  assert.ok(start >= 0 && end > start, '找不到朗读语速选项定义')
  const helpers = vm.runInNewContext(
    sidebarSource.slice(start, end) + '\n;({ normalizeTtsSpeed, TTS_SPEED_OPTIONS })',
    {},
  )
  assert.deepEqual(Array.from(helpers.TTS_SPEED_OPTIONS), [0.75, 1, 1.25, 1.5])
  assert.equal(helpers.normalizeTtsSpeed('1.25'), 1.25)
  assert.equal(helpers.normalizeTtsSpeed('1.3'), 1)
  assert.equal(helpers.normalizeTtsSpeed(undefined), 1)
})

test('语音合成只留独立的「试听」和「保存」，不再有「保存并试听」', () => {
  const start = html.indexOf('id="api-tts-page"')
  const end = html.indexOf('</section>', start)
  const page = html.slice(start, end)
  assert.ok(page.includes('id="tts-test"') && page.includes('>试听</button>'))
  assert.ok(page.includes('id="tts-save-btn">保存</button>'))
  assert.ok(!html.includes('保存并试听'))
  assert.ok(!html.includes('tts-preview-btn'))
  assert.ok(sidebarSource.includes("document.getElementById('tts-test')?.addEventListener('click'") )
  assert.ok(!sidebarSource.includes('saveTtsConfig(true)'))
  assert.ok(sidebarSource.includes('fetch(`${RECEIVER}/speech/preview`'))
  assert.ok(sidebarSource.includes('JSON.stringify(ttsFormPayload())'))
  assert.ok(sidebarSource.includes('test.disabled = voiceTtsPending || unsupported'))
  assert.ok(!sidebarSource.includes("voiceField('preview-btn')"), '删按钮后不能再引用 preview-btn，否则打开模型配置会抛错')
})

test('朗读语速归「模型配置 → 语音合成」，旧语音输入页与其中的朗读分组已移除', () => {
  assert.doesNotMatch(html, /voice-quote-trigger|自动划线口令/)
  assert.doesNotMatch(sidebarSource, /VOICE_QUOTE_TRIGGER|voiceQuoteTrigger/)
  assert.doesNotMatch(html, /voice-section-title|voice-lazy|tts-tool-picker/)
  const start = html.indexOf('id="api-tts-page"')
  const end = html.indexOf('</section>', start)
  assert.ok(start >= 0 && end > start, '找不到语音合成页')
  assert.ok(html.slice(start, end).includes('id="tts-speed-choice"'), '语速选择应在语音合成页内')
  assert.ok(html.slice(start, end).includes('id="tts-test-status"'), '试听状态应在语音合成页内')
})

test('DeepSeek API 就绪时，即使没装本地模型和运行组件也能直接用', async () => {
  const speech = load(async () => ({ ok: true, json: async () => ({
    provider: 'deepseek', ready: true, runtime: false,
  }) }))
  assert.equal(await speech.prepare(), true)
})

test('识别方式没就绪时，打开模型配置的语音识别页并提示再试', async () => {
  const calls = []
  const opened = []
  const toasts = []
  const speech = load(async (url) => {
    calls.push(url)
    return { ok: true, json: async () => ({ provider: 'local', ready: false, runtime: true }) }
  }, {
    window: { CoreadOpenSpeechRecognition: () => opened.push(true) },
    showToast: (message, error) => toasts.push({ message, error }),
  })
  assert.equal(await speech.prepare(), false)
  assert.deepEqual(opened, [true])
  assert.equal(toasts.length, 1)
  assert.match(toasts[0].message, /语音识别/)
  assert.equal(toasts[0].error, true)
  assert.deepEqual(calls, ['http://127.0.0.1:7239/speech/status'])
})

test('保存就只保存：写入配置、关闭面板，不顺带试听', async () => {
  const elements = {}
  for (const id of ['tts-type','tts-speaker','tts-resource','tts-template','tts-base','tts-model','tts-err']) {
    assert.ok(html.includes('id="'+id+'"'))
    elements[id] = {value:''}
  }
  elements['tts-type'].value = 'doubao'
  elements['tts-speaker'].value = 'voice'
  const calls = []
  const start = sidebarSource.indexOf('function ttsFormPayload(')
  const end = sidebarSource.indexOf("document.getElementById('tts-save-btn')",start)
  await vm.runInNewContext(sidebarSource.slice(start,end)+'\nsaveTtsConfig()',{
    RECEIVER:'', voiceListType:'doubao', document:{getElementById:id=>elements[id]},
    fetch:async (_,o)=>{calls.push(JSON.parse(o.body).speech.voice);return {ok:true,json:async()=>({ok:true})}},
    closeApiConfig:()=>calls.push('close'), showToast:()=>calls.push('toast'),
    refreshVoiceSettings:async()=>calls.push('refresh'),testTts:async()=>calls.push('play')
  })
  assert.deepEqual(calls,['voice','close','toast'])
})

test('试听只预览当前表单的草稿，不保存也不改配置', async () => {
  const start = sidebarSource.indexOf('async function testTts()')
  const end = sidebarSource.indexOf('function openApiConfig(', start)
  assert.ok(start >= 0 && end > start, '找不到 testTts')
  const fields = { 'tts-test-status': { dataset: {}, textContent: '' } }
  const calls = []
  const ctx = vm.createContext({
    voiceTtsPending: false, voiceStatus: null, RECEIVER: 'http://127.0.0.1:7239',
    normalizeTtsSpeed: Number,
    document: {
      getElementById: id => fields[id] ?? null,
      querySelector: sel => sel === '#tts-speed-choice input:checked' ? { value: '1.25' } : null,
    },
    ttsFormPayload: () => ({ ttsBase: 'https://voice.example/v1', ttsKey: 'sk-draft', ttsModel: 'tts-model', followChat: false, speech: { type: 'doubao', voice: 'draft-voice' } }),
    setVoiceBusy: busy => calls.push('busy:' + busy),
    stopTtsPreview: () => calls.push('stopPreview'),
    stopReplySpeech: () => calls.push('stopReply'),
    playTtsBlob: async (_blob, speed) => calls.push('play:' + speed),
    renderVoiceSettings: () => calls.push('renderVoiceSettings'),
    fetch: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, blob: async () => ({ size: 3 }) } },
  })
  await vm.runInNewContext(sidebarSource.slice(start, end) + '\ntestTts()', ctx)
  const req = calls.find(c => c && c.url)
  assert.equal(req.url, 'http://127.0.0.1:7239/speech/preview', '试听应走只预览、不保存的接口')
  assert.equal(req.body.ttsKey, 'sk-draft')
  assert.equal(req.body.speech.voice, 'draft-voice')
  assert.ok(calls.includes('play:1.25'), '按选中的语速播放')
  assert.equal(fields['tts-test-status'].textContent, '正在播放…')
})

test('音色搜索支持名称、场景和方言组合筛选',()=>{
  const source = sidebarSource.slice(sidebarSource.indexOf('function matchesVoice('),sidebarSource.indexOf('function renderVoiceList('))
  const matches = vm.runInNewContext(source+'\nmatchesVoice')
  const v = {name:'团子',scene:'通用场景',gender:'女声',dialect:false}
  assert.ok(matches(v,'团','女声'))
  assert.ok(matches(v,'通用',''))
  assert.equal(matches(v,'','男声'),false)
  assert.equal(matches(v,'','方言'),false)
  assert.ok(matches({...v,dialect:true},'','方言'))
})

test('切换服务后忽略旧清单，听官方样例不保存也不发合成请求',async()=>{
  const source=sidebarSource.slice(sidebarSource.indexOf('let voiceListGeneration'),sidebarSource.indexOf('function ttsFormPayload('))
  const el=()=>({value:'',children:[],append(...nodes){this.children.push(...nodes)},replaceChildren(){this.children=[]},
    get childElementCount(){return this.children.length},setAttribute(){},addEventListener(){}})
  const fields={}
  const getElementById=id=>fields[id]??=el()
  const requests=[], sounds=[]
  const ctx=vm.createContext({
    document:{getElementById,createElement:el}, URL,RECEIVER:'',stopTtsPreview(){},stopReplySpeech(){},
    ttsFormPayload:()=>({speech:{type:'auto'}}),setTimeout:fn=>fn(),clearTimeout(){},
    fetch:url=>new Promise(resolve=>requests.push({url,resolve})),
    Audio:class {constructor(url){sounds.push(url)} play(){}}
  })
  vm.runInContext(source+'\nscheduleVoices();scheduleVoices()',ctx)
  const respond=async(i,id)=>{
    requests[i].resolve({ok:true,json:async()=>({type:'doubao',voices:[{id,name:id,sample:'https://portal.volccdn.com/sample.wav'}]})})
    await new Promise(resolve=>setImmediate(resolve))
  }
  await respond(1,'new')
  await respond(0,'old')
  const [choose,play]=fields['tts-list'].children[0].children
  await play.onclick()
  assert.equal(sounds.length,1)
  assert.equal(requests.length,2)
  assert.equal(fields['tts-speaker'].value,'')
  choose.onclick()
  assert.equal(fields['tts-speaker'].value,'new')
})

test('模型页只有一个音色选择；应用音色时保留模型和模板，不重发密钥', async()=>{
  assert.doesNotMatch(html,/name="tts-voice"/)
  assert.equal(html.match(/id="tts-picker"/g).length,1)
  const saved = {custom:{apiBase:'https://example.org',model:'doubao-seed-tts-3.0',speech:{type:'auto',template:'{}'}}}
  const fields = {}, posts = []
  const context = vm.createContext({
    toolboxVoiceConfig:saved,toolboxVoiceSaving:false,voiceListType:'doubao',voicePreviewGeneration:0,
    voiceField:id=>fields[id]??={},fetchApiConfig:async()=>({tts:saved}), RECEIVER:'',
    stopReplySpeech(){},stopTtsPreview(){},renderVoiceList(){},
    fetch:async(_,o)=>{
      const body=JSON.parse(o.body)
      posts.push(body)
      return {ok:true,json:async()=>({ok:true,tts:{custom:{...saved.custom,speech:body.speech}}})}
    }
  })
  const source=sidebarSource.slice(sidebarSource.indexOf('async function applyToolboxVoice'),sidebarSource.indexOf('let voiceListGeneration'))
  await vm.runInContext(source+'\napplyToolboxVoice("demo")',context)
  assert.deepEqual(posts,[{ttsBase:'https://example.org',ttsModel:'doubao-seed-tts-3.0',speech:{type:'auto',template:'{}',voice:'demo'}}])
  assert.equal(fields.speaker.value,'demo')
  assert.equal(fields.picker.open,false)
})

test('跟随对话时不提交独立服务的地址、密钥、模板或音色',()=>{
  const el = { 'tts-follow':{checked:true},'tts-speaker':{value:'tide'},'tts-key':{value:'private'},
    'tts-base':{value:'https://voice.example'},'tts-template':{value:'private-template'} }
  const start = sidebarSource.indexOf('function ttsFormPayload(')
  const end = sidebarSource.indexOf('async function saveTtsConfig(',start)
  const payload = vm.runInNewContext(sidebarSource.slice(start,end)+'\nttsFormPayload()',
    {document:{getElementById:id=>el[id]}})
  assert.deepEqual(JSON.parse(JSON.stringify(payload)),{followChat:true,speech:{type:'auto',voice:'tide'}})
  for (const id of ['vision','tts']) {
    assert.ok(html.includes('id="'+id+'-follow"'))
    assert.ok(html.includes('id="'+id+'-independent"'))
  }
})

test('旧后台仍可点跟随，提示升级并阻止误保存，重新连接后恢复保存',async()=>{
  const fields={}
  const getElementById=id=>fields[id]??={dataset:{},addEventListener(_,fn){this.change=fn}}
  const code=sidebarSource.slice(sidebarSource.indexOf('function renderModelSource('),sidebarSource.indexOf('function fillVisionForm('))
  const ctx=vm.createContext({document:{getElementById},voiceHost:()=>'',voiceField:id=>getElementById('tts-'+id),
    fetchApiConfig:async()=>({tts:{followChat:false}}),scheduleVoices(){},renderTtsSettings(){}})
  vm.runInContext(code+'\nfillModelSource("tts",{tts:{}})',ctx)
  assert.ok(!fields['tts-follow'].disabled)
  assert.equal(fields['tts-source-note'].hidden,false)
  fields['tts-follow'].checked=true
  fields['tts-source'].change()
  assert.equal(fields['tts-linked'].hidden,false)
  assert.equal(fields['tts-save-btn'].disabled,true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(fields['tts-save-btn'].disabled,false)
  assert.equal(fields['tts-source-note'].hidden,true)
})
