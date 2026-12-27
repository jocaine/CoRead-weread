import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const speechCss = fs.readFileSync(new URL('../speech-ui.css', import.meta.url), 'utf8')

test('语音识别页是「使用对话模型 / 本机模型 / 配置其他 API」三选一，接口类型可手选', () => {
  for (const value of ['deepseek', 'local', 'custom']) {
    assert.match(html, new RegExp('name="speech-provider" value="' + value + '"'))
  }
  assert.match(html, /id="speech-provider-choice" class="segmented model-source"/)
  assert.match(html, /<span>使用对话模型<\/span>/)
  assert.match(html, /<span>本机模型<\/span>/)
  assert.match(html, /<span>其他 API<\/span>/)
  assert.doesNotMatch(html, /class="speech-choices"/)
  for (const value of ['auto', 'deepseek', 'openai', 'custom']) {
    assert.match(html, new RegExp('<option value="' + value + '">'))
  }
  assert.match(html, /id="speech-protocol"[^>]*>[\s\S]*?<option value="deepseek">DeepSeek 语音接口/)
  assert.match(html, /id="speech-model"/)
  // 接口类型用和朗读页同一套自绘下拉菜单，不弹浏览器原生 select（原生蓝底列表与面板样式不一致）
  assert.match(sidebarSource, /installSpeechMenu\(document\.getElementById\('speech-protocol'\),'接口类型'\)/)
  assert.match(sidebarSource, /getElementById\('speech-protocol'\)\?\.syncMenu\?\.\(\)/)
  assert.match(html, /id="speech-custom-base"/)
  assert.match(html, /id="speech-custom-key"/)
  assert.match(html, /id="speech-template"/)
  assert.match(html, /id="speech-follow-capability"/)
  assert.match(html, /id="speech-capability-recheck"/)
})

test('模型配置页签按能力命名：对话 → 识图 → 语音识别 → 语音合成 → 向量（向量放最后）', () => {
  const start = html.indexOf('id="api-tabs"')
  const end = html.indexOf('</div>', start)
  const block = html.slice(start, end)
  const ids = [...block.matchAll(/id="(api-[a-z-]+-tab)"/g)].map(m => m[1])
  assert.deepEqual(ids, ['api-chat-tab', 'api-vision-tab', 'api-speech-tab', 'api-tts-tab', 'api-embedding-tab'])
  assert.deepEqual([...block.matchAll(/aria-selected="[^"]+"[^>]*>([^<]+)</g)].map(m => m[1]), ['对话', '识图', '语音识别', '语音合成', '向量'])
})

test('弹窗标题和入口叫「模型配置」，每个页签下用一句话写清影响的功能', () => {
  assert.match(html, /<span class="api-title">模型配置<\/span>/)
  assert.match(html, /<span class="mm-name">模型配置<\/span>/)
  const scopes = {
    'api-chat-page': '用于共读对话、自由对话、代读和划词翻译。',
    'api-vision-page': '用于框选翻译、框选识别和图片文字识别。',
    'api-speech-page': '用于语音输入和视频转写。',
    'api-tts-page': '用于朗读回复和 QQ 语音回复。',
    'api-embedding-page': '用于个人数据库：在本机找回旧讨论。',
  }
  for (const [pageId, sentence] of Object.entries(scopes)) {
    const start = html.indexOf(`id="${pageId}"`)
    const end = html.indexOf('</section>', start)
    assert.ok(start >= 0 && end > start, '缺少 ' + pageId)
    assert.ok(html.slice(start, end).includes(`<p class="api-scope">${sentence}</p>`), pageId + ' 缺少影响说明')
  }
})

test('新增的能力提示样式用项目刻度：4px 间距、11px 字号不越界、状态颜色走语义 token', () => {
  assert.match(speechCss, /\.speech-capability-row\s*\{[^}]*gap: 4px 10px[^}]*margin: 2px 4px 10px/)
  assert.match(speechCss, /\.speech-capability\s*\{[^}]*font-size: 11px; line-height: 20px/)
  assert.doesNotMatch(speechCss, /\.speech-capability-row\s*\{[^}]*margin: 2px 3px/)
  assert.match(speechCss, /\.speech-capability\[data-state="unsupported"\][^{]*\{[^}]*var\(--co-danger-text\)/)
  assert.match(speechCss, /\.speech-capability\[data-state="unknown"\][^{]*\{[^}]*var\(--co-warn\)/)
  assert.match(speechCss, /prefers-reduced-motion: reduce[^}]*#speech-provider-choice/)
  assert.match(speechCss, /pointer: coarse[^}]*#speech-provider-choice[^}]*min-height: 44px/)
})

test('识图、语音合成也带对话模型能力提示和重新检测入口', () => {
  for (const id of ['vision', 'tts']) {
    assert.match(html, new RegExp('id="' + id + '-capability-row"'))
    assert.match(html, new RegExp('id="' + id + '-capability"'))
    assert.match(html, new RegExp('id="' + id + '-capability-recheck"'))
  }
})

test('保存语音识别设置走 /speech/settings，并带上接口类型、模型、模板与其他 API 的地址/Key', () => {
  assert.match(sidebarSource, /voiceRequest\('settings', payload\)/)
  for (const field of ['protocol', 'model', 'template', 'customBase', 'customKey', 'clearCustomKey']) {
    assert.match(sidebarSource, new RegExp(field))
  }
  assert.doesNotMatch(sidebarSource, /voiceRequest\('provider'/)
})

test('能力检测走 /api-config/capability，欠费/未确认不把「跟随」选项锁死，只有明确不支持才禁用保存', () => {
  assert.match(sidebarSource, /fetch\(RECEIVER \+ '\/api-config\/capability'/)
  assert.match(sidebarSource, /body: JSON.stringify\(\{ modality, refresh \}\)/)
  assert.match(sidebarSource, /input\.dataset\.capability === 'unsupported'/)
  assert.doesNotMatch(sidebarSource, /dataset\.capability === 'unknown'[^\n]*disabled/)
  const saveBlock = sidebarSource.slice(sidebarSource.indexOf("const followRadio = capabilityInput('asr')"))
  assert.match(saveBlock, /save\.disabled[\s\S]{0,200}dataset\.capability === 'unsupported'/)
})

test('renderModelSource：能力明确不支持时提示原因并阻止保存；未确认时不阻止', () => {
  const start = sidebarSource.indexOf('function renderModelSource(')
  const end = sidebarSource.indexOf('function fillModelSource(', start)
  assert.ok(start >= 0 && end > start)
  const code = sidebarSource.slice(start, end) + '\nrenderModelSource("vision")'
  const run = (capability, message = '') => {
    const fields = {}
    const get = id => fields[id] ??= { dataset: {}, hidden: false, disabled: false, textContent: '' }
    get('vision-follow').checked = true
    get('vision-follow').dataset.capability = capability
    get('vision-follow').dataset.capabilityMessage = message
    vm.runInNewContext(code, { document: { getElementById: get }, voiceField: id => get('tts-' + id) })
    return fields
  }
  let fields = run('unsupported', '当前对话模型不支持图片输入，无法沿用。')
  assert.equal(fields['vision-save-btn'].disabled, true)
  assert.equal(fields['vision-capability-row'].hidden, false)
  assert.match(fields['vision-capability'].textContent, /不支持图片输入/)
  fields = run('unknown', '当前对话模型的账户余额不足（欠费），暂时无法检测。')
  assert.equal(fields['vision-save-btn'].disabled, false)
  assert.equal(fields['vision-capability-row'].hidden, false)
  assert.match(fields['vision-capability'].textContent, /余额不足/)
  fields = run('supported', '当前对话模型支持图片输入。')
  assert.equal(fields['vision-save-btn'].disabled, false)
  fields = run('supported')
  fields['vision-follow'].checked = false
  // 单独设置时能力行收起
  const result = run('supported')
  result['vision-follow'].checked = false
})

test('语音识别未配置对话模型时只留一句提示，不提前展示接口类型和识别模型', () => {
  assert.match(html, />去配置对话模型</)
  assert.doesNotMatch(html, /去对话模型配置 API/)
  const start = sidebarSource.indexOf('function renderSpeechSettings(')
  const end = sidebarSource.indexOf('function renderTtsSettings(', start)
  const code = sidebarSource.slice(start, end)
  assert.match(code, /const chatMissing = provider === 'deepseek' && !status\.apiConfigured/)
  assert.match(code, /remote\.hidden = provider === 'local' \|\| chatMissing/)
  assert.match(code, /apiStatus\.textContent = '尚未配置对话模型，请先填写 API 地址和 Key。'/)
  assert.match(code, /apiSummary\.hidden = chatMissing/)
  assert.doesNotMatch(sidebarSource, /还需要填写对话模型的 API 地址和 Key/)
})

test('语音识别状态归一化：custom 不乱归到 DeepSeek，并带出接口类型与新配置', () => {
  const start = sidebarSource.indexOf('function normalizedVoiceStatus(')
  const end = sidebarSource.indexOf('function voiceHost(', start)
  const normalize = vm.runInNewContext(sidebarSource.slice(start, end) + '\nnormalizedVoiceStatus', {})
  const status = normalize({
    provider: 'custom', asrConfigured: true, speechProtocol: 'openai', speechModel: 'whisper-1',
    speechTemplate: '', custom: { apiBase: 'https://asr.example/v1', hasApiKey: true, apiKeyMasked: '••••1234' },
  })
  assert.equal(status.provider, 'custom')
  assert.equal(status.speechProtocol, 'openai')
  assert.equal(status.speechModel, 'whisper-1')
  assert.equal(status.custom.apiBase, 'https://asr.example/v1')
  assert.equal(status.asrConfigured, true)
  assert.equal(normalize({ provider: 'deepseek' }).speechProtocol, 'auto')
})
