// 图文代读的完整性保护（静态接线检查）：
// 2026-12-19 实报：16 张图的小红书笔记只识别了第一张的 254 字，代读把封面当成了全文。
// 这里锁住三件事：提交前重读笔记源、识别有失败就不提交、收藏两条链路同样不吞掉失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')

test('侧栏：开始代读前先从当前页面重读小红书笔记，且发生在图片识别之前', () => {
  const source = read('sidebar.js')
  const start = source.indexOf('async function startVideoReading()')
  const end = source.indexOf("getElementById('nb-video-act')", start)
  assert.ok(start > 0 && end > start, '找不到 startVideoReading 函数体')
  const body = source.slice(start, end)
  const refresh = body.indexOf('coreadXhsNoteV2')
  const ocr = body.indexOf("action: 'noteOcr'")
  assert.ok(refresh > 0, '侧栏应在提交前向内容脚本重读笔记')
  assert.ok(ocr > refresh, '重读笔记要发生在图片识别之前')
})

test('侧栏：有图识别失败时，在写回 src.text 之前中止，不把半篇内容提交代读', () => {
  const source = read('sidebar.js')
  const start = source.indexOf('async function startVideoReading()')
  const end = source.indexOf("getElementById('nb-video-act')", start)
  const body = source.slice(start, end)
  const guard = body.indexOf('if (failed.length)')
  const assign = body.indexOf('src.text = merged')
  assert.ok(guard > 0, '缺少 failed.length 守卫')
  assert.ok(assign > guard, '守卫必须发生在 src.text = merged 之前')
  assert.match(body.slice(guard, assign), /没有提交代读/)
})

test('收藏链路：小红书与抖音图文有失败就不提交，等下次重试', () => {
  for (const file of ['favorite-xhs.js', 'favorite-douyin.js']) {
    const source = read(file)
    const guard = source.indexOf('if (failed.length)')
    assert.ok(guard > 0, file + ' 缺少 failed.length 守卫')
    assert.match(source.slice(guard, guard + 500), /已停止本次代读/)
  }
})
test('侧栏：点了代读后切走标签页，不因 _videoSource 被清空/替换而中止', () => {
  const source = read('sidebar.js')
  const start = source.indexOf('async function startVideoReading()')
  const end = source.indexOf("getElementById('nb-video-act')", start)
  assert.ok(start > 0 && end > start, '找不到 startVideoReading 函数体')
  const body = source.slice(start, end)
  assert.doesNotMatch(body, /_videoSource !== src/, '识别/转写完成后不能再用 _videoSource 身份做中止条件')
  assert.match(body, /const sourceTabId = src\?\.tabId \|\| _videoTabId/)
  const refresh = body.indexOf('coreadXhsNoteV2')
  assert.ok(refresh > 0)
  const block = body.slice(Math.max(0, refresh - 700), refresh + 100)
  assert.doesNotMatch(block, /active: true/, '补读页面数据不能依赖当前活动标签页')
  assert.match(block, /chrome\.tabs\.get\(sourceTabId\)/)
})
