// 交代片段按选区筛选：后台专用函数（2026-12-27 从共享模块搬回后台）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOnwardHandoff } from '../../extension/shared/onward-handoff-model.js'
import { handoffPartsInSelection } from '../lib/reply-annotations.js'

test('交代片段按选区筛选，只命中与选区重叠的片段', () => {
  const units = [{ id: 1, text: '前提。', kind: 'covered' }, { id: 3, text: '限定。', kind: 'covered' }, { id: 4, text: '结果。', kind: 'preview' }]
  const { handoff } = buildOnwardHandoff(JSON.stringify({ parts: [
    { text: '前提有个限定。', kind: 'covered', sourceIds: [1, 3] },
    { text: '这里交给你。', kind: 'judgment', sourceIds: [] },
    { text: '后面开始讲结果。', kind: 'preview', sourceIds: [4] },
  ] }), units)
  assert.deepEqual(handoffPartsInSelection(handoff, 2, 4)[0].sourceIds, [1, 3])
})
