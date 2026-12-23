/**
 * 表单安全视图与「留空不改 Key」更新（2026-12）：Key 不再发给扩展，保存时空着≠清空。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  apiConfigForClient,
  maskApiKey, resolveTtsConfig, resolveVisionConfig,
  readApiConfigFile,
  updateApiConfigFromForm,
  updateVisionConfigFromForm,
  updateTtsConfigFromForm,
} from '../lib/api-config.js'

function setup(initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-api-form-'))
  const file = path.join(dir, 'api-config.json')
  const envFile = path.join(dir, 'no-env')
  if (initial) fs.writeFileSync(file, JSON.stringify(initial, null, 2))
  return { file, envFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('maskApiKey 只露尾号；短 Key 不给尾号；空值给空串', () => {
  assert.equal(maskApiKey('sk-1234567890abcdef'), '••••cdef')
  assert.equal(maskApiKey('short'), '••••')
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey(undefined), '')
  assert.ok(!maskApiKey('sk-1234567890abcdef').includes('123456'))
})

test('apiConfigForClient 不含任何明文 Key，只有掩码与是否已存', () => {
  const cfg = setup({
    apiBase: 'https://chat/v1', apiKey: 'sk-chat-secret-1111', model: 'chat-m',
    visionBase: 'https://vision/v1', visionKey: 'sk-vision-secret-2222', visionModel: 'vm',
    ttsBase: 'https://tts/v1', ttsKey: 'sk-tts-secret-3333', ttsModel: 'tm',
  })
  try {
    const view = apiConfigForClient({}, cfg.file, cfg.envFile)
    const text = JSON.stringify(view)
    for (const secret of ['sk-chat-secret-1111', 'sk-vision-secret-2222', 'sk-tts-secret-3333']) assert.ok(!text.includes(secret))
    assert.equal(text.includes('"apiKey"'), false, '响应里不应再有 apiKey 字段')
    assert.equal(view.hasApiKey, true)
    assert.equal(view.apiKeyMasked, '••••1111')
    assert.equal(view.vision.custom.apiKeyMasked, '••••2222')
    assert.equal(view.vision.custom.hasApiKey, true)
    assert.equal(view.tts.custom.apiKeyMasked, '••••3333')
    assert.equal(view.tts.effective.hasApiKey, true)
    assert.equal(view.configured, true)
  } finally { cfg.cleanup() }
})

test('对话配置：Key 留空 = 保留原值；填新值 = 替换；clearApiKey = 写空', () => {
  const cfg = setup({ apiBase: 'https://old/v1', apiKey: 'sk-original-key-9999', model: 'old-m', embedKey: 'keep-me' })
  try {
    let r = updateApiConfigFromForm({ apiBase: 'https://new/v1', apiKey: '', model: 'new-m', apiKeyMasked: '••••9999' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(r.ok, true)
    assert.equal(r.value.keyAction, 'keep')
    let back = readApiConfigFile(cfg.file)
    assert.equal(back.apiKey, 'sk-original-key-9999', '留空不能把掩码或空串写进文件')
    assert.equal(back.apiBase, 'https://new/v1')
    assert.equal(back.embedKey, 'keep-me')

    r = updateApiConfigFromForm({ apiBase: 'https://new/v1', apiKey: ' sk-new ', model: 'new-m' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(r.ok, true)
    assert.equal(r.value.keyAction, 'set')
    assert.equal(readApiConfigFile(cfg.file).apiKey, 'sk-new')

    r = updateApiConfigFromForm({ apiBase: 'https://new/v1', apiKey: '', clearApiKey: true, model: 'new-m' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(r.ok, true)
    assert.equal(r.value.keyAction, 'clear')
    assert.equal(readApiConfigFile(cfg.file).apiKey, '')
  } finally { cfg.cleanup() }
})

test('对话配置：Key 来自环境变量时留空保存不会把它压掉；没有任何 Key 且留空才报错', () => {
  const cfg = setup({ apiBase: 'https://file/v1', model: 'm' })
  const env = { COREAD_API_KEY: 'env-key' }
  try {
    const r = updateApiConfigFromForm({ apiBase: 'https://new/v1', apiKey: '', model: 'm' }, { env, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(r.ok, true)
    const back = readApiConfigFile(cfg.file)
    assert.equal(Object.prototype.hasOwnProperty.call(back, 'apiKey'), false, '文件里原来没有 apiKey 就继续没有，env 回退仍生效')
    const none = updateApiConfigFromForm({ apiBase: 'https://new/v1', apiKey: '', model: 'm' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(none.ok, false)
    assert.match(none.error, /API Key/)
  } finally { cfg.cleanup() }
})

test('对话配置：同时填新 Key 和 clearApiKey 被拒，不写文件', () => {
  const cfg = setup({ apiBase: 'https://old/v1', apiKey: 'sk-original', model: 'm' })
  try {
    const r = updateApiConfigFromForm({ apiBase: 'https://old/v1', apiKey: 'sk-new', clearApiKey: true, model: 'm' }, { env: {}, configFile: cfg.file, envFile: cfg.envFile })
    assert.equal(r.ok, false)
    assert.equal(readApiConfigFile(cfg.file).apiKey, 'sk-original')
  } finally { cfg.cleanup() }
})

test('翻译/识图覆盖项：Key 留空保留原覆盖 Key；清除写空（回退到对话模型）；填新值替换', () => {
  const cfg = setup({ apiBase: 'https://chat/v1', apiKey: 'sk-chat', model: 'cm', visionBase: 'https://v/v1', visionKey: 'sk-v-old', visionModel: 'vm' })
  try {
    let r = updateVisionConfigFromForm({ visionBase: 'https://v2/v1', visionKey: '', visionModel: 'vm2' }, { configFile: cfg.file })
    assert.equal(r.ok, true)
    assert.equal(r.value.keyAction, 'keep')
    let back = readApiConfigFile(cfg.file)
    assert.equal(back.visionKey, 'sk-v-old')
    assert.equal(back.visionBase, 'https://v2/v1')
    assert.equal(back.apiKey, 'sk-chat')

    r = updateVisionConfigFromForm({ visionBase: 'https://v2/v1', visionKey: '', clearVisionKey: true, visionModel: 'vm2' }, { configFile: cfg.file })
    assert.equal(r.ok, true)
    assert.equal(r.value.keyAction, 'clear')
    assert.equal(readApiConfigFile(cfg.file).visionKey, '')

    r = updateVisionConfigFromForm({ visionBase: '', visionKey: 'sk-v-new', visionModel: '' }, { configFile: cfg.file })
    assert.equal(r.value.keyAction, 'set')
    back = readApiConfigFile(cfg.file)
    assert.equal(back.visionKey, 'sk-v-new')
    assert.equal(back.visionBase, '')
  } finally { cfg.cleanup() }
})

test('语音合成覆盖项：留空保留原 Key；清除写空；填新值替换', () => {
  const cfg = setup({ apiBase: 'https://chat/v1', apiKey: 'sk-chat', model: 'cm', ttsBase: 'https://t/v1', ttsKey: 'sk-t-old', ttsModel: 'tm' })
  try {
    let r = updateTtsConfigFromForm({ ttsBase: 'https://t/v1', ttsKey: '', ttsModel: 'tm2' }, { configFile: cfg.file })
    assert.equal(r.value.keyAction, 'keep')
    assert.equal(readApiConfigFile(cfg.file).ttsKey, 'sk-t-old')

    r = updateTtsConfigFromForm({ ttsBase: 'https://t/v1', ttsKey: '', clearTtsKey: true, ttsModel: 'tm2' }, { configFile: cfg.file })
    assert.equal(r.value.keyAction, 'clear')
    assert.equal(readApiConfigFile(cfg.file).ttsKey, '')

    r = updateTtsConfigFromForm({ ttsBase: '', ttsKey: 'sk-t-new', ttsModel: '' }, { configFile: cfg.file })
    assert.equal(r.value.keyAction, 'set')
    assert.equal(readApiConfigFile(cfg.file).ttsKey, 'sk-t-new')
  } finally { cfg.cleanup() }
})

test('跟随对话不删除独立配置，切回时保留密钥与音色',()=>{
  const cfg=setup({apiBase:'https://chat',apiKey:'chat-secret',model:'chat',
    ttsBase:'https://tts',ttsKey:'tts-secret',ttsModel:'tts',ttsSpeech:{type:'doubao',voice:'a'},
    visionBase:'https://vision',visionKey:'vision-secret',visionModel:'vision'})
  const options={configFile:cfg.file}
  try {
    for(const [kind,save,resolve] of [['vision',updateVisionConfigFromForm,resolveVisionConfig],['tts',updateTtsConfigFromForm,resolveTtsConfig]]) {
      assert.ok(save({followChat:true},options).ok)
      const read=()=>resolve({},cfg.file,cfg.envFile).effective
      assert.equal(read().apiKey,'chat-secret')
      assert.equal(read().model,'chat')
      assert.equal(read().speech,undefined)
      const view=apiConfigForClient({},cfg.file,cfg.envFile)[kind]
      assert.equal(view.followChat,true)
      assert.equal(view.custom.apiBase,'https://'+kind)
      assert.ok(save({followChat:false,[kind+'Base']:view.custom.apiBase,[kind+'Model']:view.custom.model},options).ok)
      assert.equal(read().apiKey,kind+'-secret')
      if(kind==='tts') assert.equal(read().speech.voice,'a')
    }
  } finally {cfg.cleanup()}
})
