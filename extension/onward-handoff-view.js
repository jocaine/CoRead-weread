import { sourceReferenceCopy } from './reading-source-preview.js'
import { placeSourcePopover, revealSourceHighlight } from './shared/source-popover-position.js'
import { validOnwardHandoff } from './shared/onward-handoff-model.js'

const sourcePreviewFor = new WeakMap()

function selectedRangeIn(container, root, doc) {
  const selection = root?.getSelection?.() || doc?.getSelection?.()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null
  const range = selection.getRangeAt(0)
  return container.contains(range.startContainer) && container.contains(range.endContainer) ? range : null
}

/** 读取交还浮层里被选中的书中原文，并返回它在保存原文片段里的位置。 */
export function selectionWithinOnwardSource(element) {
  const tip = sourcePreviewFor.get(element)
  if (!tip || tip.hidden) return null
  const doc = element.ownerDocument
  const root = element.getRootNode()
  const range = selectedRangeIn(tip, root, doc)
  if (!range) return null
  const asElement = node => node?.nodeType === 1 ? node : node?.parentElement
  const startMark = asElement(range.startContainer)?.closest?.('mark[data-source-unit-id]')
  const endMark = asElement(range.endContainer)?.closest?.('mark[data-source-unit-id]')
  if (!startMark || startMark !== endMark) return { invalid: true }
  try {
    const offsetOf = (node, offset) => {
      const head = doc.createRange()
      head.selectNodeContents(startMark)
      head.setEnd(node, offset)
      return head.toString().length
    }
    const start = offsetOf(range.startContainer, range.startOffset)
    const end = offsetOf(range.endContainer, range.endOffset)
    const sourceText = String(startMark.textContent || '')
    const raw = sourceText.slice(start, end)
    const lead = raw.length - raw.trimStart().length
    const text = raw.trim()
    if (!text) return { invalid: true }
    return {
      text, sourceText, startOffset: start + lead, endOffset: start + lead + text.length,
      sourceUnitId: Number(startMark.dataset.sourceUnitId), sourceFormat: 'onward-source-v1',
    }
  } catch { return { invalid: true } }
}

// PDF 与网页书籍共用的交代映射显示；只包文字，不增删字符，划选备注的位置保持一致。
export function renderOnwardHandoff(element, content, value) {
  element.textContent = content
  const handoff = validOnwardHandoff(value, content)
  if (!handoff) return () => {}
  const doc = element.ownerDocument
  const root = element.getRootNode()
  const help = doc.createElement('div')
  help.className = 'onward-source-help'
  const swatch = doc.createElement('span'); swatch.className = 'onward-source-swatch'; swatch.setAttribute('aria-hidden', 'true')
  help.append(swatch, doc.createTextNode(sourceReferenceCopy({ handoff: true }).help))
  const hasReferences = handoff.parts.some(part => part.sourceIds.length)
  if (hasReferences) element.before(help)
  const tip = doc.createElement('div')
  tip.setAttribute('role', 'dialog'); tip.setAttribute('aria-label', '对应原文')
  tip.setAttribute('popover', 'manual')
  tip.className = 'onward-source-preview'
  tip.style.cssText = 'position:fixed;inset:auto;margin:0;z-index:2147483647'
  tip.hidden = true
  ;(root.nodeType === 11 ? root : doc.body).append(tip)
  sourcePreviewFor.set(element, tip)
  const abort = new AbortController()
  const listen = (target, type, fn, options = {}) => target.addEventListener(type, fn, { ...options, signal: abort.signal })
  const style = doc.createElement('style')
  style.textContent = referenceStyles
  ;(root.nodeType === 11 ? root : doc.head).append(style)
  let timer, active
  const hide = () => {
    clearTimeout(timer)
    if (tip.matches(':popover-open')) tip.hidePopover()
    active?.classList.remove('is-source-active')
    tip.hidden = true; active = null
  }
  const later = () => {
    clearTimeout(timer)
    // 选了原文后，允许读者把鼠标移到卡片上的「添加到对话」按钮。
    if (selectedRangeIn(tip, root, doc)) return
    timer = setTimeout(hide, 160)
  }
  const show = (anchor, part) => {
    // 正在交代里划选文字时，鼠标扫过带原文的句子不能弹出原文浮层：
    // 浮层会盖住选区，读者就点不到“添加到对话”了（2026-12-15 用户实报）。
    if (selectedRangeIn(element, root, doc) || selectedRangeIn(tip, root, doc)) return
    clearTimeout(timer)
    if (active === anchor && !tip.hidden) return
    hide(); active = anchor
    active.classList.add('is-source-active')
    tip.replaceChildren()
    const label = doc.createElement('div')
    const copy = sourceReferenceCopy({ handoff: true, preview: part.kind === 'preview' })
    label.textContent = copy.title
    label.className = 'onward-source-title'
    const explanation = doc.createElement('div'); explanation.className = 'onward-source-explanation'; explanation.textContent = copy.detail
    tip.append(label, explanation)
    for (const id of part.sourceIds) {
      const unit = handoff.units.find(u => u.id === id)
      const line = doc.createElement('p'); line.className = 'onward-source-copy'
      const mark = doc.createElement('mark'); mark.textContent = unit.text
      mark.dataset.sourceUnitId = String(unit.id)

      line.append(mark); tip.append(line)
    }
    tip.hidden = false
    if (tip.showPopover) tip.showPopover()
    // 卡片上的动作按钮不能被原文浮窗压住：浮窗选位时把「添加到对话」「删除」让开，
    // 否则鼠标从标黄句移向按钮时会落进浮窗里，按钮点不到（2026-12-17 用户实报）。
    const card = element.closest?.('.rd-onward-status, section') || element.parentElement
    const avoid = [...(card?.querySelectorAll?.('.rd-onward-add, .rd-onward-delete') || [])]
      .filter(button => !button.hidden)
      .map(button => button.getBoundingClientRect())
      .filter(rect => rect.width > 0 && rect.height > 0)
    if (!placeSourcePopover(tip, [anchor], { avoid, placement: 'left' })) hide()
    else revealSourceHighlight(tip)
  }
  element.replaceChildren()
  for (const part of handoff.parts) {
    const text = content.slice(part.start, part.end)
    if (!part.sourceIds.length) { element.append(doc.createTextNode(text)); continue }
    const span = doc.createElement('span')
    span.textContent = text; span.tabIndex = 0
    span.className = 'onward-source-mark'

    span.setAttribute('role', 'button'); span.setAttribute('aria-label', '查看这句话对应的原文'); span.setAttribute('aria-haspopup', 'dialog')
    listen(span, 'pointerenter', () => show(span, part)); listen(span, 'pointerleave', later)
    listen(span, 'focus', () => show(span, part)); listen(span, 'blur', later)
    listen(span, 'click', () => { if (!String(doc.getSelection() || '').trim()) show(span, part) })
    listen(span, 'keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(span, part) } })
    element.append(span)
  }
  listen(tip, 'pointerenter', () => clearTimeout(timer)); listen(tip, 'pointerleave', later)
  // 已经在网页原文浮层里选字时保留浮层；选的是结果卡（element）里的文字时立刻收起，
  // 后面的悬停也不会再弹出来。
  listen(doc, 'selectionchange', () => { if (selectedRangeIn(element, root, doc)) hide() })
  listen(doc, 'keydown', e => { if (e.key === 'Escape' && !tip.hidden) { e.stopImmediatePropagation(); hide() } }, { capture: true })
  listen(doc, 'pointerdown', e => {
    const path = e.composedPath()
    const adding = path.some(node => node?.classList?.contains?.('rd-onward-add'))
    if (!path.includes(tip) && !path.includes(active) && !(adding && selectedRangeIn(tip, root, doc))) hide()
  }, { capture: true })
  listen(doc, 'scroll', e => { if (!tip.contains(e.target)) hide() }, { capture: true })
  listen(doc.defaultView, 'resize', hide)
  return () => { hide(); abort.abort(); sourcePreviewFor.delete(element); tip.remove(); style.remove(); help.remove() }
}

// 网页的隔离结果卡与 PDF 阅读器共用角色、间距和交互态；不用页面的默认按钮外观。
const referenceStyles = `
.onward-source-mark, .onward-source-preview, .onward-source-help {
  --ref-band: rgba(230, 196, 72, .26);
  --ref-band-active: rgba(230, 196, 72, .38);
  --ref-ink: var(--co-text-1, var(--rd-fg, #222));
  --ref-muted: var(--co-text-3, var(--rd-muted, #6e6e73));
  --ref-focus: var(--co-focus, var(--rd-accent, #0a7d43));
  --ref-surface: var(--rd-card, rgba(255, 253, 248, .96));
  --ref-border: var(--rd-line, rgba(0, 0, 0, .10));
  --ref-shadow: 0 6px 24px rgba(0, 0, 0, .16);
}
.onward-source-mark {
  background: linear-gradient(transparent 48%, var(--ref-band) 48%, var(--ref-band) 94%, transparent 94%);
  border-radius: 4px; cursor: help;
  box-decoration-break: clone; -webkit-box-decoration-break: clone;
  transition: background-color 120ms ease-out;
}
.onward-source-mark.is-source-active, .onward-source-mark:active { background: var(--ref-band-active); }
.onward-source-mark:focus-visible { outline: 2px solid var(--ref-focus); outline-offset: 2px; }
.onward-source-preview {
  box-sizing: border-box; width: min(560px, calc(100vw - 24px));
  max-height: min(480px, calc(100vh - 24px));
  padding: 16px; overflow: auto; overscroll-behavior: contain;
  border: 1px solid var(--ref-border); border-radius: 12px;
  background: var(--ref-surface); color: var(--ref-ink);
  backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
  box-shadow: var(--ref-shadow); font: 14px/1.8 system-ui, sans-serif;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.onward-source-preview[hidden] { display: none; }
.onward-source-help { display: flex; align-items: baseline; gap: 6px; flex-basis: 100%; order: 5;
  margin: 0 0 8px; color: var(--ref-muted); font: 12px/1.6 system-ui, sans-serif; }
.onward-source-swatch { display: inline-block; flex: 0 0 16px; height: 8px; border-radius: 4px; background: var(--ref-band); }
.rd-onward-status.is-collapsed > .onward-source-help { display: none; }
.onward-source-title { font-size: 13px; font-weight: 600; line-height: 1.6; color: var(--ref-ink); margin-bottom: 4px; }
.onward-source-explanation { font-size: 12px; line-height: 1.6; color: var(--ref-muted); margin-bottom: 12px; }
.onward-source-copy { margin: 0 0 8px; }
.onward-source-copy:last-child { margin-bottom: 0; }
.onward-source-preview mark { background: var(--ref-band-active); color: inherit; border-radius: 4px; }
@media (prefers-reduced-transparency: reduce) {
  .onward-source-preview { background: var(--rd-card, #fffdf8); backdrop-filter: none; -webkit-backdrop-filter: none; }
}
@media (prefers-reduced-motion: reduce) { .onward-source-mark { transition: none; } }
`
