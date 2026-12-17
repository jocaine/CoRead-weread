/**
 * 懒人模式自动划引用的"口令"（经典脚本，侧栏直接读全局 CoreadVoiceQuoteTrigger）。
 *
 * 用户不设置口令时不去书里找：省掉每次提问的等待，也降低普通问题碰巧划到一段原文的概率。
 * 默认"划一下"；用户可以改成任何自己习惯的说法，或多个口令用逗号隔开。
 */
globalThis.CoreadVoiceQuoteTrigger = (() => {
  const DEFAULT = ['划一下']

  /**
   * 把设置框里的一行文字解析成口令清单。
   * 没有设置过（undefined）才用默认值；明确留空（''）表示"不启用自动划线"。
   */
  function parse(raw) {
    if (raw === undefined || raw === null) return [...DEFAULT]
    const out = []
    for (const part of String(raw).split(/[,，;；、]+/)) {
      const t = part.trim()
      if (!t || out.includes(t)) continue
      out.push(t.slice(0, 24))
      if (out.length >= 8) break
    }
    return out
  }

  /**
   * 从语音转写里取出自动划线口令：有就返回去掉口令后的正文，没有就原样返回。
   * 口令可以在句首（"划一下，……"）或句尾（"……，划一下"）——取最先出现的那个，
   * 去掉它和紧挨着的标点/空白。剩下的正文为空时不算口令（多半只是说了个词）。
   */
  function take(transcript, triggers) {
    const text = String(transcript || '')
    const list = (Array.isArray(triggers) ? triggers : [])
      .map((t) => String(t || '').trim())
      .filter(Boolean)
    if (!list.length) return { triggered: false, text }
    const lower = text.toLowerCase()
    let hit = null
    for (const t of list) {
      const at = lower.indexOf(t.toLowerCase())
      if (at < 0) continue
      if (!hit || at < hit.at || (at === hit.at && t.length > hit.length)) {
        hit = { at, length: t.length }
      }
    }
    if (!hit) return { triggered: false, text }
    let before = text.slice(0, hit.at).replace(/[\s，,。.!！?？:：；;、]+$/u, '')
    const after = text.slice(hit.at + hit.length).replace(/^[\s，,。.!！?？:：；;、]+/u, '')
    // "帮我/请/麻烦你……划一下，问题"：口令前面只剩客套话时一并去掉，别让它留在问题里
    const prefix = new Set(['嗯', '呃', '额', '那个', '请', '请你', '帮我', '请帮我', '麻烦', '麻烦你', '给我', '你帮我', '我想问', '想请你'])
    const prefixTokens = before.split(/[\s，,。.!！?？:：；;、]+/u).filter(Boolean)
    if (prefixTokens.length && prefixTokens.every((t) => prefix.has(t))) before = ''
    const rest = (before + (before && after ? ' ' : '') + after).replace(/\s+/g, ' ').trim()
    return { triggered: true, text: rest }
  }

  return { DEFAULT, parse, take }
})()
