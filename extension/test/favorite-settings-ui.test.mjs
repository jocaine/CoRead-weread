import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const js = fs.readFileSync(new URL('../favorite-settings.js', import.meta.url), 'utf8')

test('自动检查：默认/推荐 30 分钟、可设 15–1440，行与设置默认折叠', () => {
  assert.ok((html.match(/<details class="nb-disclosure"/g) || []).length >= 2, '检查间隔和定时任务各占一条可折叠行')
  assert.doesNotMatch(html, /<details class="nb-disclosure"[^>]*\bopen\b/, '默认全部收起')
  assert.match(html, /id="nb-favorite-poll-minutes"[^>]*type="number"/)
  assert.match(html, /id="nb-favorite-poll-minutes"[^>]*min="15"[^>]*max="1440"/)
  assert.match(html, /id="nb-favorite-poll-minutes"[^>]*value="30"/)
  assert.match(html, /id="nb-favorite-poll-value">30 分钟</)
  assert.match(js, /AUTO\.MIN_POLL_MINUTES/)
  assert.match(js, /AUTO\.MAX_POLL_MINUTES/)
  assert.match(js, /推荐 30 分钟/)
  assert.doesNotMatch(js, /每两分钟检查一次/)
})

test('定时任务：时间完全由用户手填（不内置任何 API 的低峰时段），默认关闭', () => {
  assert.match(html, /id="nb-favorite-schedule-enabled"[^>]*class="nb-switch"[^>]*type="checkbox"/)
  assert.match(html, /id="nb-favorite-schedule-value">未开启</)
  assert.match(html, /id="nb-favorite-schedule-start"[^>]*type="time"/)
  assert.match(html, /id="nb-favorite-schedule-end"[^>]*type="time"/)
  assert.doesNotMatch(html, /id="nb-favorite-schedule-start"[^>]*value=/, '起止时间不给预设')
  assert.doesNotMatch(html, /id="nb-favorite-schedule-end"[^>]*value=/, '起止时间不给预设')
  assert.doesNotMatch(html, /跟随 DeepSeek|低峰时段|nb-favorite-schedule-mode|value="lowpeak"/, '不内置/不暗示任何厂商的低价时段')
  assert.doesNotMatch(js, /DeepSeek|低峰|lowpeak|自定义每天时段/, '设置交互里不内置任何厂商的低价时段')
  assert.match(html, /按你使用的 API 计费时段设置/)
  assert.match(html, /id="nb-favorite-schedule-fields"[^>]*hidden/)
  assert.match(js, /isWithinAutoReadWindow/)
  assert.match(js, /nextAllowedAt/)
  assert.match(js, /paintAutoSummary/)
  assert.match(js, /次日/)
  assert.match(js, /不受时段限制/)
  assert.match(js, /开始和结束不能相同/)
})

test('把风控问题写给用户：可见脚注 + 运行说明浮层；并提供默认收起的说明', () => {
  assert.match(html, /太频繁可能被平台限制；被限制时自动暂停/)
  assert.match(js, /安全限制 300013/)
  assert.match(js, /2 分钟一次/)
  assert.match(js, /被限制会自动暂停/)
  assert.match(html, /popovertarget="nb-favorite-help-panel"/)
  assert.doesNotMatch(js, /连续约 21 小时/, '长篇实测说明留在运行说明里，不铺在设置页')
})

test('侧栏先加载共享设置模块，再加载设置交互脚本', () => {
  const autoAt = html.indexOf('<script src="auto-read-settings.js"></script>')
  const favAt = html.indexOf('<script src="favorite-settings.js"></script>')
  assert.ok(autoAt > 0, '要加载 auto-read-settings.js')
  assert.ok(favAt > 0, '要加载 favorite-settings.js')
  assert.ok(autoAt < favAt, '共享模块必须先于设置脚本加载')
})
