import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')
const numbersFor = vm.runInNewContext(source.slice(0, source.indexOf('// 回复选区')) + '\nreplyCommentNumbers')
const entry = (id, messageId, startOffset, sentMessageId) => ({ id, source: { messageId, startOffset, endOffset: startOffset + 4 }, sentMessageId })

test('旧回复已发送的注释不占用新回复的 1；未显示的旧来源也不影响新回复', () => {
  const numbers = numbersFor([entry('old', 1, 0, 90), entry('missing', 999, 0, 91), entry('new', 2, 5)])
  assert.equal(numbers.get('old'), 1)
  assert.equal(numbers.get('missing'), 1)
  assert.equal(numbers.get('new'), 1)
})

test('同一回复按原文位置编号，添加和历史读取顺序不改变结果', () => {
  const entries = [entry('later', 2, 50), entry('earlier', 2, 10, 90), entry('other', 3, 0)]
  for (const input of [entries, [...entries].reverse()]) {
    const numbers = numbersFor(input)
    assert.equal(numbers.get('earlier'), 1)
    assert.equal(numbers.get('later'), 2)
    assert.equal(numbers.get('other'), 1)
  }
})

test('删除同条回复前面的注释后重新从 1 连续编号', () => {
  const numbers = numbersFor([entry('kept', 2, 50)])
  assert.equal(numbers.get('kept'), 1)
})
