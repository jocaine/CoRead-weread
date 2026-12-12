import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOnwardHandoff, validOnwardHandoff, handoffPartsInSelection } from '../onward-handoff-model.js'

test('多处原文对应同一句交代，半句备注也命中对应关系，判断没有伪造原文', () => {
  const units = [{ id: 1, text: '前提。', kind: 'covered' }, { id: 3, text: '限定。', kind: 'covered' }, { id: 4, text: '结果。', kind: 'preview' }]
  const { content, handoff } = buildOnwardHandoff(JSON.stringify({ parts: [
    { text: '前提有个限定。', kind: 'covered', sourceIds: [1, 3] },
    { text: '这里交给你。', kind: 'judgment', sourceIds: [] },
    { text: '后面开始讲结果。', kind: 'preview', sourceIds: [4] },
  ] }), units)
  assert.deepEqual(validOnwardHandoff(handoff, content), handoff)
  assert.deepEqual(handoffPartsInSelection(handoff, 2, 4)[0].sourceIds, [1, 3])
  assert.equal(validOnwardHandoff(handoff, content + '改过'), null)
  assert.equal(validOnwardHandoff({ ...handoff, units: [units[0], units[0]] }, content), null)
  assert.equal(validOnwardHandoff({ ...handoff, parts: [{ ...handoff.parts[0], end: 999 }] }, content), null)
})
