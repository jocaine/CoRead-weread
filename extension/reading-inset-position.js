/**
 * 代读结果块贴在「这一段最后一行」下面时，它在页内的盒子。
 *
 * 纯计算，不碰 DOM：给锚点那段的各段矩形、页面矩形和块自身高度，算出 left/top/width。
 * PDF 每页是固定版面，块只能覆盖在页内，所以位置要自己算，还得处理三种情况：
 *   1. 下方放得下 → 接在段落末尾下面；
 *   2. 下方放不下 → 翻到这段上方（宁可高一点，也别压住正在读的这段）；
 *   3. 上下都不够（整页几乎排满）→ 夹在页内底部，保证不出页。
 */
export function readingInsetBox(rects, pageRect, height = 0, { above = false, gapTop = null } = {}) {
  // 折叠的 Range 会吐出零面积矩形，它们会把左右边界拖到 0——先剔掉再算。
  const usable = Array.isArray(rects) ? rects.filter(r => r && r.width > 0 && r.height > 0) : []
  if (!usable.length || !pageRect) return null
  const left = Math.min(...usable.map(r => r.left)) - pageRect.left
  const right = Math.max(...usable.map(r => r.right)) - pageRect.left
  const top = Math.min(...usable.map(r => r.top)) - pageRect.top
  const bottom = Math.max(...usable.map(r => r.bottom)) - pageRect.top
  // 往两侧各多铺 12px：贴着段落，又不像被裁在文字边上。仍受页边界裁住。
  const pad = 12
  const boxLeft = Math.max(0, left - pad)
  const boxRight = Math.min(pageRect.width, right + pad)
  const gap = 8
  const limit = pageRect.height - 4
  let y
  if (above) {
    // 落在「界线」上：界线上方是 AI 读过的，下方是用户要自己读的，块必须在线上方。
    // 有真实行高就贴着上一行的下沿收（gapTop），绝不切在字中间；
    // 量不到行边界时退回固定 40px——那是按常见行距估的，只在拿不到文本层时用。
    const bottomEdge = gapTop != null ? gapTop - 4 : top - 40
    y = bottomEdge - height
    if (y < 4) {
      // 上方放不下：退到这段下方；下方也放不下就夹在页内底部。
      y = bottom + gap
      if (height && y + height > limit) y = Math.max(4, limit - height)
    }
  } else {
    y = bottom + gap
    if (height && y + height > limit) {
      const flipped = top - height - gap
      y = flipped >= 4 ? flipped : Math.max(4, pageRect.height - height - 4)
    }
  }
  return { left: Math.round(boxLeft), top: Math.round(y), width: Math.round(boxRight - boxLeft) }
}
