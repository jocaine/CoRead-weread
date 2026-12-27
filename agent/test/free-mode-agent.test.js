import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const agent = fs.readFileSync(path.join(root, 'agent', 'index.js'), 'utf8')
const receiver = fs.readFileSync(path.join(root, 'receiver', 'index.js'), 'utf8')

test('自由模式普通对话走 13 个读者入口加联网搜索的调查 Agent，不再用阅读模式回答', () => {
  const start = agent.indexOf('async function processFreeMessage')
  const end = agent.indexOf('async function processMessage(', start)
  assert.ok(start > 0 && end > start, '找得到自由模式对话处理器')
  const body = agent.slice(start, end)
  assert.match(body, /await askReader\(question, \{/, '回答交给调查 Agent')
  assert.match(body, /history: historyMessages/, '带上同一场自由对话的前文')
  assert.match(body, /allowDirect/, '不需要读者资料的直接回答')
  assert.match(body, /conversational: true/, '自由聊天放宽“查了就必须引用”的校验')
  assert.match(body, /webSearch: true/, '自由聊天允许调查 Agent 按需调用搜索 API 查日期和近期信息')
  assert.doesNotMatch(body, /gutenberg: true/, '找书改为侧栏的中文书格面板；自由聊天不再启用古腾堡英文原版工具')
  assert.match(body, /userTimestamp: msg\.timestamp/, '本轮提问带上落库时间，消息历史也逐条带发送时间')
  assert.match(agent, /timestamp: Number\(t\.user\.timestamp\) \|\| undefined/, '重启恢复历史时保留每条消息的落库时间')
  assert.doesNotMatch(body, /await say\(/, '不再走阅读模式 say() 人格 / L3 回答')
  assert.match(body, /await judgeStackTurn\(key, stackUnit, citesFinal\)/, '自由模式与阅读模式一样判栈，内容按节点归档')
  assert.match(body, /applyStackTurn\(/, '归档账本保留')
  assert.match(agent, /await queueReaderLibraryNodes\(segResults\.map/, '收口新节点自动写入读者库')
  assert.match(agent, /void syncReaderLibrary\(graph\.nodes, '\[图谱更新\]'\)/, '图谱保存后全量差集自动补库')
  assert.match(agent, /void syncReaderLibrary\(graph\.nodes, '\[启动\]'\)/, '启动时全量差集自动补库')
  const route = agent.indexOf('if (!fixedReading && isFreeKey(key)) return processFreeMessage')
  const main = agent.indexOf('if (mainEngineWanted()) return processMessageGraph')
  assert.ok(route > 0 && main > route, '自由模式在普通阅读问答之前分流')
})

test('无痕对话也走 13 个读者入口加联网搜索的调查 Agent，不再用通用助手提示词', () => {
  const start = receiver.indexOf("url === '/free-incognito'")
  const end = receiver.indexOf("url === '/chat'", start)
  assert.ok(start > 0 && end > start, '找得到无痕对话端点')
  const block = receiver.slice(start, end)
  assert.match(block, /askReader\(question, \{ history, signal: controller\.signal, allowDirect: true, conversational: true, webSearch: true \}/)
  assert.doesNotMatch(block, /你是 CoRead 的对话助手|completionOnce\(/)
  assert.doesNotMatch(block, /messages\.length > 41/, '无痕对话的前文不按消息条数截断')
  const sidebar = fs.readFileSync(path.join(root, 'extension', 'sidebar.js'), 'utf8')
  assert.match(sidebar, /const context = \[\.\.\.messages, user\]/, '侧栏把全部无痕前文交给接收端，由 token 预算裁剪')
  assert.doesNotMatch(sidebar, /messages\.slice\(-40\)/, '不再按 40 条截断无痕对话上下文')
})

test('QQ 私聊提交到同一场自由对话，因此同样由 13 入口 Agent 回答', () => {
  const start = receiver.indexOf('submitQuestion: async (text) =>')
  const end = receiver.indexOf('getReply: (questionId)', start)
  assert.ok(start > 0 && end > start, '找得到 QQ 的 submitQuestion 接线')
  const submit = receiver.slice(start, end)
  assert.match(submit, /\/chat`/, 'QQ 走本机 /chat 入队，不另走一套回答')
  assert.match(submit, /JSON\.stringify\(\{ content: text, bookId: conversationKey \}\)/, '挂到 QQ 自己的自由对话 key')
  const qq = fs.readFileSync(path.join(root, 'receiver', 'qq-bridge.js'), 'utf8')
  assert.match(qq, /if \(wanted && isFreeKey\(wanted\)\)/, '已有 QQ 对话必须是自由对话 key')
  assert.match(qq, /const \{ key \} = createConversation\(agentDir, \{ title, now \}\)/, '新建的 QQ 对话走标准自由对话注册表')
})
