import test from 'node:test'
import assert from 'node:assert/strict'
import { openChatStore, rowToMessage } from '../lib/chat-store.js'
import { validOnwardHandoff } from '../../extension/shared/onward-handoff-model.js'
import { recentOnwardQuestions, onwardReader, parseOnwardSummary } from '../lib/onward-reading-prompts.js'

test('同书最近的发言只取用户亲自输入的提问和备注，历史为空或消息已删时不猜', t => {
  const store = openChatStore(':memory:')
  t.after(() => store.close())
  const history = []
  const put = (content, options = {}) => {
    const msg = { conv: 'book', role: 'user', content, ...options }
    const id = store.insertMessage(msg)
    history.push({ id, role: msg.role, content: '含有原文和助手回答的组装内容' })
    return id
  }
  put('[引用]《书》\n> "不属于用户的话"\n\n谁能投票？', { selectedText: '不属于用户的话' })
  put('所有会员都可以。', { role: 'assistant' })
  put('[引用]《书》\n> "只有划线"\n\n')
  put('从这里替我读', { payload: { guidedReading: { scope: 'onward' } } })
  put('其他书的问题', { conv: 'another' })
  put('失败的请求', { status: 'failed' })
  put('排队中的问题', { status: 'pending' })
  put('没有问题', { selectedText: '没有问题' })
  put('过长材料'.repeat(55))
  const deleted = put('这句后来被删掉了')
  store.db.prepare('DELETE FROM messages WHERE id=?').run(deleted)
  put('', { payload: { replyAnnotations: [{ text: 'AI 的原句', comment: '提名人有否决权吗？' }] } })
  put('/归档')
  put('谁能投票？')
  const beforeId = put('本轮代读')
  put('重试时不能看到未来的问题')
  const args = { beforeId, history, bookKey: 'book', getMessage: id => rowToMessage(store.getMessage(id)) }
  assert.deepEqual(recentOnwardQuestions(args), ['谁能投票？', '提名人有否决权吗？'])
  assert.deepEqual(recentOnwardQuestions({ ...args, history: [] }), [])
  assert.deepEqual(recentOnwardQuestions({ ...args, beforeId: undefined }), [])
})

test('同书线索至多三条，普通提问最多回查十二条，跳过代读和助手', () => {
  const history = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, role: 'user' }))
  history.push({ role: 'user', reading: true, id: 101 }, { role: 'assistant', id: 102 })
  const args = { history, bookKey: 'book', beforeId: 103 }
  const ids = []
  const getMessage = id => {
    ids.push(id)
    return { conv: 'book', role: 'user', status: 'ok', content: '问题' + id }
  }
  assert.deepEqual(recentOnwardQuestions({ ...args, getMessage }), ['问题100', '问题99', '问题98'])
  assert.deepEqual(ids, [100, 99, 98])
  let visits = 0
  assert.deepEqual(recentOnwardQuestions({ ...args, getMessage: () => { visits++; return null } }), [])
  assert.equal(visits, 12)
})

test('明确目的优先，知识结构只在讲解时决定详略，身份和热点从不下发', () => {
  const reader = onwardReader({ request: { input: '  只看结论  ' }, readerQuestions: ['原先的问题'],
    readerProfile: '## 他是谁\r\n身份\r\n## 他的知识结构\r\n拆开讲：金融\r\n直接说：历史\r\n## 他大致关心什么\r\n兴趣\r\n## 他长期关注的议题\r\n热点' })
  assert.equal(reader.decision.intent, '只看结论')
  assert.doesNotMatch(JSON.stringify(reader.decision), /身份|拆开讲|兴趣|热点/)
  const last = reader.summary({ handedBack: true, reason: '看结论适用于谁。', decision: { question: 1 },
    sourceUnits: [{ kind: 'preview', id: 1, text: '读者自己要看的结论' }] })
  assert.equal(last.intent, '只看结论')
  assert.equal(last.explanationLevel, '拆开讲：金融\r\n直接说：历史')
  assert.doesNotMatch(JSON.stringify(last), /原先的问题|身份|兴趣|热点|读者自己要看的结论/)
})

test('回看后只保留停点前的有效编号和选中的真问题，不把已见后文写进前情', () => {
  const reader = onwardReader({ request: { input: '   ' }, readerQuestions: ['闲话', '谁有最终决定权？'] })
  assert.equal(reader.decision.intent, '')
  const sourceUnits = [
    { id: 1, kind: 'covered', text: '选举办法改了。' },
    { id: 2, kind: 'preview', text: '主席有否决权。' },
    { id: 3, kind: 'preview', text: '之后的变故。' },
  ]
  const state = { handedBack: true, sourceUnits, reason: '选票和决定权是什么关系？' }
  const summary = reader.summary({ ...state, decision: { keep: [2, -1, 1, 1, '1', 8, 3], question: 2 } })
  assert.deepEqual(summary.keep, [1])
  assert.equal(summary.related, '谁有最终决定权？')
  assert.doesNotMatch(JSON.stringify(summary), /闲话|主席有否决权|之后的变故/)
  assert.equal(summary.sourceUnits[0].text, '选举办法改了。')
  assert.equal(sourceUnits[1].text, '主席有否决权。')
  const bad = reader.summary({ ...state, decision: { keep: '1', question: '伪造问题' } })
  assert.equal(bad.related, undefined)
  assert.equal(bad.keep, undefined)
})

test('接读提示只指向真正的起句，原地交还也能追溯，不能虚构或重复接读点', () => {
  const units = [{ id: 1, text: '开始核对。', kind: 'preview' }, { id: 2, text: '发现差异。', kind: 'preview' }]
  const lead = '从这里看名单和流水能否对上。'
  const raw = JSON.stringify({ parts: [], lead })
  const { content, handoff } = parseOnwardSummary(raw, units)
  assert.equal(content, lead)
  assert.deepEqual(handoff.units, [units[0]])
  assert.deepEqual(handoff.parts, [{ kind: 'preview', sourceIds: [1], start: 0, end: lead.length }])
  assert.deepEqual(validOnwardHandoff(handoff, content), handoff)
  assert.throws(() => parseOnwardSummary(raw, []), /接读位置/)
  assert.throws(() => parseOnwardSummary(JSON.stringify({
    parts: [{ kind: 'preview', sourceIds: [2], text: '重复。' }], lead,
  }), units), /接读位置/)
  assert.throws(() => parseOnwardSummary(JSON.stringify({ parts: [], lead: '   ' }), units), /文字无效/)
})
