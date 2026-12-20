// 原文浮窗必须避开整句的所有可见行，不能靠挤回屏幕来覆盖触发它的讲解。
// avoid：调用方额外要求让开的矩形（例如卡片上的「添加到对话」按钮）——浮窗在地理上
// 盖住按钮时，按钮就点不到了，所以优先选一个既不压讲解、也不压按钮的位置。
// placement='left'：结果卡/代读页优先把浮窗放整句左边，不上下翻面挡住正文或卡片操作；
// 左边空间够就放左侧。左边放不下可读宽度（窄窗、分屏、嵌在书页里）时
// 不能直接不弹——回落到下方/上方等候选，仍优先避开 avoid 里的按钮。
export function sourcePopoverBox(rects, size, viewport, { margin = 12, gap = 12, minHeight = 72, avoid = [], placement = null } = {}) {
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
  const maxHeight = Math.min(480, vh - 2 * margin)
  const height = Math.min(size.height, maxHeight)
  const minWidth = Math.min(320, width)
  if (!(width > 0 && height > 0)) return null
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
  const left = clamp(a.left, margin, vw - margin - width)
  const below = vh - margin - a.bottom - gap
  const above = a.top - gap - margin
  const vertical = (side, available) => {
    const h = Math.min(height, available)
    return { side, left, top: side === 'below' ? a.bottom + gap : a.top - gap - h, width, height: h, maxHeight: h }
  }
  // 横向有足够阅读宽度时，放在整句旁边，避免上下只剩一条窄缝。
  const sides = [{ side: 'right', available: vw - margin - a.right - gap }, { side: 'left', available: a.left - margin - gap }]
    .sort((x, y) => y.available - x.available)
  const sideBox = side => {
    const w = Math.min(width, side.available)
    return { side: side.side, left: side.side === 'right' ? a.right + gap : a.left - gap - w,
      top: clamp(a.top, margin, vh - margin - height), width: w, height, maxHeight }
  }
  // 按原来的偏好顺序列出候选位置；有 avoid 时取第一个不压它的候选，没有就退回第一个（原行为）。
  const boxes = []
  const leftSide = sides.find(side => side.side === 'left')
  if (placement === 'left' && leftSide.available >= minWidth) boxes.push(sideBox(leftSide))
  if (below >= height) boxes.push(vertical('below', below))
  if (above >= height) boxes.push(vertical('above', above))
  for (const side of sides) if (side.available >= minWidth && !(placement === 'left' && side === leftSide)) boxes.push(sideBox(side))
  // 空间不足就缩短浮窗，在窗内滚动；绝不把它夹回讲解文字上。
  const min = Math.min(minHeight, height)
  const available = [{ side: 'below', space: below }, { side: 'above', space: above }].sort((x, y) => y.space - x.space)
  for (const { side, space } of available) if (space >= min) boxes.push(vertical(side, space))
  if (!boxes.length) return null
  const hits = (box, r) => box.left < r.right && box.left + box.width > r.left && box.top < r.bottom && box.top + box.height > r.top
  const clear = box => !avoid.some(r => hits(box, r))
  return boxes.find(clear) || boxes[0]
}

export function placeSourcePopover(tip, anchors, { avoid = [], placement = null } = {}) {
  const win = tip.ownerDocument.defaultView
  const viewport = { width: win.innerWidth, height: win.innerHeight }
  tip.style.width = Math.min(560, viewport.width - 24) + 'px'
  tip.style.maxHeight = Math.min(480, viewport.height - 24) + 'px'
  const rects = anchors.flatMap(a => [...a.getClientRects()])
  const box = sourcePopoverBox(rects, tip.getBoundingClientRect(), viewport, { avoid, placement })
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

export function revealSourceHighlight(tip) {
  tip.scrollTop = 0
  const mark = tip.querySelector('mark')
  if (!mark || tip.scrollHeight <= tip.clientHeight) return
  const firstLine = mark.getClientRects()[0]
  if (!firstLine) return
  const top = tip.getBoundingClientRect().top + tip.clientTop
  const offset = firstLine.top - top
  if (offset + firstLine.height > tip.clientHeight) {
    tip.scrollTop = offset - (tip.clientHeight - firstLine.height) / 2
  }
}
