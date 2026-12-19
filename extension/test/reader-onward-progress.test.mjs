import test from 'node:test'
import assert from 'node:assert/strict'
import { createOnwardProgress } from '../reader-onward-progress.js'

test('阅读器页边进度、结果卡默认收起、嵌入交还、删除取消与确认、换书隔离', async () => {
  class Element {
    children = []
    style = {}
    dataset = {}
    className = ''
    hidden = false
    classList = { toggle() {}, add() {}, remove() {} }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node) } }
    appendChild(node) { this.append(node) }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this) }
    setAttribute() {}
    get parentElement() { return this.parent }
    get firstChild() { return this.children[0] }
    get lastChild() { return this.children.at(-1) }
    getBoundingClientRect() { return { top: 0, left: 0 } }
  }
  const oldDocument = globalThis.document
  globalThis.document = { createElement: () => new Element(), listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) } }
  const body = new Element()
  const wraps = [new Element(), new Element()]
  const insets = [new Element(), new Element()]
  let book = 'rd_abc', jumped, marksChanged = 0, previewed = 'unset', allowDelete = false
  const additions = [], addAnchors = []
  const view = createOnwardProgress({
    container: body, getBookId: () => book, getPage: page => ({ wrap: wraps[page - 1],
      layer: { querySelectorAll: () => [{ getBoundingClientRect: () => ({ bottom: -12 }) }, { getBoundingClientRect: () => ({ bottom: 28 }) }] } }),
    resolveAnchor: a => ({ getClientRects: () => [
      { top: a.start, bottom: a.start + 10, left: a.left ?? 20, right: (a.left ?? 20) + (a.width ?? 100), width: a.width ?? 100, height: 10 },
      { top: a.start + 20, bottom: a.start + 30, left: a.left ?? 20, right: (a.left ?? 20) + (a.width ?? 80), width: a.width ?? 80, height: 10 },
    ], toString: () => '我国的房价和居民债务' }),
    onJump: anchor => { jumped = anchor },
    onMarksChanged: () => { marksChanged++; view.render() },
    onPreview: anchors => { previewed = anchors },
    mountResult: (el, anchor) => insets[anchor.page - 1].appendChild(el),
    onDelete: async () => allowDelete,
    onAddToConversation: async payload => {
      const { anchor, ...rest } = payload
      addAnchors.push(anchor); additions.push(rest)
    },
  })
  const at = page => ({ page, start: 10, end: 30 })
  const byClass = (root, cls) => {
    for (const el of root.children || []) {
      if (String(el.className).split(' ').includes(cls)) return el
      const found = byClass(el, cls)
      if (found) return found
    }
    return null
  }
  try {
    view.update({ bookId: book, updatedAt: 1, phase: 'reading', current: [at(1)], passed: [] })
    const chip = body.firstChild
    assert.equal(chip.className, 'rd-onward-status')
    assert.equal(byClass(chip, 'rd-onward-excerpt').textContent, '正在读 · 第 1 页')
    // 正文里不再有任何色块/竖线；进度只在页边，一根开口实线轨道 + 两个点。
    const rail = byClass(wraps[0], 'rd-ai-rail')
    assert.equal(rail.className, 'rd-ai-rail is-onward')
    assert.equal(rail.style.left, '2px')
    assert.equal(rail.style.top, '10px')
    assert.equal(rail.style.height, '30px')
    assert.equal(byClass(wraps[0], 'rd-ai-dot').className, 'rd-ai-dot')
    assert.equal(byClass(wraps[0], 'rd-ai-dot').style.left, '0px')
    const flag = byClass(wraps[0], 'rd-ai-flag')
    assert.equal(flag.className, 'rd-ai-flag is-static is-actionable')
    assert.equal(flag.children[0].textContent, 'AI 从这里读')
    assert.equal(flag.children[1].textContent, '第 1 页')
    // 2026-12-10 用户实报：结果入口原来只在范围末尾，得先滚到底才点得到。
    // 现在页边轨道任意一处、以及起点小旗都能当入口：还在读 → 跳到此刻读到的那一行。
    rail.onclick()
    assert.deepEqual(jumped, at(1), '点轨道 = 跳到正在读的位置')
    // 悬停轨道：让阅读器临时标出这条代读的精确范围；移开就撤
    rail.onmouseenter()
    assert.deepEqual(previewed, [at(1)])
    rail.onmouseleave()
    assert.equal(previewed, null)
    assert.equal(byClass(wraps[0], 'is-end').className, 'rd-ai-dot is-end')
    assert.equal(byClass(wraps[0], 'rd-ai-busy').textContent, '正在读')
    assert.equal(wraps[0].children.filter(el => String(el.className).includes('rd-reading-')).length, 0, '正文上不能再有旧的色块/线')
    assert.equal(byClass(chip, 'rd-onward-resume'), null, '结果卡不再有「接着读」按钮')
    assert.equal(byClass(chip, 'rd-onward-close'), null, '没有 × 关闭按钮')

    view.update({ bookId: book, updatedAt: 2, phase: 'reviewing', current: [at(1)], passed: [at(2)] })
    assert.equal(byClass(chip, 'rd-onward-excerpt').textContent, '正在回看 · 第 1 页')
    assert.equal(byClass(wraps[1], 'rd-ai-rail').className, 'rd-ai-rail is-onward')
    assert.equal(byClass(wraps[0], 'rd-ai-dot').style.top, '6px')

    // 定下范围后还要写那句交代（"最后的思考"）：这一步推来的 current 是空的，
    // 但页边上「正在读」的轨道不能跟着消失（2026-12-08 用户实报）。
    view.update({ bookId: book, updatedAt: 2.5, phase: 'summarizing', current: [], passed: [at(1)] })
    assert.ok(byClass(wraps[0], 'rd-ai-rail'), '思考中仍保留页边轨道')
    assert.equal(byClass(wraps[0], 'rd-ai-busy').textContent, '正在整理')
    assert.equal(byClass(chip, 'rd-onward-excerpt').textContent, '正在整理 · 第 1 页')

    // 读完之后：结果卡默认收起，页边只留小旗；小旗点开才把浮动卡叫出来。
    view.update({ bookId: book, updatedAt: 3, resultId: 9, phase: 'done', current: [], passed: [at(1)], resume: [at(2)], summary: '前情只有这一句。' })
    assert.equal(chip.hidden, true, '读完后不自动弹结果卡')
    assert.equal(byClass(chip, 'rd-onward-kind').textContent, 'AI 代读')
    assert.equal(byClass(chip, 'rd-onward-excerpt').textContent, '从「我国的房价和居民债务」', '结果标签要带这段开头的原文')
    // 起点小旗也能直接打开结果：人在范围开头时不必先滚到末尾去找结果入口。
    const startFlag = byClass(wraps[0], 'rd-ai-flag')
    assert.equal(startFlag.className, 'rd-ai-flag is-static is-actionable')
    startFlag.onclick()
    assert.equal(chip.hidden, false, '点起点小旗也能打开结果')
    const handoffLine = byClass(wraps[1], 'rd-ai-handoff')
    assert.equal(handoffLine.className, 'rd-ai-handoff')
    assert.equal(handoffLine.style.height, '1px', '接读位置是一道分隔线，不是一个色块')
    assert.equal(handoffLine.children[0].textContent, '从这里接着读 · 我国的房价和居民债务', '接读标签带上这条代读最前面的原文')
    const resultFlag = byClass(wraps[1], 'rd-ai-flag')
    assert.equal(resultFlag.className, 'rd-ai-flag is-result')
    assert.equal(resultFlag.children[1].textContent, '从「我国的房价和居民债务」', '结果小旗也带原文摘录，认得出是哪一段')
    resultFlag.onclick()
    assert.equal(chip.hidden, false, '点小旗才出现结果卡')
    assert.equal(chip.parentElement, body, '结果卡浮在右下角，不再塞进书页')
    const handoff = byClass(chip, 'rd-onward-summary')
    const removeBtn = byClass(chip, 'rd-onward-delete')
    const toggle = byClass(chip, 'rd-onward-toggle')
    const addBtn = byClass(chip, 'rd-onward-add')
    assert.equal(handoff.textContent, '前情只有这一句。')
    assert.equal(handoff.hidden, true, '默认收起，不显示摘要')
    assert.equal(addBtn.hidden, true, '收起态只留一行标签，动作等展开后再给')
    assert.equal(removeBtn.hidden, true, '收起态不显示删除')
    assert.equal(byClass(chip, 'rd-onward-close'), null, '结果卡不再有 × 关闭按钮')
    assert.equal(toggle.textContent, '展开')
    toggle.onclick()
    assert.equal(handoff.hidden, false, '点开后显示摘要')
    assert.equal(addBtn.hidden, false, '展开后有「添加到对话」')
    assert.equal(removeBtn.hidden, false, '点开后仍显示删除')
    assert.equal(toggle.textContent, '收起')
    // 交代里也能「添加到对话」：选中哪句就加哪句，没选中就整段加（2026-12-08 用户定）。
    const oldWindow = globalThis.window
    try {
      const fakeRange = () => ({ selectNodeContents() {}, setEnd(node, offset) { this.offset = offset }, toString() { return 'x'.repeat(this.offset || 0) } })
      handoff.contains = () => true
      handoff.isConnected = true
      handoff.ownerDocument = { createRange: fakeRange }
      globalThis.window = { getSelection: () => ({ isCollapsed: false, rangeCount: 1,
        getRangeAt: () => ({ startContainer: handoff, endContainer: handoff, startOffset: 2, endOffset: 4, cloneRange() { return this } }) }) }
      globalThis.document.listeners.selectionchange?.forEach(fn => fn())
      const floatAdd = byClass(body, 'rd-onward-selection-add')
      assert.ok(floatAdd, '选中结果卡里的文字后出现浮动「添加到对话」')
      assert.equal(floatAdd.hidden, false)
      await addBtn.onclick()
      assert.deepEqual(additions[0], { messageId: 9, sourceText: '前情只有这一句。', text: '只有', startOffset: 2, endOffset: 4 }, '有选区时只加选中那句')
      assert.equal(addBtn.textContent, '已加入对话')
      // 选区旁那颗浮动按钮走的是同一个添加动作；成功一次后不应再留一颗重复的按钮。
      globalThis.document.listeners.selectionchange?.forEach(fn => fn())
      const floatAgain = byClass(body, 'rd-onward-selection-add')
      assert.equal(floatAgain.hidden, false)
      await floatAgain.onclick()
      assert.deepEqual(additions[1], { messageId: 9, sourceText: '前情只有这一句。', text: '只有', startOffset: 2, endOffset: 4 })
      assert.equal(floatAgain.hidden, true, '加入后收起浮动按钮')
      globalThis.window = { getSelection: () => ({ isCollapsed: true }) }
      await addBtn.onclick()
      assert.deepEqual(additions[2], { messageId: 9, sourceText: '前情只有这一句。', text: '前情只有这一句。', startOffset: 0, endOffset: 8 })
    } finally { globalThis.window = oldWindow }
    // 点卡片外面：只收起来，不整张关掉；结果标签和页边小旗都还在。
    globalThis.document.listeners.pointerdown?.forEach(fn => fn({ target: body }))
    assert.equal(handoff.hidden, true, '点外面后摘要收起')
    assert.equal(addBtn.hidden, true, '点外面后动作也收起')
    assert.equal(chip.hidden, false, '结果标签仍在，只是收起成一行')
    assert.ok(byClass(wraps[1], 'rd-ai-flag'), '结果标签还在时页边小旗也还在')
    // 再展开，验证删除的取消/确认。
    toggle.onclick()
    await removeBtn.onclick()
    assert.equal(chip.hidden, false, '取消删除必须保留结果')
    allowDelete = true
    await removeBtn.onclick()
    assert.equal(chip.hidden, true, '确认删除后移除结果')
    // 起点在行中：接读虚线通栏，标签对准起点那个字。
    view.update({ bookId: book, updatedAt: 6, resultId: 9, phase: 'done',
      passed: [{ page: 1, start: 10, end: 30, width: 300 }],
      resume: [{ page: 1, start: 50, end: 70, left: 60, width: 60 }], summary: '再来一条。' })
    const mid = byClass(wraps[0], 'rd-ai-handoff')
    assert.equal(mid.style.left, '20px', '虚线从这一栏的左边界起，不从半空开始')
    assert.equal(mid.style.width, '300px', '虚线通栏')
    assert.equal(mid.children[0].style.left, '40px', '标签对准行中的起点')
    // 停止/中断不再留一张常驻的「已停止」卡（2026-12-09 用户实报）。
    view.update({ bookId: book, updatedAt: 7, phase: 'stopped', current: [], passed: [at(1)] })
    assert.equal(chip.hidden, true, '停止后不显示状态卡')
    // 历史结果：从旧范围的页边小旗打开那一条的卡。此时页边标记由阅读器的
    // renderOnwardHistory 统一画，这里只给卡，不能再自己画一条轨道（会重叠）。
    const saved = { id: 77, createdAt: Date.now(), runId: 'run-saved', content: '更早的一条交代。',
      anchors: [at(1)], resume: [at(2)] }
    view.openSaved(saved)
    assert.equal(marksChanged, 1, '打开历史结果时让阅读器重画页边标记')
    assert.equal(chip.hidden, false, '历史结果卡可见')
    assert.equal(byClass(chip, 'rd-onward-summary').textContent, '更早的一条交代。')
    assert.equal(view.marksResultId(), null, '静默打开的卡不接管页边标记')
    assert.equal(byClass(wraps[0], 'rd-ai-rail'), null, '历史卡不会自己再画一条轨道')
    const savedHandoff = byClass(wraps[1], 'rd-ai-handoff')
    assert.ok(savedHandoff, '滚动切到历史结果后，「从这里接着读」的分隔线仍要保留')
    assert.equal(savedHandoff.children[0].textContent, '从这里接着读 · 我国的房价和居民债务')
    assert.equal(byClass(wraps[1], 'rd-ai-rail'), null, '只补分隔线，不重复画历史轨道')
    assert.equal(marksChanged, 1, '没有关闭按钮，打开历史卡后页边标记保持由阅读器统一画')
    book = 'rd_other'
    view.render()
    assert.equal(chip.hidden, true)
    assert.equal(wraps[0].children.length, 0)
    assert.equal(wraps[1].children.length, 0)
  } finally {
    view.reset()
    globalThis.document = oldDocument
  }
})

test('接读文字标签在行距紧时改放页边空白，既不盖正文也不消失', () => {
  class Element {
    children = []; style = {}; dataset = {}; className = ''; hidden = false; textContent = ''
    classList = { toggle() {}, add() {}, remove() {} }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node) } }
    appendChild(node) { this.append(node) }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this) }
    setAttribute() {}
    get parentElement() { return this.parent }
    get firstChild() { return this.children[0] }
    getBoundingClientRect() { return { top: 0, left: 0, width: this.width || 600, height: 800 } }
  }
  const oldDocument = globalThis.document
  globalThis.document = { createElement: () => new Element(), addEventListener() {} }
  const wraps = [new Element(), new Element()]
  wraps[1].width = 330
  const layer = bottom => ({ querySelectorAll: () => [{ getBoundingClientRect: () => ({ bottom, width: 300, height: 20 }) }] })
  const layers = [layer(80), layer(92)]
  const byClass = (root, cls) => {
    for (const el of root.children || []) {
      if (String(el.className).split(' ').includes(cls)) return el
      const found = byClass(el, cls)
      if (found) return found
    }
    return null
  }
  const view = createOnwardProgress({
    container: new Element(), getBookId: () => 'book',
    getPage: page => ({ wrap: wraps[page - 1], layer: layers[page - 1] }),
    resolveAnchor: anchor => ({ getClientRects: () => [{ top: anchor.start, bottom: anchor.start + 20, left: 20, right: 320, width: 300, height: 20 }], toString: () => '主流的新古典经济学' }),
  })
  try {
    const at = page => ({ page, start: 100, end: 120, left: 20, width: 300 })
    view.update({ bookId: 'book', updatedAt: 1, resultId: 5, phase: 'done', current: [], passed: [at(1)], resume: [at(1), at(2)], summary: '交代。' })
    const roomy = byClass(wraps[0], 'rd-ai-handoff')
    const tight = byClass(wraps[1], 'rd-ai-handoff')
    assert.ok(roomy && tight, '两处接读位置都保留分隔线')
    assert.equal(roomy.children[0].hidden, false, '上下空白 20px 足够放下 18px 高的标签')
    assert.match(roomy.children[0].textContent, /^从这里接着读 · /, '空白足够时保留完整标签和摘录')
    assert.equal(tight.children[0].hidden, false, '行间只剩 8px 时标签仍然保留，不能直接消失')
    assert.equal(tight.children[0].textContent, '从这里接着读 · 主流的新古典经济学', '页边模式仍保留完整句子和摘录，不能删字')
    assert.equal(tight.children[0].style.writingMode, 'vertical-rl', '页边横向也放不下时竖排在页边空白')
    assert.ok(parseFloat(tight.children[0].style.left) >= parseFloat(tight.style.width), '短标签移到正文栏右侧的页边空白，不盖正文')
  } finally {
    view.reset()
    globalThis.document = oldDocument
  }
})
