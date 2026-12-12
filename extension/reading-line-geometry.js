/** 将 PDF 文字片段合成可见的行，保留换行和栏间空隙。 */
export function readingLineRects(range, pageRect) {
  const lines = []
  for (const rect of range.getClientRects()) {
    if (rect.width <= 0 || rect.height <= 0) continue
    const next = { top: rect.top - pageRect.top, left: rect.left - pageRect.left,
      width: rect.width, height: rect.height }
    const last = lines.at(-1)
    const sameRow = last && Math.abs(last.top - next.top) < 2 && Math.abs(last.height - next.height) < 3
    const near = last && next.left >= last.left - 1 && next.left <= last.left + last.width + Math.max(8, next.height)
    if (sameRow && near) {
      last.width = Math.max(last.width, next.left + next.width - last.left)
      last.height = Math.max(last.height, next.height)
    } else lines.push(next)
  }
  return lines
}

/**
 * 把逐行矩形并成「段」：同一栏内、行间空隙小于约 0.9 行高的相邻行算同一段。
 *
 * 为什么要有这一层：代读进度如果一行一行闪，看起来是碎片在跳；按段推进才像
 * 「AI 一段一段往下读」。合并后的矩形既是进度标记的形状，也是动画的单位。
 */
export function readingParagraphRects(lines) {
  const blocks = []
  let prev = null
  for (const line of lines) {
    const last = blocks.at(-1)
    // 空隙按「与上一行」比，不能按合并后变高的整块比——否则段落越并越大，
    // 阈值跟着涨，下一段的开头会被吞进来（测试里第三段就被吞过）。
    const gap = prev ? line.top - (prev.top + prev.height) : 0
    const inColumn = last && line.left < last.left + last.width && line.left + line.width > last.left
    if (last && inColumn && gap <= Math.max(2, prev.height * 0.9)) {
      const top = Math.min(last.top, line.top)
      const bottom = Math.max(last.top + last.height, line.top + line.height)
      const left = Math.min(last.left, line.left)
      const right = Math.max(last.left + last.width, line.left + line.width)
      last.top = top
      last.left = left
      last.width = right - left
      last.height = bottom - top
    } else blocks.push({ ...line })
    prev = line
  }
  return blocks
}

// ── 页内像素坐标 → 随页面缩放自动跟随的 CSS 值（2026-12-10）────────────────────
//
// 为什么 AI 标记的纵向位置必须写成百分比，而不是渲染那一刻的像素：
// 文字层的 span 用「页内百分比」定位，所以页面盒子一变大（PDF 缩放、浏览器页面缩放
// 引起的适宽重排、改系统显示比例），字就跟着走。标记如果存的是像素快照，就停在原地，
// 表现是「缩放后虚线/小旗相对正文上下漂移」——2026-12-10 用户实报。
// 换成百分比后，标记和文字层挂在同一个页盒子上，页面一变就一起变，不再依赖
// 「缩放之后有没有及时重画标记」这件容易漏的事。
//
// 横向仍是「百分比 + 固定像素边距」：离正文左边 20px 这类相对量要保留，否则小旗
// 会随页面宽度一起变宽。页面尺寸量不到时（单测里的假 DOM）返回 null，调用方退回
// 像素值，行为与改版前一致。

function sizeOf(pageRect, axis) {
  const size = Number(pageRect && pageRect[axis])
  return size > 0 ? size : 0
}

/** 页内 x/y 像素 → 百分比字符串；量不到页面尺寸时返回 null。 */
export function pagePercent(value, pageRect, axis = 'height') {
  const size = sizeOf(pageRect, axis)
  if (!size) return null
  return (Number(value) / size * 100).toFixed(3) + '%'
}

/** 页内 x/y 像素 → `calc(百分比 ± 固定像素)`；用来保留「离正文 20px」这类边距。 */
export function pagePercentOffset(value, pageRect, offsetPx, axis = 'height') {
  const size = sizeOf(pageRect, axis)
  if (!size) return null
  const pct = (Number(value) / size * 100).toFixed(3)
  if (!offsetPx) return pct + '%'
  return `calc(${pct}% ${offsetPx > 0 ? '+' : '-'} ${Math.abs(offsetPx)}px)`
}

/** 同上，但左边/上边先夹一个最小像素（`max(2px, calc(…))`），页面变窄时不会跑出页外。 */
export function pagePercentClamp(value, pageRect, offsetPx, minPx, axis = 'height') {
  const inner = pagePercentOffset(value, pageRect, offsetPx, axis)
  if (!inner) return null
  return `max(${Math.round(minPx)}px, ${inner})`
}

/**
 * 给页边小旗写纵向位置：同时记下像素基线（供互斥避让用）和百分比（供缩放跟随）。
 * 宽度/高度仍是像素，所以小旗本身在缩放下保持可读大小。
 */
export function setFlagTop(element, value, pageRect) {
  const px = Number(value) || 0
  const pct = sizeOf(pageRect, 'height') ? (px / pageRect.height * 100) : null
  element.dataset.topPx = String(Math.round(px))
  if (pct === null) {
    delete element.dataset.topPct
    element.style.top = Math.round(px) + 'px'
    return
  }
  element.dataset.topPct = pct.toFixed(5)
  element.style.top = pct.toFixed(3) + '%'
}

/** 小旗横向位置：百分比 + 固定边距，并夹一个最小值（默认 2px，别跑出页外）。 */
export function setFlagLeft(element, value, pageRect, offsetPx, minPx = 2) {
  const css = pagePercentClamp(value, pageRect, offsetPx, minPx, 'width')
  if (css) element.style.left = css
  else element.style.left = Math.round(Math.max(minPx, Number(value) + offsetPx)) + 'px'
}

/**
 * 让小旗的横向连接线对准它要指的那一行（起点圆点/括号顶端/接读线）。
 * 默认小旗是"上沿对齐起点"，连接线在旗子垂直中点，会指向下面二三十像素处；
 * 这里按小旗实际高度把整块上移，让横线正好落在 startY 上。
 * 放不下/已经挪到行上方（is-above）时不动：那种形态没有横线。
 */
export function alignFlagConnector(wrap, startY, pageRect) {
  if (!wrap || !wrap.classList || typeof wrap.classList.contains !== 'function') return
  if (wrap.classList.contains('is-above')) return
  const height = Number(wrap.offsetHeight) || 0
  if (!height) return
  setFlagTop(wrap, Number(startY) - height / 2, pageRect)
}

/**
 * 页边小旗的摆放：优先"右端离竖线 14px"的正常摆法；页边太窄时依次退让，
 * 保证它不会横穿竖线，也不会因为太窄把一行字挤成竖排（2026-12-10 用户实报）。
 *
 * 三种摆法：
 *   ① normal：完整两行/三行内容，右端离竖线 14px；
 *   ② narrow：页边不够时改放一行短标签（narrowText），右端仍停在竖线左侧；
 *   ③ above ：窄到连窄旗都放不下一行，就把旗子挪到起点那一行的上方、不画横线，
 *             宽度同时限制在竖线左侧，避免压到上一条轨道。
 * 宽度小于约两三个字时再把 narrowText 截短，避免 1 字一行的竖排。
 */
export function placeAiFlag(wrap, flagEl, {
  pageRect, textLeft = 0, top = 0, railOffset = -32, sideOffset = -132,
  narrowText = '', narrowHtml = '', minWidth = 34,
} = {}) {
  const pageWidth = Number(pageRect && pageRect.width) || 0
  const pageHeight = Number(pageRect && pageRect.height) || 0
  const margin = Number(textLeft) || 0
  // 量不到页面尺寸（单测里的假 DOM）：退回旧的固定摆法
  if (!(pageWidth > 0 && pageHeight > 0)) {
    wrap.style.width = '86px'
    setFlagTop(wrap, top, pageRect)
    setFlagLeft(wrap, margin, pageRect, sideOffset)
    return
  }

  // 一行短标签大约需要的宽度（9px 字 + 左右内边距/边框，够放 4 个汉字）
  const ONE_LINE = 50
  let mode = 'normal'
  let flagWidth = 86
  let flagTop = Number(top) || 0
  let leftPx = margin + sideOffset   // normal：右端 = 正文左边 - 46px，离竖线 14px
  if (leftPx < 0) {
    const sideMax = Math.floor(margin + railOffset - 12 - 2)
    const aboveMax = Math.floor(Math.min(86, margin - 6, margin + railOffset - 4))
    if (sideMax >= ONE_LINE) {
      mode = 'narrow'
      flagWidth = Math.min(86, sideMax)
      leftPx = 2
    } else if (aboveMax >= ONE_LINE) {
      mode = 'above'
      flagWidth = Math.min(86, aboveMax)
      leftPx = 2
      flagTop = Number(top) - 34
    } else if (sideMax >= minWidth) {
      mode = 'narrow'
      flagWidth = Math.max(minWidth, sideMax)
      leftPx = 2
    } else {
      mode = 'above'
      flagWidth = Math.max(minWidth, aboveMax)
      leftPx = 2
      flagTop = Number(top) - 34
    }
  }

  const narrow = mode !== 'normal'
  wrap.classList.toggle('is-narrow', narrow)
  wrap.classList.toggle('is-above', mode === 'above')
  if (narrow && flagEl) {
    if (narrowHtml) flagEl.innerHTML = narrowHtml
    else if (narrowText) {
      const maxChars = Math.max(1, Math.floor((flagWidth - 14) / 9))
      flagEl.innerHTML = '<b>' + narrowText.slice(0, maxChars) + '</b>'
    }
  }
  wrap.style.width = flagWidth + 'px'
  setFlagTop(wrap, flagTop, pageRect)
  wrap.style.left = pagePercent(leftPx, pageRect, 'width') || Math.round(leftPx) + 'px'
}

/**
 * 某一页上，位于 y（页内坐标）上方最近一行文字的**底边**。
 *
 * 为什么需要它：结果块和「从这里开始读」那道线都是覆盖在页上的，如果只按固定像素
 * （比如"往上 40px"）去躲，碰上这本书的行距就会切在字中间——2026-12-08 实报的那张
 * 截图里，白条把上一行切掉了一半。按真实行边界对齐，才不管字体多大、行距多宽。
 */
export function lineBottomAbove(layer, y, pageRect) {
  if (!layer || !pageRect) return null
  let best = null
  for (const element of layer.querySelectorAll('span')) {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    const bottom = rect.bottom - pageRect.top
    if (bottom <= y - 1 && (best === null || bottom > best)) best = bottom
  }
  return best
}
