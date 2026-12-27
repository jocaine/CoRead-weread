/**
 * 「删除代读结果」的唯一确认框。
 *
 * 三个地方长出了同一种删除（PDF 阅读器里的自主代读、固定选段代读的结果页、
 * 侧栏里的阅读台），文案与手感必须一致，所以只留这一处实现。
 *
 * 不用原生 confirm()：扩展页里它被 Chrome 压制（恒返回假），侧栏早就因此踩过坑。
 */
const STYLE_ID = 'rd-delete-style'

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `dialog[data-rd-delete]::backdrop{background:rgba(15,23,32,.28)}
dialog[data-rd-delete] button:focus-visible{outline:2px solid var(--rd-accent,#0a7d43);outline-offset:2px}`
  document.head.appendChild(style)
}

export function confirmReadingDelete({ title: dialogTitle = '删除代读结果？', message: dialogMessage = '删除后无法恢复，原文本身不受影响。' } = {}) {
  return new Promise(resolve => {
    ensureStyle()
    const dialog = document.createElement('dialog')
    dialog.setAttribute('data-rd-delete', '')
    dialog.setAttribute('aria-labelledby', 'rd-delete-title')
    Object.assign(dialog.style, {
      border: '1px solid var(--rd-line,#dbe2ea)', borderRadius: '12px', padding: '24px',
      width: 'min(340px, calc(100vw - 48px))', boxSizing: 'border-box',
      background: 'var(--rd-card,#ffffff)', color: 'var(--rd-fg,#23262b)', font: '13px/1.7 sans-serif',
      boxShadow: '0 6px 24px rgba(0,0,0,.16)',
    })
    const title = document.createElement('strong')
    title.id = 'rd-delete-title'
    Object.assign(title.style, { display: 'block', fontSize: '15px', fontWeight: '600' })
    title.textContent = dialogTitle
    const message = document.createElement('p')
    Object.assign(message.style, { margin: '8px 0 0', fontSize: '12px', lineHeight: '1.7', color: 'var(--rd-muted,#6b7280)' })
    // 中性说法：这个确认框同时服务书页代读、PDF 代读和视频代读（2026-12 文案体检：
    // 原先写"原书正文不受影响"，视频代读时"原书"没有所指）。
    message.textContent = dialogMessage
    const actions = document.createElement('div')
    Object.assign(actions.style, { display: 'flex', gap: '12px', justifyContent: 'flex-end', marginTop: '20px' })
    const cancel = document.createElement('button')
    cancel.textContent = '取消'
    const remove = document.createElement('button')
    remove.textContent = '删除'
    Object.assign(cancel.style, {
      font: 'inherit', fontSize: '12px', padding: '6px 16px', borderRadius: '8px', cursor: 'pointer',
      border: '1px solid var(--rd-line,#d0d0d0)', background: 'var(--rd-card,#ffffff)', color: 'var(--rd-fg,#23262b)',
    })
    Object.assign(remove.style, {
      font: 'inherit', fontSize: '12px', fontWeight: '600', padding: '6px 16px', borderRadius: '8px', cursor: 'pointer',
      border: '1px solid var(--rd-line,#e8cdc7)', background: 'var(--rd-card,#ffffff)', color: 'var(--rd-danger,#a33d32)',
    })
    const syncAppearance = () => window.CoReadReaderAppearance?.applyTo(dialog)
    const finish = value => {
      window.removeEventListener('coread-appearance-change', syncAppearance)
      dialog.close()
      dialog.remove()
      resolve(value)
    }
    cancel.onclick = () => finish(false)
    remove.onclick = () => finish(true)
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false) })
    actions.append(cancel, remove)
    dialog.append(title, message, actions)
    syncAppearance()
    window.addEventListener('coread-appearance-change', syncAppearance)
    document.body.appendChild(dialog)
    dialog.showModal()
    cancel.focus()
  })
}
