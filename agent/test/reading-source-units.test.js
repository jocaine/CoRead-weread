// 原文句子编号：后台专用（2026-12-27 从共享模块搬回后台，测试从扩展单测挪来）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { numberedSourceUnits } from '../lib/reading-source-units.js'

test('编号保留重复原句的位置，空行和前导空白不改变对应关系', () => {
  const text = '  前文。\n\n重复句。\n 重复句。'
  const units = numberedSourceUnits(text)
  assert.deepEqual(units.map(u => u.id), [1, 2, 3])
  assert.ok(units[2].start > units[1].start)
  for (const u of units) assert.equal(text.slice(u.start, u.end), u.text)
})
