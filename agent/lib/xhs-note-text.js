/**
 * 小红书图文笔记的 OCR 去噪音。
 *
 * 小红书图文常把同一篇口播稿做成多张截图：备忘录界面、带标题的摘要卡片、重排过的文字卡和
 * 结尾引导点赞关注。OCR 会把这些一起吐出来，表现为：
 *   · `< 备忘录`、`© 作者`、字号很大的短行卡片标签；
 *   · 同一句话在头图、备忘录截图和总结卡里反复出现；
 *   · 一张截图内被屏幕宽度硬折行（一行半个词，下一行接上）；
 *   · 点赞、关注、下期见这类与正文无关的结尾话术。
 * 直接润色只能补标点，不能删重复和界面字，推荐模型会把这些当成正文。
 * 这里先做确定性的结构清理：去界面行与广告行，按句末标点接回硬折行，去掉跨图重复的句子。
 * 不总结、不改写、不替换同义词；只删除明确的界面/广告行和完全重复（忽略空白与标点）的句子。
 */

const UI_LINE = /^(?:[<‹＜]\s*)?备忘录$|^©.*$|^版权所有.*$|^[<‹＜]\s*(?:返回|取消|完成)$|^小红书号?[:：]?\s*.*$|^发布于\s|^编辑于\s|^IP属地|^\d{1,2}\s*\/\s*\d{1,2}$/u
const PROMO_LINE = /点赞关注|点个赞|一键三连|关注我|关注作者|收藏起来|下期见|咱们下期|解锁更多|主页看更多|记得关注|我是[\u4e00-\u9fa5A-Za-z0-9_]{1,6}[，,].*(?:下期|关注)/u
const BULLET = /^(?:[•·▪●\-–—]|\d{1,2}[.、)）]|[①-⑳])\s*/u
const SENTENCE_END = /[。！？!?…][”’」』）)]*$/u
const SENTENCE_PART = /[^。！？!?…\n]+(?:[。！？!?…]+[”’」』）)]*)?|[。！？!?…]+[”’」』）)]*/gu

function skeleton(value) {
  return String(value || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
}

function joinWrapped(prev, line) {
  const needSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(line)
  return prev + (needSpace ? ' ' : '') + line
}

function cleanBlock(block) {
  let lines = String(block || '').split('\n')
    .map(line => line.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean)
    .filter(line => !UI_LINE.test(line) && !PROMO_LINE.test(line))
  if (!lines.length) return ''
  // 截图里的大字卡片/流程图：一行只有几个词，整块几乎没有句末标点。
  // 这类布局文字不是正文；保留会变成「普通消息 / 推理 / 工具调用」一串碎片。
  const ended = lines.filter(line => SENTENCE_END.test(line)).length
  const short = lines.filter(line => line.length <= 24).length
  if (lines.length >= 6 && ended / lines.length < 0.15 && short / lines.length >= 0.6) return ''
  const logical = []
  let lastRaw = ''
  for (const line of lines) {
    const bullet = BULLET.test(line)
    const prev = logical[logical.length - 1]
    const prevBullet = prev && BULLET.test(prev)
    // 短行（如「前面说了啥」）多半是这一段最后一行；不能因为没标点就接下一条。
    const prevShort = lastRaw && lastRaw.length <= 8 && !/[。！？!?…：:；;，,、]$/u.test(lastRaw)
      && !/^[，。！？!?、；：,.!?;:)”’」』）]/.test(line)
    if (prev && !bullet && !prevBullet && !prevShort && !/[。！？!?…：:]$/u.test(prev)) {
      logical[logical.length - 1] = joinWrapped(prev, line)
    } else logical.push(line)
    lastRaw = line
  }
  return logical.join('\n')
}

export function cleanXhsNoteText(input) {
  const source = String(input || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
  if (!source.trim()) return ''
  const blocks = source.split(/\n{2,}/).map(cleanBlock).filter(Boolean)
  const seen = new Set()
  const kept = []
  for (const block of blocks) {
    const sentences = block.match(SENTENCE_PART) || [block]
    const next = []
    for (const raw of sentences) {
      const sentence = raw.trim()
      if (!sentence) continue
      const normalized = skeleton(sentence)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      next.push(sentence)
    }
    if (next.length) kept.push(next.join('\n'))
  }
  return kept.join('\n\n').trim()
}

export function isXhsNoteSource(sourceUrl, scope) {
  if (scope !== 'note' || typeof sourceUrl !== 'string' || !sourceUrl.trim()) return false
  try { return /(^|\.)xiaohongshu\.com$/i.test(new URL(sourceUrl).hostname) } catch { return false }
}
