import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbeddingTraining } from '../lib/embedding-training.js'
import { recordReadingEmbeddingFeedback } from '../lib/reading-embedding-feedback.js'

test('保存明确正负判断，不从使用情况推断；失败和缺项均不保存', async () => {
  const saved = []
  const args = { query: '主张', matches: [{ id: 'a', matchedText: '材料甲' }, { id: 'b', matchedText: '材料乙' }],
    record: r => { saved.push(r); return true } }
  assert.equal(await recordReadingEmbeddingFeedback({ ...args, complete: async () => '{"decisions":[{"id":"a","related":true},{"id":"b","related":false}]}' }), true)
  assert.deepEqual(saved[0].points.map(p => p.related), [true, false])
  assert.equal(saved[0].trainingQuery, '主张')
  for (const complete of [async () => { throw Error('网络失败') }, async () => '{"decisions":[]}', async () => '{"decisions":[{"id":"a","used":false},{"id":"b","used":true}]}']) {
    assert.equal(await recordReadingEmbeddingFeedback({ ...args, complete }), false)
  }
  assert.equal(saved.length, 1)
})

test('补录收件重复加载不重复追加，保留真实检索输入与来源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-feedback-'))
  try {
    fs.writeFileSync(path.join(dir, 'reading-backfill.jsonl'), JSON.stringify({ question: '作者主张', trainingQuery: '实际检索词',
      sourceKey: 'event-1', points: [{ id: 'a', matchedText: '材料', related: false }] }) + '\n')
    for (let i = 0; i < 2; i++) {
      const training = createEmbeddingTraining({ dir, embedding: { trainedThrough: 0 }, canTrain: () => false })
      assert.equal(training.pendingQuestions, 1)
      training.close()
    }
    const rows = fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].trainingQuery, '实际检索词')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
