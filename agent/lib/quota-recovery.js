/**
 * 额度/鉴权类致命错误之后的队列恢复节奏（2026-12，替代旧版盲等 10 分钟）。
 *
 * 旧实现：收到 402 就把队列整体停 10 分钟（FATAL_PAUSE_MS = 10 * 60 * 1000），
 * 用户看到报错去充值，钱到账了还得干等；期间界面上的「重试」按钮也点不动。
 *
 * 现在：进入暂停后按 5s → 10s → 20s → 30s（封顶）的间隔探测服务商是否恢复，
 * 探测通过就立刻放行队列。暂停期间不逐条重发每条提问，只做一次轻量探测。
 * 用户手动「重试」或发新提问（会刷新 timestamp）时，`kickedBy` 让调用方立即再试。
 */
export const QUOTA_PROBE_BASE_MS = 5_000
export const QUOTA_PROBE_MAX_MS = 30_000

export function createQuotaRecovery({ now = Date.now, baseMs = QUOTA_PROBE_BASE_MS, maxMs = QUOTA_PROBE_MAX_MS } = {}) {
  let delay = 0        // 当前探测间隔；0 = 不在暂停中
  let pausedAt = 0     // 本次暂停开始的时刻（用来识别用户手动重试/新提问）
  let pausedUntil = 0  // 下一次探测的时刻
  return {
    get paused() { return delay > 0 },
    get delayMs() { return delay },
    get pausedUntil() { return pausedUntil },
    /** 收到致命错误：首次进入暂停返回 true；已经在暂停中则维持原计划（多条消息同时报错不重复加码）。 */
    enter() {
      if (delay) return false
      delay = baseMs
      pausedAt = now()
      pausedUntil = pausedAt + delay
      return true
    },
    /** 探测仍失败：间隔翻倍，封顶 maxMs。 */
    backoff() {
      delay = delay ? Math.min(delay * 2, maxMs) : baseMs
      pausedUntil = now() + delay
    },
    /** 服务恢复（或本轮正常产出）：立刻放行队列。 */
    recover() {
      if (!delay) return false
      delay = 0; pausedAt = 0; pausedUntil = 0
      return true
    },
    /** 距下一次探测还有多久（毫秒，0 = 现在就可以探测）。 */
    dueIn() { return Math.max(0, pausedUntil - now()) },
    /** 暂停开始后是否出现新的 pending 提问（手动重试会刷新它的 ts；用户新发的消息也是）。 */
    kickedBy(msgs) {
      return !!pausedAt && (msgs || []).some(m => Number(m.timestamp) > pausedAt)
    },
  }
}
