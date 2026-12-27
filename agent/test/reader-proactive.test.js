import test from 'node:test'
import assert from 'node:assert/strict'
import { exploreReaderGaps, extractJsonObject, isProactiveRequest } from '../lib/reader-proactive.js'

const askStages = () => {
  const calls = []
  const complete = async ({ system, messages }) => {
    calls.push({ system, messages })
    if (system.includes('只负责主动了解这位读者')) {
      return { role: 'assistant', content: '【经历链】\n- 2026-10-16｜经历与处境｜到周口（已核原话）\n【链的完整性】\n断在 10 月之后\n【仍缺或想确认的】\n之后的去向' }
    }
    if (system.includes('只负责想和决定')) {
      return { role: 'assistant', content: '{"action":"followup","why":"10 月之后去向不明","task":"查 10 月下旬之后的住处和行程"}' }
    }
    if (messages.some(m => typeof m.content === 'string' && m.content.includes('新派出的子 agent'))) {
      return { role: 'assistant', content: '【这条新链查到什么】\n- 11 月后只见阅读记录\n【和主 agent 的问题接不接得上】\n接不上，缺住处和收入\n【仍然缺或需要读者确认的】\n之后人在哪里、靠什么生活' }
    }
    if (system.includes('把第一条经历链和刚追回来的报告摆在一起')) {
      return { role: 'assistant', content: '{"action":"ask","question":"顺着你 10 月到周口的记录，11 月之后只剩阅读，中间你人在哪里、靠什么生活？[R2]","reason":"之后的住处和收入只有读者知道"}' }
    }
    throw Error('unexpected stage: ' + system.slice(0, 40))
  }
  return { complete, calls }
}

test('主动邀请只认明确说法，普通提问不误触发', () => {
  for (const text of ['主动提问', '/主动提问', '主动问问我', '你主动问问我吧', '你问我一个问题吧', '多问我几个问题', '来问问我吧？']) {
    assert.equal(isProactiveRequest(text), true, text)
  }
  for (const text of ['你为什么问我这个问题？', '我今天问了我朋友', '主动', '帮我主动找资料', '问问我朋友的意见', '']) {
    assert.equal(isProactiveRequest(text), false, text)
  }
})

test('抽取 JSON 能跳过说明文字和字符串里的花括号', () => {
  assert.deepEqual(extractJsonObject('说明 {"action":"none","reason":"含有 { 括号} 的理由"} 尾部'), { action: 'none', reason: '含有 { 括号} 的理由' })
  assert.equal(extractJsonObject('没有 JSON'), null)
  assert.equal(extractJsonObject('{"action":'), null)
})

test('主动提问完整流程：拉经历链 → 决定追问 → 新开子 agent → 只向读者问一个问题', async () => {
  const { complete, calls } = askStages()
  const result = await exploreReaderGaps({
    complete, overview: async () => [], search: async () => [], questionAt: () => '',
  })
  assert.equal(result.asked, true)
  assert.equal(result.question, '顺着你 10 月到周口的记录，11 月之后只剩阅读，中间你人在哪里、靠什么生活？')
  assert.equal(result.reason, '之后的住处和收入只有读者知道')
  assert.equal(calls.length, 4, '经历链、主判断、追问子 agent、最终汇总各一次')
  assert.ok(calls[0].system.includes('经历与现实处境'))
  assert.ok(calls[1].system.includes('只负责想和决定'))
  assert.ok(calls[2].messages.some(m => typeof m.content === 'string' && m.content.includes('新派出的子 agent')))
  assert.match(calls[2].messages.at(-1).content, /查 10 月下旬之后的住处和行程/, '追问子 agent 拿到主 agent 的具体任务')
  assert.match(calls[2].messages.at(-1).content, /经历链/, '追问子 agent 能看到第一条链作背景')
  assert.match(calls[3].messages.at(-1).content, /第一条经历链报告/)
  assert.match(calls[3].messages.at(-1).content, /追问子agent报告/)
  assert.match(calls[3].system, /引号里只能是逐字连续的片段/, '最终提问要求引文逐字')
  assert.match(calls[3].system, /不能写成“你从来没说过”/, '没查到不能说成从未发生')
  assert.match(calls[3].system, /估算收口日，绝不能写成“某月某日你说／你去了”/, '估算日期不能写成发生日')
  assert.match(calls[3].system, /不要提入口、检索、关键词、工具、材料编号等调查过程/, '提问不泄露检索过程')
  assert.equal(result.stages.experience.rounds, 1)
  assert.equal(result.stages.followup.rounds, 1)
  assert.equal(result.followup.task, '查 10 月下旬之后的住处和行程')
})

test('主 agent 认为不必追时直接停，不派第二个子 agent，也不向读者提问', async () => {
  const calls = []
  const complete = async ({ system }) => {
    calls.push(system)
    if (system.includes('只负责主动了解这位读者')) return { role: 'assistant', content: '【经历链】已完整\n【仍缺或想确认的】没有' }
    if (system.includes('只负责想和决定')) return { role: 'assistant', content: '{"action":"stop","why":"第一条链已经够完整"}' }
    throw Error('不应进入后续阶段')
  }
  const result = await exploreReaderGaps({ complete, overview: async () => [], search: async () => [], questionAt: () => '' })
  assert.equal(calls.length, 2)
  assert.equal(result.asked, false)
  assert.equal(result.question, null)
  assert.equal(result.reason, '第一条链已经够完整')
})

test('主 agent 的 JSON 格式坏时重试一次；两次都坏就不强行提问', async () => {
  let chooserAttempts = 0
  const complete = async ({ system }) => {
    if (system.includes('只负责主动了解这位读者')) return { role: 'assistant', content: '【经历链】报告' }
    if (system.includes('只负责想和决定')) {
      chooserAttempts++
      return { role: 'assistant', content: chooserAttempts === 1 ? '我想追一下，但不是 JSON' : '{"action":"stop","why":"重试后决定不追"}' }
    }
    throw Error('不应进入后续阶段')
  }
  const stopped = await exploreReaderGaps({ complete, overview: async () => [], search: async () => [], questionAt: () => '' })
  assert.equal(chooserAttempts, 2)
  assert.equal(stopped.asked, false)
  assert.equal(stopped.reason, '重试后决定不追')

  let finalAttempts = 0
  const brokenFinal = async ({ system, messages }) => {
    if (system.includes('只负责主动了解这位读者')) return { role: 'assistant', content: '【经历链】报告' }
    if (system.includes('只负责想和决定')) return { role: 'assistant', content: '{"action":"followup","why":"追","task":"继续查"}' }
    if (messages.some(m => typeof m.content === 'string' && m.content.includes('新派出的子 agent'))) return { role: 'assistant', content: '【这条新链查到什么】报告' }
    if (system.includes('把两条经历链') || system.includes('把第一条经历链')) {
      finalAttempts++
      return { role: 'assistant', content: '{"action":"ask","question":"  "}' }
    }
    throw Error('unexpected')
  }
  const failed = await exploreReaderGaps({ complete: brokenFinal, overview: async () => [], search: async () => [], questionAt: () => '' })
  assert.equal(finalAttempts, 2)
  assert.equal(failed.asked, false)
  assert.equal(failed.question, null)
  assert.equal(failed.stages.final.invalid, true)
})

test('workerBudget 会写进子 agent 的任务提示并传给调查工具', async () => {
  const systems = []
  const complete = async ({ system }) => {
    systems.push(system)
    if (system.includes('只负责主动了解这位读者')) return { role: 'assistant', content: '报告' }
    return { role: 'assistant', content: '{"action":"stop","why":"不追"}' }
  }
  await exploreReaderGaps({ complete, overview: async () => [], search: async () => [], questionAt: () => '', workerBudget: 12 })
  assert.match(systems[0], /最多能用 12 次工具调用/)
})
test('子 agent 把工具调用写成正文 XML 时自动重跑一次并取回真正报告', async () => {
  let workerRuns = 0
  const complete = async ({ system }) => {
    if (system.includes('只负责主动了解这位读者')) {
      workerRuns++
      if (workerRuns === 1) return { role: 'assistant', content: '<tool_call>\n<invoke name="read_reader_evidence"><parameter name="refs">["R1"]</parameter></invoke>\n</tool_call>' }
      return { role: 'assistant', content: '【经历链】\n- 值得核对的一条\n【链的完整性】\n完整' }
    }
    if (system.includes('只负责想和决定')) return { role: 'assistant', content: '{"action":"stop","why":"够了"}' }
    throw Error('unexpected')
  }
  const result = await exploreReaderGaps({ complete, overview: async () => [], search: async () => [], questionAt: () => '' })
  assert.equal(workerRuns, 2, '第一次只有工具调用标记，重跑一次')
  assert.match(result.stages.experience.answer, /值得核对的一条/)
  assert.equal(result.stages.experience.retriedForToolLeak, true)
  assert.equal(result.asked, false)
})

