import test from 'node:test'
import assert from 'node:assert/strict'

await import('../voice-quote-trigger.js')
const T = globalThis.CoreadVoiceQuoteTrigger

test('口令设置：没设置过用默认，留空表示不启用', () => {
  assert.deepEqual(T.parse(undefined), ['划一下'])
  assert.deepEqual(T.parse(null), ['划一下'])
  assert.deepEqual(T.parse(''), [])
  assert.deepEqual(T.parse('   '), [])
})

test('口令设置：多个口令用逗号/顿号/分号隔开，去重', () => {
  assert.deepEqual(T.parse('划重点，引用、Quote this; 划重点'), ['划重点', '引用', 'Quote this'])
  assert.deepEqual(T.parse(' 划一下 '), ['划一下'])
})

test('口令提取：句首、句尾、客套话和相邻标点都处理掉', () => {
  assert.deepEqual(T.take('划一下，人天生是政治的动物', ['划一下']), { triggered: true, text: '人天生是政治的动物' })
  assert.deepEqual(T.take('人天生是政治的动物，划一下', ['划一下']), { triggered: true, text: '人天生是政治的动物' })
  assert.deepEqual(T.take('帮我划一下，这句话什么意思', ['划一下']), { triggered: true, text: '这句话什么意思' })
  // 多个口令时取最先出现的，同位置取更长的
  assert.deepEqual(T.take('引用一下这段话', ['引用', '引用一下']), { triggered: true, text: '这段话' })
  // 只说了口令、没有要划的内容 → 仍是"有口令"，但正文为空（调用方要提示补充内容）
  assert.deepEqual(T.take('划一下', ['划一下']), { triggered: true, text: '' })
})

test('口令提取：没有口令时原样返回，不能误伤普通问题', () => {
  assert.deepEqual(T.take('人天生是政治的动物这句话什么意思', ['划一下']), { triggered: false, text: '人天生是政治的动物这句话什么意思' })
  assert.deepEqual(T.take('划一下重点是什么', ['划一下']), { triggered: true, text: '重点是什么' })
  assert.deepEqual(T.take('引用是什么意思', ['引用']), { triggered: true, text: '是什么意思' })
})
