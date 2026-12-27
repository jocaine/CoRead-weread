import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')
const js = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const receiver = fs.readFileSync(new URL('../../receiver/index.js', import.meta.url), 'utf8')
const receiverHostState = fs.readFileSync(new URL('../../receiver/qq-host-state.js', import.meta.url), 'utf8')

test('随身共读关闭时只保留总开关，账号、接收设置和高级设置都在开关之后才展开', () => {
  const page = html.slice(html.indexOf('<div class="tb-page qq-page"'), html.indexOf('id="agreement-overlay"'))
  assert.ok(page.indexOf('id="qq-enable"') < page.indexOf('id="qq-enabled-content"'))
  assert.ok(page.indexOf('id="qq-enabled-content" hidden') < page.indexOf('id="qq-account-card"'))
  assert.match(page, /id="qq-enabled-content"[^>]* hidden/)
  assert.ok(page.indexOf('id="qq-account-card"') < page.indexOf('id="qq-share-card"'))
  assert.ok(js.includes("if (content) content.hidden = !enabled"))
  assert.ok(js.includes('const showShare = enabled && loggedIn'))
  assert.ok(js.includes('const shareReady = showShare && st.connected === true'))
  assert.ok(js.includes("if (shareCard) shareCard.hidden = !showShare"))
})

test('登录后才出现切换账号；确认后退出旧号、暂停自动发送、清掉自动登录并重启等新号扫码', () => {
  assert.ok(html.includes('id="qq-switch-account"') && html.includes('切换账号'))
  assert.ok(html.includes('id="qq-switch-dialog" role="dialog" aria-modal="true"'))
  assert.ok(html.includes('自动发送也会先暂停') && html.includes('已保存的接收人会保留'))
  assert.ok(js.includes('switchBtn.hidden = !(enabled && loggedIn)'))
  assert.ok(js.includes("fetch(RECEIVER + '/qq/account/switch'"))
  assert.ok(js.includes('原机器人已退出，请用另一个 QQ 扫码登录'))
  assert.ok(js.includes("document.getElementById('qq-switch-cancel')?.addEventListener"))
  assert.ok(js.includes("document.getElementById('qq-switch-scrim')?.addEventListener"))
  assert.ok(js.includes("if (e.key === 'Escape' && !qqBusy)") && js.includes("if (e.key !== 'Tab') return"))
})

test('切换账号在线路层先暂停自动发送，清掉旧号自动登录，退出自有代管再重新启动；失败时恢复原设置', () => {
  const route = receiver.slice(receiver.indexOf("url === '/qq/account/switch'"), receiver.indexOf("url === '/qq/refresh-qr'"))
  assert.ok(route.includes('qqRuntime.updateSettings({ autoShareEnabled: false })'))
  assert.ok(route.includes('await qqNapcat.forgetAutoLoginAccount()'))
  assert.ok(route.includes('stopQqHost()'))
  assert.ok(route.includes('ensureQqHost()'))
  assert.ok(route.includes('rememberLoginAccount(prevQq)'))
  assert.ok(route.includes('resumeAutoShare'))
  assert.ok(route.includes('isExtensionOnly(origin, req)'))
})

test('折叠摘要说清发给谁和格式，展开后才出现搜索、保存列表和格式控件', () => {
  assert.ok(html.includes('id="qq-share-toggle"') && html.includes('aria-controls="qq-share-panel"'))
  assert.ok(html.includes('id="qq-share-panel" hidden'))
  assert.ok(js.includes("more = boundName + ' · ' + fmt"))
  assert.ok(js.includes("toggleLabel.textContent = !shareReady ? '稍候' : (qqShareOpen ? '收起' : (boundQq ? '更改' : '设置'))"))
  assert.ok(js.includes('if (panel) panel.hidden = !(shareReady && qqShareOpen)'))
})

test('登录后立刻露出接收入口，聊天服务还在连接时显示“稍候”而不是整张卡消失；登录轮询会立刻催重连', () => {
  assert.ok(js.includes("if (shareCard) shareCard.hidden = !showShare"))
  assert.ok(js.includes("if (showShare && !shareReady) summary = '正在连接 QQ 聊天服务…'"))
  assert.ok(js.includes('toggle.disabled = !shareReady'))
  assert.ok(html.includes('.qq-share-toggle:disabled { cursor: default; }'))
  assert.ok(js.includes("机器人 QQ 已登录，正在连接聊天服务…"))
  assert.ok(receiver.includes('if (st.isLogin && qqRuntime && !qqRuntime.getStatus().connected)'))
  assert.ok(receiver.includes('qqRuntime.nudgeReconnect()'))
})

test('自动发送有看得见的开关：关闭只保留接收人，重新打开从下一份新结果开始，不再用“暂停/核对”代替操作', () => {
  assert.ok(html.includes('id="qq-autosend-toggle"') && html.includes('role="switch"') && html.includes('aria-label="自动发送视频代读结果"'))
  assert.ok(!html.includes('id="qq-share-unbind"'), '去掉旧的隐晦“停止自动发送”入口，避免和顶行开关重复')
  assert.ok(js.includes('async function setQqAutoShareEnabled(on)'))
  assert.ok(js.includes('postQqConfig({ autoShareEnabled: want })'))
  assert.ok(js.includes("'已开启自动发送，下一份新完成的视频代读会自动发出' : '已关闭自动发送，接收人仍保留'"))
  assert.ok(js.includes("'下一份新完成的视频代读会自动发送。' : '自动发送已关闭，接收人仍保留。'"))
  assert.ok(js.includes("tag: isBound ? (autoOn ? '正在自动发送' : '已选为接收人') : ''"))
  assert.ok(js.includes("document.getElementById('qq-autosend-toggle')?.addEventListener('click'"))
  assert.ok(!js.includes("已暂停 · 上次选择的是") && !js.includes("st.autoShareEnabled ? '更改' : '核对'"))
})

test('展开区不再用长段说明堆信息：搜索框兼作标签，提示按需出现，格式说明缩成一句话', () => {
  const panel = html.slice(html.indexOf('id="qq-share-panel"'), html.indexOf('id="qq-advanced"'))
  assert.ok(!panel.includes('id="qq-share-state"'), '展开区不再重复顶部状态段')
  assert.ok(!panel.includes('<div class="qq-row-title">接收人和发送格式</div>'), '不再重复与卡片标题同级的小标题')
  assert.ok(panel.includes('aria-label="查找机器人好友"') && panel.includes('placeholder="搜索 QQ 号、昵称或备注"'))
  assert.ok(panel.includes('id="qq-share-hint" role="status" hidden'), '正常状态不显示固定说明')
  assert.ok(panel.includes('class="qq-search-btn"') && html.includes('.qq-search-btn { appearance: none; flex-shrink: 0;'))
  assert.ok(html.includes('PDF 打开更快，网页版可看原文、换外观。'))
  assert.ok(js.includes("else if (qqSearchMessage) { hint = qqSearchMessage; tone = qqSearchTone }\n    shareHint.textContent = hint\n    shareHint.hidden = !hint"))
  assert.ok(js.includes("'网页版可看原文、换外观，离线也能用。'") && js.includes("'手机 QQ 里通常可以直接打开。'"))
})

test('接收账号把状态放到号码下方，姓名获得整行宽度；正文和辅助信息用项目字号刻度', () => {
  assert.ok(js.includes('tagWithMeta: true') && js.includes('if (statusTag && o.tagWithMeta) meta.append(statusTag)'))
  assert.ok(html.includes('.qq-person-name { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 15px;'))
  assert.ok(html.includes('.qq-person-meta { display: flex; align-items: center; gap: 6px;'))
  assert.ok(html.includes('.qq-person-tag { flex-shrink: 0; padding: 2px 6px; border-radius: 4px; background: var(--co-accent-soft); color: var(--co-accent-text); font-size: 11px;'))
  assert.ok(html.includes('.qq-person { display: flex; align-items: center; gap: 10px; min-height: 56px; padding: 10px 0;'))
})

test('两个 QQ 抢登录时：明确说清电脑上的 QQ 即使登录别的账号也会冲突，退出后自动恢复', () => {
  assert.ok(receiver.includes('function otherQqRunning(') && receiver.includes('function reconcileQqConflict('))
  assert.ok(receiver.includes('buildOtherQqCheckScript(qqHostPaths().napcatDir, bootPid)'), 'receiver 走统一的普通 QQ 判定脚本')
  assert.ok(receiverHostState.includes("CommandLine -notmatch '--type='") && receiverHostState.includes('$boots -notcontains [int]$_.ParentProcessId'), '判定脚本排除自有 NapCat 引导器拉起的 QQ')
  assert.ok(!receiverHostState.includes('ParentProcessId -ne $boot'), '不再只排除状态文件里的单个 bootPid')
  assert.ok(receiver.includes('otherQqOpen: conflict.otherOpen'))
  assert.ok(receiver.includes("code: 'OTHER_QQ_OPEN'"))
  assert.ok(receiver.includes('if (qqBlockedByOtherQq) { reconcileQqConflict(false); return }'))
  assert.ok(js.includes("title = '先退出电脑上的 QQ'"))
  assert.ok(js.includes("descEl.textContent = '电脑上的 QQ 和随身共读共用本机登录入口，即使登录的是其他账号，也会冲突。'"))
  assert.ok(html.includes('id="qq-account-rule"') && js.includes("rule = '退出电脑 QQ 后会自动继续，手机 QQ 不受影响。'"))
  assert.ok(js.includes("rule = '电脑上的 QQ 要先退出，登录其他账号也会冲突。'"))
  assert.ok(!js.includes("title = '另一个 QQ 挡住了登录'") && !js.includes('另一个 QQ 挡住了登录，退出它即可继续。'))
  assert.ok(html.includes('.qq-account-rule { margin: 0; padding: 0 16px 14px; font-size: 12px;'))
  assert.ok(js.includes("refreshBtn.textContent = s.otherQqOpen ? '重新检查' : '刷新二维码'"))
  assert.ok(js.includes("d.code === 'OTHER_QQ_OPEN'") && js.includes('手机 QQ 不用退。'))
  assert.ok(js.includes('&& !d.otherQqOpen && !d.qrcode'), '冲突时不自动空刷二维码')
})
