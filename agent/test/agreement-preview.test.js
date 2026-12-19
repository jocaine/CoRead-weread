#!/usr/bin/env node
/**
 * 相处规则 · 效果预览与退出提醒（2026-12）
 * 2026-12-18 交互重做后锁住：
 *   ① 规则段只有一份渲染（真实对话与预览共用 agreementSystemTail）；
 *   ② 一张自适应面板：窄侧栏铺满（规则可滚、预览常驻下方），宽窗口左右分栏；
 *   ③ 打开先读后台保存的「当前规则」上次结果：命中就直接显示、不重跑；没命中才自动生成一次；
 *      之后新增/编辑/删除只要规则真的变了就自动重答；成功结果按规则指纹保存；
 *   ④ 预览请求竞态保护，旧结果不覆盖新回答；失败才出现「重试」；
 *   ⑤ 退出提醒只在本次真的改过规则时出现一次，文案短、可继续修改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { agreementSystemTail, agreementFingerprint, AGREEMENT_PREVIEW_QUESTION, renderRules } from '../lib/agreement.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const html = fs.readFileSync(path.join(ROOT, 'extension', 'sidebar.html'), 'utf8')
const sidebar = fs.readFileSync(path.join(ROOT, 'extension', 'sidebar.js'), 'utf8')
const receiver = fs.readFileSync(path.join(ROOT, 'receiver', 'index.js'), 'utf8')
const agentSrc = fs.readFileSync(path.join(ROOT, 'agent', 'index.js'), 'utf8')

test('agreementSystemTail：编号清单拼在系统提示词末尾；空清单不加空段', () => {
  const tail = agreementSystemTail(renderRules(['别老用比喻', '我说错时直接说']))
  assert.equal(tail, '\n\n【相处规则】（用户对你（AI）的长期要求，回答按它来）\n1. 别老用比喻\n2. 我说错时直接说')
  assert.equal(agreementSystemTail(''), '')
  assert.equal(agreementSystemTail(renderRules([])), '')
})

test('agreementSystemTail：旧版散文格式按原文透传（与老行为一致，不偷偷丢内容）', () => {
  const raw = '旧版的一段关于说话方式的要求。\n\n还有第二段。'
  const tail = agreementSystemTail(raw)
  assert.ok(tail.includes(raw), '没有条目时旧散文原文要完整保留')
})

test('agreementFingerprint：只看模型实际看到的规则段——规则变了指纹就变，格式/空行不变则相同', () => {
  const a = renderRules(['别老用比喻'])
  assert.equal(agreementFingerprint(a), agreementFingerprint('# 相处规则\n\n1. 别老用比喻\n'), '只是标题/空行变化、模型看到的规则段一样 → 指纹一样')
  assert.notEqual(agreementFingerprint(a), agreementFingerprint(renderRules(['别老用比喻', '回答短一点'])), '规则内容变了 → 指纹必须变')
  assert.notEqual(agreementFingerprint(renderRules(['别老用比喻'])), agreementFingerprint(renderRules(['少用比喻'])), '措辞变了 → 指纹必须变')
  assert.equal(agreementFingerprint(''), agreementFingerprint(renderRules([])), '没有规则时指纹就是空规则段的指纹')
})

test('预览走正式对话同一条 say()：同一份 AGENT.md + currentSystem，不再由 receiver 另拼提示词', () => {
  assert.match(agentSrc, /const rules = readIfExists\(path\.join\(AGENT_DIR, 'AGENT\.md'\)\)/, '正式系统提示词读 AGENT.md')
  assert.match(agentSrc, /const BASE_SYSTEM = buildSystemInstruction\(\)/, '正式系统提示词 = AGENT.md 底线')
  assert.match(agentSrc, /return BASE_SYSTEM \+ agreementSystemTail\(readIfExists\(AGREEMENT_FILE\)\)/, 'agent 的 currentSystem 用共享渲染')
  assert.match(agentSrc, /const reply = await say\(question, \{ preview: true, bookKey: '_agreement_preview', storeText: question, maxTokens: 8192 \}\)/, 'agent 用正式 say() 回答固定提问（含 AGENT.md、persona、本轮消息锚点、提纲/查证/汇总流水线）')
  assert.match(agentSrc, /const isPreview = options\.preview === true/, 'say() 有明确的预览隔离分支')
  assert.ok(!receiver.includes('buildAgreementPreviewSystem') && !receiver.includes('AGREEMENT_PREVIEW_SYSTEM_PREFIX'), 'receiver 不再自己拼一份 AGENT.md / 规则提示词')
  assert.ok(AGREEMENT_PREVIEW_QUESTION.length > 8, '固定提问非空')
})

test('预览隔离：一次性空历史、不写聊天库/journal/流式/L3 记录/图事件，不污染真实对话', () => {
  assert.match(agentSrc, /const hist = isPreview \? \[\] : \(options\.guidedReading \? \[\] : histFor\(key\)\)/, '预览用一次性空历史，不读也不写任何对话的 histories')
  assert.match(agentSrc, /if \(isPreview\) return\s+\/\/ 预览不写 live \/ 图命中 \/ 材料条目等任何副作用/, '预览不写讨论栈/图命中')
  assert.match(agentSrc, /const recordOn = !isPreview && \(debugOn \|\| path === 'tasks'\)/, '预览不写 L3 记录')
  assert.match(agentSrc, /if \(!isPreview && key !== '_meta' && started\) appendChatOutputStreamEnd/, '预览不写流式通道')
  assert.match(agentSrc, /if \(key !== '_meta' && !isPreview\) \{\r?\n\s+\/\/ 2026-10-18/, '预览不写最终 assistant 消息到聊天库')
  assert.match(agentSrc, /if \(!isPreview && key !== '_meta' && !isFreeKey\(key\) && !options\.guidedReading\) journalAppend\(\{ kind: 'msg', bookKey: key, role: 'user'/, '预览不写 journal（用户侧）')
  assert.match(agentSrc, /if \(!isPreview && key !== '_meta' && !isFreeKey\(key\) && !options\.guidedReading\) journalAppend\(\{ kind: 'msg', bookKey: key, role: 'assistant'/, '预览不写 journal（回答侧）')
  assert.match(agentSrc, /if \(fatal && !options\.guidedReading && !isPreview\) options\.fatalError = e/, '预览失败不暂停正式对话队列')
})

test('预览接力：receiver 把固定提问交给 agent；agent 主循环扫描并用正式流程试答后原子回传', () => {
  const i = receiver.indexOf("url === '/agreement/preview'")
  assert.ok(i > -1, '接收端要有 POST /agreement/preview')
  const block = receiver.slice(i, i + 3200)
  assert.match(block, /isExtensionOnly\(origin, req\)/, '只给扩展页')
  assert.match(block, /requestAgentAgreementPreview\(AGREEMENT_PREVIEW_QUESTION\)/, '把固定提问交给 agent 正式流程')
  assert.match(block, /if \(!out \|\| out\.ok === false\) throw new Error/, 'agent 失败时转成可读错误')
  assert.match(block, /url === '\/agreement\/organize'/, '分支在 organize 之前收口')
  assert.doesNotMatch(block, /completionOnce|chatStore\(\)\.insert|appendChatOutput|appendFileSync/, 'receiver 不再自己直接调模型，也不写聊天库/文件')
  assert.match(receiver, /fs\.renameSync\(tmpReq, reqFile\)/, '请求先写临时文件再改名，agent 不会读到半截 JSON')
  assert.match(agentSrc, /scanAgreementPreviewQueue\(\)\r?\n\s+if \(!running\.size\) embeddingTraining\.notifyIdle\(\)/, 'agent 主循环每轮扫描预览请求')
  assert.match(agentSrc, /fs\.renameSync\(tmpFile, resFile\)/, '结果先写临时文件再改名，receiver 不会读到半截 JSON')
  assert.match(agentSrc, /if \(!n\.endsWith\('\.req\.json'\)\)/, '启动只清旧结果，不丢待处理请求')
})

test('macOS 式主内容 + 可折叠披露区：默认收起预览、规则一改自动展开；不再硬塞左右两栏', () => {
  assert.ok(html.includes('id="ag-preview"'), '有预览区')
  assert.ok(html.includes('id="ag-preview-question"'), '显示固定提问')
  assert.ok(html.includes('id="ag-preview-reply"'), '显示 AI 回答')
  assert.ok(html.includes('id="ag-preview-state"'), '有试答状态')
  assert.ok(html.includes('id="ag-preview-toggle"'), '披露区标题行是展开/收起按钮')
  assert.ok(html.includes('aria-controls="ag-preview-panel"') && html.includes('id="ag-preview-panel" hidden'), '内容默认 hidden，初次打开只有一行标题与状态')
  assert.ok(html.includes('aria-expanded="false"'), '默认无障碍状态为收起')
  assert.ok(html.includes('class="ag-pv-chevron"'), '有会随展开旋转的折叠箭头')
  assert.ok(html.includes('未试答'), '从没试过时收起行显示「未试答」而不是假加载')
  assert.ok(html.includes('每次都问同一句'), '说明每次都问同一句')
  assert.ok(html.includes('不会写进任何对话'), '说明只用于预览、不写进任何对话')
  assert.ok(html.includes(AGREEMENT_PREVIEW_QUESTION), '页面上显示的就是后端那句固定提问')
  assert.ok(sidebar.includes(AGREEMENT_PREVIEW_QUESTION), '前端有同一句兜底：预览失败时问题气泡也显示真正要问的话')
  assert.match(html, /\.ag-sheet \{[\s\S]*?width: 100%;[\s\S]*?height: 100%;/, '窄侧栏铺满整块侧栏')
  assert.match(html, /\.ag-sheet \{[\s\S]*?background: var\(--co-shell\);/, '面板底色用壳层暖灰，让白色内容卡成为一组')
  assert.match(html, /@media \(min-width: 760px\) \{\s*\.ag-sheet \{ width: min\(880px/, '宽窗口居中成一张面板')
  assert.match(html, /\.ag-content \{ flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 0 16px 12px; overflow: hidden; \}/, '主内容是一列：规则卡在上、披露区在下')
  assert.ok(!/\.ag-content \{[^}]*display: grid/.test(html), '不再把规则与预览硬塞成左右两栏')
  assert.match(html, /\.ag-rules \{ flex: 1 1 auto; min-height: 0; overflow-y: auto; background: var\(--co-canvas\); border-radius: 12px; padding: 12px 16px; box-shadow: 0 1px 4px rgba\(0, 0, 0, 0\.06\); \}/, '规则卡占满可用高度、条目多了在卡内滚；所有规则装在同一张白卡里')
  assert.match(html, /\.ag-preview \{ flex: none; display: flex; flex-direction: column; overflow: hidden; background: var\(--co-canvas\); border-radius: 12px; box-shadow: 0 1px 4px rgba\(0, 0, 0, 0\.06\); \}/, '预览初始只是一张收起的一行卡片')
  assert.match(html, /\.ag-preview\.is-open \{ flex: 0 0 auto; max-height: calc\(100% - 72px\); \}/, '展开时不参与收缩、按内容长高：优先把回答显示完，规则卡让出高度自己滚')
  assert.match(html, /\.ag-pv-toggle \{[^}]*width: 100%;[^}]*display: flex; align-items: center; justify-content: space-between;/, '整行标题都可以点，展开/收起命中区大')
  assert.match(html, /\.ag-pv-toggle:hover \{ background: var\(--co-surface-2\); \}[\s\S]{0,180}\.ag-pv-toggle:active \{ background: var\(--co-surface\); \}[\s\S]{0,180}\.ag-pv-toggle:focus-visible \{ outline: 2px solid var\(--co-focus\); outline-offset: -2px; \}/, '披露按钮有 hover / active / focus-visible 三态')
  assert.match(html, /\.ag-preview\.is-open \.ag-pv-chevron \{ transform: rotate\(180deg\); \}/, '展开时箭头旋转，像 macOS 披露三角')
  assert.match(html, /\.ag-pv-body \{[^}]*animation: ag-disclosure-in 180ms ease-out; \}/, '展开有轻微的 180ms 出现动效')
  assert.match(html, /\.ag-pv-body\[hidden\] \{ display: none; \}/, '收起用 hidden 真正隐藏对话，不占布局')
  assert.match(html, /@keyframes ag-disclosure-in/, '有披露区展开动画')
  assert.match(html, /\.ag-pv-q \{[^}]*background: var\(--co-accent-soft\); color: var\(--co-accent-text\)/, '提问气泡用达标的柔和绿色')
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{\s*\.ag-sheet, \.ag-remind, \.ag-pv-body \{ animation: none; \}/, '减少动效偏好覆盖新动效')
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,260}\.ag-pv-chevron[\s\S]{0,260}transition: none; \}/, '减少动效时箭头/按钮过渡也关掉')
  assert.match(html, /@media \(pointer: coarse\) \{\s*\.ag-done, \.ag-remind-back, \.ag-remind-ok, \.ag-pv-toggle \{ min-height: 44px; \}/, '触屏命中区不小于 44px')
})

test('打开时预览默认收起：有上次结果只写状态不重跑；上次未完成才自动展开继续；从没试过不主动调模型', () => {
  const open = sidebar.indexOf('function openAgreementPanel()')
  const openBody = sidebar.slice(open, open + 900)
  assert.match(openBody, /void loadAgreementPreviewOnOpen\(\)/, '打开面板走「读预览状态」入口')
  assert.doesNotMatch(openBody, /^\s{2}requestAgreementPreview\(\)/m, '打开面板不再无条件重新试答')
  const loader = sidebar.indexOf('async function loadAgreementPreviewOnOpen()')
  assert.ok(loader > -1, '有读取预览状态的函数')
  const loadBody = sidebar.slice(loader, loader + 2200)
  assert.match(loadBody, /agreementPreviewReady = false\s+agSetPreviewExpanded\(false\)/, '打开时先收起预览披露区')
  assert.match(loadBody, /fetch\(`\$\{RECEIVER\}\/agreement\/preview-cache`, \{ cache: 'no-store' \}\)/, '先向后台读当前规则的预览状态')
  assert.match(loadBody, /if \(data && data\.ok && String\(data\.reply \|\| ''\)\.trim\(\)\) \{[\s\S]{0,420}setAgreementPreviewState\('上次结果', 'ok'\)[\s\S]{0,120}return/, '有上次结果只写「上次结果」到收起行并返回，不展开也不调模型')
  assert.match(loadBody, /if \(\(data && data\.pending\) \|\| legacyBackend\) requestAgreementPreview\(\)/, '只有上次改完未完成（pending）或旧后台兼容时才在打开时自动弹出继续生成')
  const hitBranch = loadBody.slice(loadBody.indexOf('if (data && data.ok')).split('// 上次改完没等到结果')[0]
  assert.ok(hitBranch.includes("'上次结果'") && !hitBranch.includes('requestAgreementPreview'), '有成功结果的分支绝不触发试答')
  assert.match(sidebar, /setAgreementPreviewState\('未试答', ''\)/, '从没试过时是安静的「未试答」状态')
})

test('展开/收起：点标题行切换；初次展开若无有效结果才试答；规则改动自动展开', () => {
  assert.match(sidebar, /function agSetPreviewExpanded\(expanded\) \{[\s\S]{0,520}classList\.toggle\('is-open', agreementPreviewExpanded\)[\s\S]{0,200}setAttribute\('aria-expanded', agreementPreviewExpanded \? 'true' : 'false'\)[\s\S]{0,160}body\.hidden = !agreementPreviewExpanded/, '展开状态同步到 class、aria-expanded 与 hidden')
  assert.match(sidebar, /getElementById\('ag-preview-toggle'\)\?\.addEventListener\('click', \(\) => \{[\s\S]{0,420}if \(agreementPreviewExpanded\) \{ agSetPreviewExpanded\(false\); return \}[\s\S]{0,340}if \(!agreementPreviewReady && !agreementPreviewActive && !agreementPreviewPending\) requestAgreementPreview\(\)/, '点开时：已展开就收起；展开时若还没有效结果且没在跑，才现场试答一次')
  assert.match(sidebar, /function requestAgreementPreview\(\) \{[\s\S]{0,180}agSetPreviewExpanded\(true\)/, '规则一改调 requestAgreementPreview 会自动把预览弹出来')
  assert.match(sidebar, /function requestAgreementPreview\(\) \{[\s\S]{0,240}agreementPreviewReady = false/, '新一轮试答开始就把旧结果标成无效')
  assert.match(sidebar, /agreementPreviewReady = true\s+setAgreementPreviewReply\(String\(data\.reply \|\| ''\), ''\)\s+setAgreementPreviewState\('已更新', 'ok'\)/, '正式流程答完才标记当前结果为有效')
})

test('预览状态持久化：按规则指纹+固定提问匹配；ready 直接复用；pending 在开跑时写入、成功转结果；同规则任务合并', () => {
  assert.match(receiver, /function agreementPreviewStateForCurrent\(\) \{[\s\S]{0,520}if \(!c \|\| c\.rulesHash !== rulesHash \|\| c\.question !== AGREEMENT_PREVIEW_QUESTION\) return null[\s\S]{0,260}if \(typeof c\.reply === 'string' && c\.reply\.trim\(\)\) return \{ status: 'ready'[\s\S]{0,140}if \(c\.pending === true\) return \{ status: 'pending', rulesHash \}/, '状态必须同时匹配当前规则指纹和固定提问；ready 优先，其次 pending')
  assert.match(receiver, /if \(state && state\.status === 'ready'\) \{[\s\S]{0,200}out = \{ ok: true, cached: true, reply: state\.reply, rulesHash: state\.rulesHash \}/, '当前规则已有结果时 POST 也直接复用，不重复调模型')
  assert.match(receiver, /function writeAgreementPreviewPending\(rulesHash\) \{[\s\S]{0,260}reply: '', pending: true, ts: Date\.now\(\)/, '开跑先写 pending 标记：上次没等到结果就退出，下次打开知道要自动继续')
  assert.match(receiver, /function writeAgreementPreviewCache\(rulesHash, reply\) \{[\s\S]{0,300}reply: text, pending: false, ts: Date\.now\(\)/, '成功写 ready 结果并清掉 pending')
  assert.match(receiver, /writeAgreementPreviewPending\(rulesHash\)[\s\S]{0,340}requestAgentAgreementPreview\(AGREEMENT_PREVIEW_QUESTION\)[\s\S]{0,220}if \(r && r\.ok && r\.reply\) writeAgreementPreviewCache\(String\(r\.rulesHash \|\| rulesHash\), r\.reply\)/, '先 pending 再跑正式试答；只有成功才按 agent 实际使用的规则指纹转成已保存结果（退出后结果回来也照样保存）')
  assert.match(receiver, /let job = agreementPreviewJobs\.get\(rulesHash\)/, '同一份规则的请求共享同一个任务')
  assert.match(receiver, /const agreementPreviewJobs = new Map\(\)/, '在途任务按规则指纹合并，关闭后马上重开不会重复跑正式流程')
  assert.match(receiver, /url\.split\('\?'\)\[0\] === '\/agreement\/preview-cache'[\s\S]{0,520}isExtensionOnly\(origin, req\)/, '缓存读取只给扩展页')
  assert.match(receiver, /if \(st && st\.status === 'pending'\) res\.end\(JSON\.stringify\(\{ ok: false, cached: false, pending: true, question: AGREEMENT_PREVIEW_QUESTION, rulesHash: st\.rulesHash \}\)\)/, 'GET 把 pending 状态告诉前端（只对当前规则）')
  assert.match(receiver, /writeFileAtomic\(AGREEMENT_PREVIEW_CACHE_FILE, JSON\.stringify\(\{ version: 1, question: AGREEMENT_PREVIEW_QUESTION, \.\.\.obj \}\)\)/, '状态文件原子写入，带版本、固定提问')
  assert.match(agentSrc, /const rulesHash = agreementFingerprint\(rulesRaw\)/, 'agent 记下本次正式试答实际看到的规则指纹')
  assert.match(agentSrc, /else out = \{ id, ok: true, reply: String\(reply \|\| ''\), rulesHash, ms: Date\.now\(\) - t0 \}/, '结果把规则指纹回传给 receiver')
})

test('自动触发：修改规则仍然自动重答；新增/编辑/删除成功后各调用一次预览', () => {
  assert.match(sidebar, /fetch\(`\$\{RECEIVER\}\/agreement\/preview`/, '前端调用预览接口')
  const hits = sidebar.match(/if \(agRulesChanged\(before, data\.rules\)\) \{/g) || []
  assert.equal(hits.length, 3, '新增 / 编辑 / 删除三处都要在成功后自动重答')
  assert.match(sidebar, /function agRulesChanged\(before, after\)/, '清单没变就不必再花一次模型调用')
  assert.match(sidebar, /agreementDirty = true/, '规则真的改了才记为「本次改过」')
  assert.match(sidebar, /function agAutoGrow\(\)/, '底部输入框随内容长高')
})

test('预览请求有竞态保护：旧结果不覆盖新规则的回答，关闭后不显示', () => {
  assert.match(sidebar, /if \(token !== agreementPreviewToken\) continue/, '在途的旧结果回来对不上代次就丢弃并补跑最新一次')
  assert.match(sidebar, /agreementPreviewToken\+\+[\s\S]{0,80}agreementPreviewPending = false/, '关闭面板作废在途预览')
  assert.match(sidebar, /while \(agreementPreviewPending && agreementOverlay\?\.classList\.contains\('on'\)\)/, '同一时刻只留一个请求，且关了就不再发')
  assert.match(sidebar, /if \(retry\) retry\.hidden = kind !== 'error'/, '只有失败时才出现「重试」')
  assert.match(sidebar, /getElementById\('ag-preview-retry'\)\?\.addEventListener\('click'/, '重试按钮会重新请求预览')
})

test('旧版接收端 404：直接告诉用户重启 CoRead，不让人对着「试答失败（404）」猜', () => {
  assert.match(sidebar, /if \(r\.status === 404 \|\| r\.status === 405\) \{[\s\S]{0,260}本机服务还是旧版本：请从托盘退出 CoRead，再双击 Start-CoRead\.vbs 重启后重试/, '404/405 给出可操作的下一步')
  assert.match(receiver, /question: AGREEMENT_PREVIEW_QUESTION/, '新版接收端出错时也带回固定提问')
})

test('退出提醒：只在本次真的改过规则时出现一次，文案短、可继续修改', () => {
  assert.ok(html.includes('id="ag-exit-remind"'), '有退出提醒')
  assert.ok(html.includes('建议一次改完'), '标题直接说结论')
  assert.ok(html.includes('每改一次都会重新试答'), '说明为什么建议一次改完')
  assert.ok(html.includes('长对话里旧语气还会影响 AI'), '点明长对话的场景')
  assert.ok(html.includes('建议开一个新对话'), '给出做法：开新对话')
  assert.ok(html.includes('id="ag-remind-back"') && html.includes('id="ag-remind-ok"'), '可返回继续改，也可确认关闭')
  assert.ok(html.includes('>继续修改<') && html.includes('>知道了，关闭<'), '按钮文案直白')
  assert.ok(!html.includes('缓存失效'), '提醒里不出现缓存等实现术语')
  assert.match(sidebar, /if \(!agreementDirty \|\| agreementReminded\) \{ hideAgreementPanel\(\); return \}/, '纯查看或已经提醒过 → 直接关闭，不反复拦人')
  assert.match(sidebar, /agreementReminded = true/, '同一次打开里只提醒一次')
  assert.match(sidebar, /function closeAgreementPanel\(\) \{[\s\S]{0,620}agreementOverlay\.classList\.add\('is-reminding'\)[\s\S]{0,120}remind\.hidden = false/, 'closeAgreementPanel 才展示提醒')
  assert.match(sidebar, /document\.getElementById\('ag-remind-back'\)\?\.addEventListener\('click', resumeAgreementPanel\)/)
  assert.match(sidebar, /document\.getElementById\('ag-remind-ok'\)\?\.addEventListener\('click', hideAgreementPanel\)/)
  assert.match(sidebar, /bindMaskClose\(agreementOverlay, closeAgreementPanel\)/, '点遮罩也走同一入口')
  const esc = sidebar.indexOf("if (event.key !== 'Escape' || event.defaultPrevented || !agreementOverlay?.classList.contains('on')) return")
  assert.ok(esc > -1, 'Esc 走同一入口')
  assert.match(sidebar.slice(esc, esc + 480), /resumeAgreementPanel\(\)/, '提醒态按 Esc 回到编辑')
})