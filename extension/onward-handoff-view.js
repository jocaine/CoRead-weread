import { sourceReferenceCopy } from './reading-source-preview.js'
import { placeSourcePopover } from './source-popover-position.js'
import { validOnwardHandoff } from './onward-handoff-model.js'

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
  const later = () => { clearTimeout(timer); timer = setTimeout(hide, 160) }
  const show = (anchor, part) => {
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

      line.append(mark); tip.append(line)
    }
    tip.hidden = false
    if (tip.showPopover) tip.showPopover()
    if (!placeSourcePopover(tip, [anchor])) hide()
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
  listen(doc, 'keydown', e => { if (e.key === 'Escape' && !tip.hidden) { e.stopImmediatePropagation(); hide() } }, { capture: true })
  listen(doc, 'pointerdown', e => { if (!e.composedPath().includes(tip) && !e.composedPath().includes(active)) hide() }, { capture: true })
  listen(doc, 'scroll', e => { if (!tip.contains(e.target)) hide() }, { capture: true })
  listen(doc.defaultView, 'resize', hide)
  return () => { hide(); abort.abort(); tip.remove(); style.remove(); help.remove() }
}

// 网页的隔离结果卡与 PDF 阅读器共用角色、间距和交互态；不用页面的默认按钮外观。
const referenceStyles = `
.onward-source-mark, .onward-source-preview, .onward-source-help {
  --ref-band: rgba(230, 196, 72, .26);
  --ref-band-active: rgba(230, 196, 72, .38);
  --ref-ink: var(--co-text-1, var(--rd-fg, #222));
  --ref-muted: var(--co-text-3, #6e6e73);
  --ref-focus: var(--co-focus, #0a7d43);
  --ref-surface: rgba(255, 253, 248, .96);
  --ref-border: rgba(0, 0, 0, .10);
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
  box-sizing: border-box; width: min(420px, calc(100vw - 24px));
  max-height: min(360px, calc(100vh - 24px));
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
  .onward-source-preview { background: #fffdf8; backdrop-filter: none; -webkit-backdrop-filter: none; }
}
@media (prefers-reduced-motion: reduce) { .onward-source-mark { transition: none; } }
`
