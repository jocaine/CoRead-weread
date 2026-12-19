#!/usr/bin/env node
/**
 * 会话归属：一场对话收口出来的知识点，属不属于某本书。
 *
 * 2026-12-19 用户定调：视频代读会话（视频 / 笔记 / 图文，key 一律 video_ 开头）
 * **不属于任何书**——不会因为一个视频去开一本新书。它删除归档时收出来的节点
 * 与自由对话的节点同池：不带书名（图上是默认灰），也不新建书籍条目。
 *
 * 读书（真实书 ID）的会话照旧：书名由 segmentBook 从划线 / 消息自带的 bookTitle 取。
 */
import { isFreeKey } from './free-conversation.js'

/** 视频代读会话 key（video_BV… / video_dy_… / video_xhs_… / video_bili_opus_…）：不是书。 */
export function isVideoConversationKey(key) {
  return /^video_/.test(String(key || ''))
}

/** 收口产物是否应恒无书名：自由对话 + 视频代读会话。 */
export function isBooklessConversation(key) {
  return isFreeKey(key) || isVideoConversationKey(key)
}
