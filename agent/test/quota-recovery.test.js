import assert from 'node:assert/strict'
import test from 'node:test'
import { createQuotaRecovery, QUOTA_PROBE_BASE_MS, QUOTA_PROBE_MAX_MS } from '../lib/quota-recovery.js'

test('quota recovery：首次失败 5s 后探测，连续失败翻倍，封顶 30s（不再盲等 10 分钟）', () => {
  let now = 1_000_000
  const q = createQuotaRecovery({ now: () => now })
  assert.equal(q.paused, false)
  assert.equal(q.dueIn(), 0)
  assert.equal(q.enter(), true, '首次进入暂停')
  assert.equal(q.paused, true)
  assert.equal(q.delayMs, QUOTA_PROBE_BASE_MS)
  assert.equal(q.dueIn(), 5_000)
  assert.equal(q.enter(), false, '已在暂停中：并发报错不重复加码')
  assert.equal(q.delayMs, 5_000)
  now += 5_000
  assert.equal(q.dueIn(), 0, '到点可以探测')
  q.backoff(); assert.equal(q.delayMs, 10_000)
  q.backoff(); assert.equal(q.delayMs, 20_000)
  q.backoff(); assert.equal(q.delayMs, 30_000)
  q.backoff(); assert.equal(q.delayMs, QUOTA_PROBE_MAX_MS, '封顶 30 秒')
  assert.equal(q.recover(), true)
  assert.equal(q.paused, false)
  assert.equal(q.dueIn(), 0, '恢复后立即放行队列')
})

test('quota recovery：暂停开始后刷新 ts 的 pending 提问（手动重试/新消息）能叫醒队列', () => {
  let now = 50_000
  const q = createQuotaRecovery({ now: () => now })
  q.enter()
  assert.equal(q.kickedBy([{ timestamp: 49_000 }]), false, '暂停前就存在的提问不算')
  assert.equal(q.kickedBy([{ timestamp: 49_000 }, { timestamp: 50_001 }]), true, '新时间戳 = 用户要求现在再试')
  q.recover()
  assert.equal(q.kickedBy([{ timestamp: 60_000 }]), false, '未暂停时不认 kick')
})

test('quota recovery：恢复后再次失败从 5s 重新开始', () => {
  let now = 0
  const q = createQuotaRecovery({ now: () => now })
  q.enter(); q.backoff(); q.backoff()
  assert.equal(q.delayMs, 20_000)
  q.recover(); q.enter()
  assert.equal(q.delayMs, QUOTA_PROBE_BASE_MS)
})
