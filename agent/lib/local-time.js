/**
 * 本机本地时间格式化（不依赖外部库）。
 * 两处用途：
 *   1. 自由聊天的系统提示：告诉模型「现在」是哪一天几点（formatLocalTime）；
 *   2. 对话历史/本轮消息的前缀：标出每条消息发出时的本地日期与星期（formatMessageTime），
 *      让模型分得清「昨晚那句」和「今天这句」之间隔了一天。
 * 两台机器时区不同时以运行 agent 的这台机器的本地时区为准；同一台机器上就是用户看到的本地时间。
 */

function partsOf(value, options) {
  const date = value instanceof Date ? value : new Date(value)
  return Object.fromEntries(new Intl.DateTimeFormat('zh-CN', options).formatToParts(date)
    .filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
}

/** 例：2026年12月26日 星期六 13:55（GMT+8） */
export function formatLocalTime(value = new Date()) {
  const parts = partsOf(value, {
    year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  })
  return `${parts.year}年${parts.month}月${parts.day}日 ${parts.weekday} ${parts.hour}:${parts.minute}（${parts.timeZoneName}）`
}

/** 例：[2026-12-25 23:50 周五]；无效或缺失时间返回空串，调用方不印空标记。 */
export function formatMessageTime(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const parts = partsOf(new Date(ms), {
    year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const pad = n => String(n).padStart(2, '0')
  return `[${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)} ${parts.weekday}]`
}
