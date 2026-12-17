import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleCallHist } from '../lib/l3-driver.js'
test('记忆整理只接收历史、背景与本轮任务，不注入讨论材料', () => {
 const result=assembleCallHist({hist:[{role:'user',content:'H'}],persona:'P',anchored:'A',l3:'旧材料',mode:'full'})
 assert.deepEqual(result.map(x=>x.content),['H','P','A'])
})
