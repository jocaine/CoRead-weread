import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const sidebarSource = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const speechSource = fs.readFileSync(new URL('../local-speech.js', import.meta.url), 'utf8')
const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'))

test('识图模型配置在「模型配置」里，工具箱不再有那三个覆盖输入框', () => {
  assert.match(html, /id="api-vision-tab"[^>]*aria-label="识图模型"[^>]*>识图</)
  assert.match(html, /id="api-vision-page"/)
  for (const id of ['vision-base', 'vision-key', 'vision-model', 'vision-save-btn', 'vision-err']) {
    assert.ok(html.includes(`id="${id}"`), '模型配置缺少 #' + id)
  }
  assert.doesNotMatch(html, /id="tr-api-base"/)
  assert.doesNotMatch(html, /id="tr-api-key"/)
  assert.doesNotMatch(html, /id="tr-model"/)
  assert.doesNotMatch(html, /id="tr-base-model"|id="tr-endpoint"|id="tr-api-cfg-btn"/)
  assert.doesNotMatch(sidebarSource, /TR_OVERRIDE_FIELDS|saveTranslateOverride/)
  assert.match(sidebarSource, /async function migrateLegacyTranslateOverrides\(/)
  assert.match(sidebarSource, /fetch\(`\$\{RECEIVER\}\/api-config\/vision`/)
})

test('拓展功能与快捷键：页签只剩随身共读 / 自动代读 / 快捷键，旧翻译、语音输入页已移除', () => {
  assert.match(html, /<span class="api-title" id="tb-title">拓展功能与快捷键<\/span>/)
  assert.match(html, /<span class="mm-name">拓展功能与快捷键<\/span>/)
  assert.match(html, /data-tab="shortcuts"[^>]*>快捷键</)
  assert.match(html, /data-page="shortcuts"/)
  for (const bad of ['data-tab="translate"', 'data-tab="voice"', 'data-page="translate"', 'data-page="voice"']) assert.ok(!html.includes(bad), '旧页签/页应已移除：' + bad)
  for (const id of ['sc-open', 'sc-region', 'sc-selection', 'sc-voice', 'sc-shortcuts-btn', 'sc-voice-warn']) {
    assert.ok(html.includes(`id="${id}"`), '快捷键页缺少 #' + id)
  }
  // 快捷键页签里要能列出「截图（框选翻译）」和「语音输入」
  assert.match(html, /框选翻译（截图）[\s\S]{0,200}id="sc-region"/)
  assert.match(html, /语音输入[\s\S]{0,200}id="sc-voice"/)
  assert.ok(!html.includes('语音输入可在 Chrome 后台使用'), '快捷键页不再写 Chrome 专属的生效范围说明')
})

test('manifest 新增语音输入快捷键；后台与侧栏之间有唯一的语音命令通道', () => {
  const voice = manifest.commands['voice-input']
  assert.ok(voice, '缺少语音输入命令')
  assert.equal(voice.suggested_key.default, 'Ctrl+Shift+8')
  assert.equal(voice.global, true, '语音输入必须是全局快捷键（Chrome 不在前台也能按）')
  assert.doesNotMatch(voice.suggested_key.default, /Alt\+V/, 'Alt+V 被 Chrome 自带的查看菜单占用')
  assert.match(voice.description, /语音输入/)
  const worker = fs.readFileSync(new URL('../service_worker.js', import.meta.url), 'utf8')
  assert.match(worker, /command !== 'voice-input'/)
  assert.match(worker, /action: 'coreadVoiceInput'/)
  assert.match(sidebarSource, /action !== 'coreadVoiceInput'/)
  assert.match(sidebarSource, /function requestVoiceToggle\(/)
  assert.match(sidebarSource, /async function consumePendingVoiceCommand\(/)
  assert.ok(sidebarSource.includes('Alt+V 被浏览器占用'))
  assert.ok(html.includes('id="sc-shortcuts-btn">在浏览器中修改快捷键</button>'))
  assert.ok(!html.includes('在 Chrome 中修改快捷键'))
  assert.ok(sidebarSource.includes('edge://extensions/shortcuts'))
  assert.ok(sidebarSource.includes('chrome://extensions/shortcuts'))
})

test('拓展功能与快捷键页签排序：随身共读第一 → 自动代读 → 快捷键，默认落在随身共读', () => {
  const start = html.indexOf('id="tb-tabs"')
  const end = html.indexOf('</div>', start)
  const tabs = [...html.slice(start, end).matchAll(/<button class="tb-tab([^"]*)" data-tab="([^"]+)"/g)]
    .map(m => ({ on: m[1].includes('on'), tab: m[2] }))
  assert.deepEqual(tabs.map(t => t.tab), ['qq', 'reading', 'shortcuts'])
  assert.ok(tabs[0].on, '默认选中的应是第一项随身共读')
  assert.ok(tabs.slice(1).every(t => !t.on), '其他页签不应默认选中')
  assert.match(sidebarSource, /getElementById\('mm-toolbox'\)[^\n]*openToolbox\('qq'\)/)
})

test('懒人模式的开关、自动发送与自动朗读都有接线', () => {
  assert.match(speechSource, /async function microphone\(input, button, options = \{\}\)/)
  assert.match(speechSource, /options\.autoSend/)
  assert.match(speechSource, /options\.onTranscribed\(transcribedText\)/)
  assert.match(sidebarSource, /const VOICE_LAZY_KEY = 'voiceLazyMode'/)
  assert.match(sidebarSource, /autoSend: voiceLazyMode/)
  assert.match(sidebarSource, /submit\(\{ autoSpeak: true \}\)/)
  assert.match(sidebarSource, /async function submit\(options\)/)
  assert.match(sidebarSource, /lazySpeakPending = autoSpeak/)
})

test('模型配置 5 个页签可横向滚动：细滚动条 + 鼠标滚轮；选中项会滚进可视区', () => {
  assert.match(html, /\.api-tabs\s*\{[^}]*overflow-x:\s*auto/)
  assert.match(html, /\.api-tabs\s*\{[^}]*scrollbar-width:\s*thin/)
  assert.doesNotMatch(html, /\.api-tabs::-webkit-scrollbar\s*\{\s*display:\s*none/)
  assert.match(sidebarSource, /apiTabs\?\.addEventListener\('wheel'/)
  assert.match(sidebarSource, /function ensureApiTabVisible\(/)
})

test('语音输入有醒目的状态浮层：录音中显示正在听与计时，转写时显示正在识别', () => {
  assert.match(html, /id="voice-indicator"/)
  assert.match(html, /id="voice-indicator-text"/)
  assert.match(html, /id="voice-indicator-time"/)
  assert.match(html, /class="vi-bars"/)
  assert.match(speechSource, /indicator\.hidden = !\(state === 'recording' \|\| state === 'busy'\)/)
  assert.match(speechSource, /正在聆听…/)
  assert.match(speechSource, /正在识别…/)
  const css = fs.readFileSync(new URL('../speech-ui.css', import.meta.url), 'utf8')
  assert.match(css, /#voice-indicator\s*\{/)
  assert.match(css, /#voice-indicator\[hidden\]\s*\{\s*display:\s*none/)
  // 2026-12 按 Apple HIG 重做：浅色薄材质，不再用深色药丸/硬编码红黄点
  assert.match(css, /color-mix\(in srgb, var\(--co-canvas\) 82%, transparent\)/)
  assert.match(css, /prefers-reduced-transparency/)
  assert.doesNotMatch(css, /#ff6b5e|rgba\(20, 28, 24, 0\.9\)|border-radius:\s*999px/)
})

test('懒人模式只自动朗读「语音发出那一轮」的回复一次；开关关掉时不读', () => {
  const start = sidebarSource.indexOf('function maybeAutoSpeakReply(')
  // 仓库源文件是 CRLF；以函数结尾的 "\n}\n" 切片时把 CRLF / LF 都认上
  let end = sidebarSource.indexOf('\r\n}\r\n', start)
  if (end < 0) end = sidebarSource.indexOf('\n}\n', start)
  assert.ok(start >= 0 && end > start, '找不到 maybeAutoSpeakReply')
  const snippet = sidebarSource.slice(start, end + 3)

  function setup({ pending, lazy }) {
    const calls = []
    const context = {
      lazySpeakPending: pending,
      voiceLazyMode: lazy,
      replySpeechText: () => '回答正文',
      startReplySpeech: (button, text) => { calls.push({ button, text }) },
      document: { querySelectorAll: () => [] },
    }
    vm.createContext(context)
    vm.runInContext(snippet, context)
    context.fake = {
      querySelector(selector) {
        return selector === '.reply-speak' || selector === '.bubble' ? { selector } : null
      },
    }
    return { context, calls }
  }

  const a = setup({ pending: true, lazy: true })
  a.context.maybeAutoSpeakReply(a.context.fake)
  assert.deepEqual(a.calls.map((c) => c.text), ['回答正文'])
  assert.equal(a.context.lazySpeakPending, false, '读过一次就把标记清掉')
  a.context.maybeAutoSpeakReply(a.context.fake)
  assert.equal(a.calls.length, 1, '不会把同一条读两遍')

  const b = setup({ pending: true, lazy: false })
  b.context.maybeAutoSpeakReply(b.context.fake)
  assert.equal(b.calls.length, 0, '懒人模式关着时不该自动朗读')
  assert.equal(b.context.lazySpeakPending, false)

  const c = setup({ pending: false, lazy: true })
  c.context.maybeAutoSpeakReply(c.context.fake)
  assert.equal(c.calls.length, 0, '不是语音发出的那一轮不自动朗读')
})
