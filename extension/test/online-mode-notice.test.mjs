// 在线模式提醒：页面内不堆常驻说明；QQ 页有状态灯，每次登录且未开在线模式时弹精简引导弹窗。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const js = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
const guidePng = new URL('../online-mode-tray-guide.png', import.meta.url)

test('自动代读与 QQ 页面不放常驻在线模式说明，避免堆字', () => {
  assert.ok(!html.includes('id="nb-favorite-online-note"'))
  assert.ok(!html.includes('id="qq-online-note"'))
  assert.ok(!html.includes('自动检查和定时代读需要电脑醒着、Chrome 开着'))
  assert.ok(html.includes('需要电脑在时段内开着。'), '定时任务原有简短说明保留')
})

test('QQ 页外显示当前在线模式状态灯：已开启绿点、未开启红点，可点开说明', () => {
  assert.ok(html.includes('id="qq-online-status"'))
  assert.ok(html.includes('id="qq-online-status-text">在线模式检测中<'))
  assert.ok(html.includes('.qq-online-chip[data-state="on"] .qq-online-dot'))
  assert.ok(html.includes('.qq-online-chip[data-state="off"] .qq-online-dot'))
  assert.ok(html.includes('@media (pointer: coarse) { .qq-online-chip { min-height: 44px; } }'))
  assert.ok(js.includes('function renderQqOnlineModeStatus()'))
  assert.ok(js.includes("chip.dataset.state = qqOnlineModeEnabled ? 'on' : 'off'"))
  assert.ok(js.includes("if (text) text.textContent = qqOnlineModeEnabled ? '在线模式已开启' : '在线模式未开启'"))
  assert.ok(html.includes('.qq-online-chip[data-state="on"] .qq-online-dot { background: var(--co-accent); }'))
  assert.ok(html.includes('.qq-online-chip[data-state="off"] .qq-online-dot { background: var(--co-danger); }'))
  assert.ok(!html.includes('.qq-online-chip[data-state="off"] { border-color'), '未开启只用小圆点提示，不再套一整块红色胶囊')
  assert.ok(js.includes('applyQqOnlineModeStatus(d.onlineMode)'))
  assert.ok(js.includes("document.getElementById('qq-online-status')?.addEventListener('click', function () { openQqOnlineModeNotice() })"))
})

test('QQ 每次登录成功且在线模式没打开时弹出精简提示，内含托盘菜单引导图', () => {
  assert.match(html, /id="qq-online-dialog"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="qq-online-title"[^>]*hidden/)
  assert.ok(html.includes('id="qq-online-title">在线模式未开启<'))
  assert.ok(html.includes('id="qq-online-desc">电脑睡眠或合盖后，QQ 和自动代读都会暂停。'))
  assert.ok(html.includes('class="qq-online-guide" id="qq-online-guide" src="online-mode-tray-guide.png"'))
  assert.ok(html.includes('class="qq-online-hint">右键托盘 CoRead 图标，打开「在线模式」</p>'))
  assert.ok(html.includes('id="qq-online-dismiss"'))
  assert.ok(fs.existsSync(guidePng))
  assert.ok(fs.statSync(guidePng).size > 10000, '引导图必须随扩展文件可加载')
  assert.ok(js.includes('if (loggedInNow && !qqLoginWasActive && !qqSwitching) {'))
  assert.ok(js.includes('const onlineOn = !!(d.onlineMode && d.onlineMode.enabled === true)'))
  assert.ok(js.includes('if (!onlineOn && Date.now() - qqOnlineNoticeAt > 60000) {'))
  assert.ok(js.includes('openQqOnlineModeNotice()'))
  assert.ok(js.includes("if (guideEl) guideEl.hidden = onlineOn"))
  assert.ok(js.includes("document.getElementById('qq-online-dismiss')?.addEventListener('click', function () { closeQqOnlineModeNotice() })"))
  assert.ok(js.includes("if (e.key === 'Escape') { e.preventDefault(); closeQqOnlineModeNotice(); return }"))
})

test('QQ 登录状态接口把在线模式偏好带给扩展，旧页面忽略新字段', () => {
  assert.ok(receiver.includes('onlineMode: readOnlineModeStatus(ONLINE_MODE_PREF_FILE, ONLINE_MODE_LID_FILE)'))
  assert.ok(receiver.includes('ok: true, available: true, otherQqOpen: conflict.otherOpen, onlineMode:'))
})
