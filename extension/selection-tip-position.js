/** 把 Range 的多个行/页矩形裁进当前视口，返回真正看得见的那部分选区的包围框。 */
export function visibleSelectionBounds(rects, viewport) {
  const vw = Number(viewport?.width) || 0, vh = Number(viewport?.height) || 0
  if (vw <= 0 || vh <= 0) return null
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const rect of rects || []) {
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) continue
    const l = Math.max(0, rect.left), r = Math.min(vw, rect.right)
    const t = Math.max(0, rect.top), b = Math.min(vh, rect.bottom)
    if (r <= l || b <= t) continue
    if (l < left) left = l
    if (r > right) right = r
    if (t < top) top = t
    if (b > bottom) bottom = b
  }
  if (!Number.isFinite(left)) return null
  return { left, right, top, bottom, width: right - left, height: bottom - top }
}

/**
 * 划词动作条的位置：优先放在可见选区上方；上方不够就放可见选区下方；
 * 上下都放不下（选区铺满视口）才贴视口顶边，不再因为整个 Range 的底边在屏幕外而被夹到最底下。
 */
export function placeSelectionTip({ anchor, size, viewport, margin = 8, gap = 8 }) {
  const vw = Number(viewport?.width) || 0, vh = Number(viewport?.height) || 0
  const w = Number(size?.width) || 0, h = Number(size?.height) || 0
  const maxLeft = Math.max(margin, vw - w - margin)
  const left = Math.max(margin, Math.min(maxLeft, anchor.left + anchor.width / 2 - w / 2))
  const maxTop = Math.max(margin, vh - h - margin)
  const above = anchor.top - h - gap
  const below = anchor.bottom + gap
  let top
  if (above >= margin) top = above
  else if (below + h <= vh - margin) top = below
  else top = margin
  top = Math.max(margin, Math.min(maxTop, top))
  return { left, top }
}
