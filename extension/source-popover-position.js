// 原文浮窗必须避开整句的所有可见行，不能靠挤回屏幕来覆盖触发它的讲解。
export function sourcePopoverBox(rects, size, viewport, { margin = 12, gap = 12, minHeight = 72 } = {}) {
  const { width: vw, height: vh } = viewport
  const visible = rects.filter(r => r.right > margin && r.left < vw - margin && r.bottom > margin && r.top < vh - margin
    && r.right > r.left && r.bottom > r.top)
  if (!visible.length) return null
  const a = {
    left: Math.max(margin, Math.min(...visible.map(r => r.left))),
    right: Math.min(vw - margin, Math.max(...visible.map(r => r.right))),
    top: Math.max(margin, Math.min(...visible.map(r => r.top))),
    bottom: Math.min(vh - margin, Math.max(...visible.map(r => r.bottom))),
  }
  const width = Math.min(size.width, vw - 2 * margin)
  const height = Math.min(size.height, 360, vh - 2 * margin)
  if (!(width > 0 && height > 0)) return null
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
  const left = clamp(a.left, margin, vw - margin - width)
  const below = vh - margin - a.bottom - gap
  const above = a.top - gap - margin
  const vertical = (side, available) => {
    const h = Math.min(height, available)
    return { side, left, top: side === 'below' ? a.bottom + gap : a.top - gap - h, width, height: h, maxHeight: h }
  }
  if (below >= height) return vertical('below', below)
  if (above >= height) return vertical('above', above)
  // 横向有足够阅读宽度时，放在整句旁边，避免上下只剩一条窄缝。
  const sides = [{ side: 'right', available: vw - margin - a.right - gap }, { side: 'left', available: a.left - margin - gap }]
    .sort((x, y) => y.available - x.available)
  const side = sides.find(s => s.available >= Math.min(240, width))
  if (side) {
    const w = Math.min(width, side.available)
    return { side: side.side, left: side.side === 'right' ? a.right + gap : a.left - gap - w,
      top: clamp(a.top, margin, vh - margin - height), width: w, height, maxHeight: Math.min(360, vh - 2 * margin) }
  }
  // 空间不足就缩短浮窗，在窗内滚动；绝不把它夹回讲解文字上。
  if (Math.max(above, below) >= Math.min(minHeight, height)) return above > below ? vertical('above', above) : vertical('below', below)
  return null
}

export function placeSourcePopover(tip, anchors) {
  const win = tip.ownerDocument.defaultView
  const viewport = { width: win.innerWidth, height: win.innerHeight }
  tip.style.width = Math.min(420, viewport.width - 24) + 'px'
  tip.style.maxHeight = Math.min(360, viewport.height - 24) + 'px'
  const rects = anchors.flatMap(a => [...a.getClientRects()])
  const box = sourcePopoverBox(rects, tip.getBoundingClientRect(), viewport)
  if (!box) return false
  tip.style.width = box.width + 'px'
  tip.style.maxHeight = box.maxHeight + 'px'
  const actual = tip.getBoundingClientRect()
  tip.style.left = box.left + 'px'
  tip.style.top = (box.side === 'above' ? box.top + box.height - actual.height
    : Math.min(box.top, viewport.height - 12 - actual.height)) + 'px'
  tip.dataset.side = box.side
  return true
}
