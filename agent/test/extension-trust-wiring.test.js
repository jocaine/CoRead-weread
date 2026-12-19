/**
 * 架构守卫（2026-12）：
 *   1. receiver 不做扩展 ID 精确核对：带 Origin 的请求只认 chrome-extension:// 前缀（网页仍拦），
 *      无 Origin 的本机/扩展页请求放行。本地打的测试版扩展从任意文件夹加载也能用。
 *   2. 配置接口不向扩展返回明文 Key；侧栏只显示掩码占位，留空 = 不改，清除要显式勾选。
 * 只读源码做静态断言，不需要启动 Chrome 或 receiver。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../../', import.meta.url)
const read = (p) => readFileSync(new URL(p, root), 'utf8')
const receiver = read('receiver/index.js')
const sidebar = read('extension/sidebar.js')
const html = read('extension/sidebar.html')

function functionSource(src, name) {
  const start = src.indexOf('function ' + name + '(')
  assert.ok(start >= 0, '找不到函数 ' + name)
  const end = src.indexOf('\n}', start)
  assert.ok(end > start)
  return src.slice(start, end + 2)
}

test('receiver 不再依赖按路径算扩展 ID 的白名单模块', () => {
  assert.doesNotMatch(receiver, /extension-auth\.js/)
  assert.doesNotMatch(receiver, /TRUSTED_EXTENSION_IDS/)
  assert.doesNotMatch(receiver, /trustedExtensionIds|isTrustedExtensionOrigin/)
})

test('isExtensionOnly：只按 chrome-extension:// 前缀放行，无 Origin 也放行；网页来源仍不放行', () => {
  const fn = functionSource(receiver, 'isExtensionOnly')
  assert.match(fn, /startsWith\('chrome-extension:\/\/'\)\) return true/)
  assert.match(fn, /return !origin/)
  assert.doesNotMatch(fn, /isTrustedExtensionOrigin|TRUSTED_EXTENSION_IDS/)
  // Host 仍必须是回环地址（防 DNS rebinding）
  assert.match(fn, /localhost/)
  assert.match(fn, /127/)
})

test('originAllowed：扩展来源只认 chrome-extension:// 前缀，不做 ID 精确匹配', () => {
  const fn = functionSource(receiver, 'originAllowed')
  assert.match(fn, /startsWith\('chrome-extension:\/\/'\)\) return true/)
  assert.doesNotMatch(fn, /isTrustedExtensionOrigin|TRUSTED_EXTENSION_IDS/)
})

test('GET /api-config 返回脱敏视图；保存路由走“留空不改”的更新函数', () => {
  const start = receiver.indexOf("=== '/api-config') {")
  const end = receiver.indexOf("=== '/agreement')", start)
  const getRoute = receiver.slice(start, end > start ? end : start + 2000)
  assert.match(getRoute, /apiConfigForClient\(\)/)
  assert.doesNotMatch(getRoute, /apiKey\s*:/, 'GET 路由里不能有任何 apiKey 字段')
  assert.doesNotMatch(getRoute, /vision\.effective/)
  // 旧写法：直接把保存请求里的 Key 回传给扩展
  assert.doesNotMatch(receiver, /validateApiConfigInput\(data\)/)
  assert.doesNotMatch(receiver, /writeApiConfig\(/)
  assert.doesNotMatch(receiver, /writeVisionConfig\(/)
  assert.doesNotMatch(receiver, /writeTtsConfig\(/)
  assert.match(receiver, /updateApiConfigFromForm\(data\)/)
  assert.match(receiver, /updateVisionConfigFromForm\(data\)/)
  assert.match(receiver, /updateTtsConfigFromForm\(data\)/)
  assert.doesNotMatch(receiver, /apiKey: v\.value/)
})

test('receiver 导入的新函数确实来自 api-config 导出', () => {
  const apiConfig = read('agent/lib/api-config.js')
  for (const name of ['apiConfigForClient', 'updateApiConfigFromForm', 'updateVisionConfigFromForm', 'updateTtsConfigFromForm']) {
    assert.match(apiConfig, new RegExp('export function ' + name + '\\('))
  }
})

test('侧栏不再把 Key 填进输入框；已有 Key 只给掩码占位并显示显式清除', () => {
  assert.doesNotMatch(sidebar, /key\.value = cfg\.apiKey/)
  assert.doesNotMatch(sidebar, /set\('vision-key', custom\.apiKey\)/)
  assert.doesNotMatch(sidebar, /set\('tts-key', custom\.apiKey\)/)
  const render = sidebar.slice(sidebar.indexOf('function renderKeyField('), sidebar.indexOf('function fillApiForm('))
  assert.match(render, /input\.value = ''/)
  assert.match(render, /已保存 ' \+ \(masked \|\| '••••'\) \+ '；留空不修改'/)
  assert.doesNotMatch(render, /apiKey\b(?!Masked)/)
  assert.match(sidebar, /clearApiKey = true/)
  assert.match(sidebar, /clearVisionKey = true/)
  assert.match(sidebar, /clearTtsKey = true/)
  assert.match(sidebar, /custom\.hasApiKey/)
})

test('三个 Key 输入框各自有“清除”复选框，且默认隐藏', () => {
  for (const id of ['api-key', 'vision-key', 'tts-key']) {
    assert.match(html, new RegExp('id="' + id + '-clear-wrap" hidden'))
    assert.match(html, new RegExp('type="checkbox" id="' + id + '-clear"'))
  }
  assert.match(html, /\.api-key-clear\[hidden\] \{ display: none; \}/)
})
