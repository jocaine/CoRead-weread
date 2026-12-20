/**
 * QQ 专用自由对话的删除保护（2026-12-20 用户定调）：QQ 在自由对话列表里的那一项不可删除。
 * 判定真源只有一个：data/config/qq.json 里的 conversationKey；与 QQ 接入开关开没开无关。
 */
import fs from 'node:fs'
import { isFreeKey, LEGACY_FREE_KEY } from '../agent/lib/free-conversation.js'

/** 读 QQ 专用对话的 key；配置缺失/损坏/值不合法（不是新建自由对话 key）→ ''。 */
export function readQqConversationKey(configFile) {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))
    const key = String((raw && raw.conversationKey) || '').trim()
    return key !== LEGACY_FREE_KEY && isFreeKey(key) ? key : ''
  } catch { return '' }
}

/** 这场自由对话是不是 QQ 专用那一场。 */
export function isQqConversation(configFile, key) {
  const k = String(key || '')
  return !!k && k === readQqConversationKey(configFile)
}
