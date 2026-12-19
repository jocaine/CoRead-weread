/**
 * 架构守卫（2026-12）：翻译/识图的模型调用走本机服务，扩展不直连模型、不拿 Key、不申请模型域名权限。
 * 这里只读源码做静态断言，不需要启动 Chrome。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const extension = new URL('../../extension/', import.meta.url)
const background = readFileSync(new URL('translate-background.js', extension), 'utf8')
const sidebar = readFileSync(new URL('sidebar.js', extension), 'utf8')
const html = readFileSync(new URL('sidebar.html', extension), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('manifest.json', extension), 'utf8'))

test('翻译后台不再直连模型：没有 Bearer、没有读明文配置的 /api-config 请求', () => {
  assert.doesNotMatch(background, /Bearer/)
  assert.doesNotMatch(background, /Authorization/)
  assert.doesNotMatch(background, /RECEIVER_URL \+ ['"]?\/api-config/)
  assert.doesNotMatch(background, /API_CONFIG_PATH/)
  assert.match(background, /TRANSLATE_CHAT_PATH/)
  assert.match(background, /RECEIVER_URL \+ TRANSLATE_CHAT_PATH/)
})

test('扩展不再申请或检查模型域名的可选权限', () => {
  assert.equal(manifest.optional_host_permissions, undefined)
  assert.doesNotMatch(background, /chrome\.permissions/)
  assert.doesNotMatch(sidebar, /chrome\.permissions\.request/)
})

test('工具箱不再出现“授权访问模型域名”的警告与按钮', () => {
  for (const src of [sidebar, html]) {
    assert.doesNotMatch(src, /tr-grant/)
    assert.doesNotMatch(src, /tr-origin/)
    assert.doesNotMatch(src, /授权访问模型域名/)
  }
})

test('旧版扩展本地保存的明文配置缓存会被清掉，不再有写入', () => {
  assert.match(background, /LEGACY_CONFIG_KEY = 'stConfig'/)
  assert.match(background, /chrome\.storage\.local\.remove\(LEGACY_CONFIG_KEY\)/)
  assert.doesNotMatch(background, /STORE_KEYS\.config/)
})
