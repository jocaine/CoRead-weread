import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')

function declaration(name) {
  const start = source.indexOf('function ' + name + '(')
  const end = source.indexOf('\n}', start) + 2
  assert.ok(start >= 0 && end > start, '找不到声明：' + name)
  return source.slice(start, end)
}

function setup(currentBook) {
  const context = vm.createContext({
    RECENT_ANNS: [],
    effectiveBook: () => currentBook || null,
  })
  for (const name of ['baseBookId', 'titleMatches', 'findRefNum', 'refDisplayBookTitle']) {
    vm.runInContext(declaration(name), context)
  }
  return context
}

test('引用序号：书名对不上时按 bookId + 原文仍能认出同一条引用', () => {
  const c = setup()
  c.RECENT_ANNS.push(
    { bookId: 'rd_aaaaaaaaaaaa', bookTitle: '置身事内 完整书名', selectedText: '有一对年轻情侣，', refNum: 7 },
    { bookId: 'rd_bbbbbbbbbbbb', bookTitle: '另一本书', selectedText: '这是另一段的文字', refNum: 8 },
  )
  // 气泡里存的是短文件名、引用表里是完整书名 —— 仍然要找到 #7
  assert.equal(c.findRefNum('置身事内.pdf', '', '有一对年轻情侣，', 'rd_aaaaaaaaaaaa'), 7)
  // 同文但在别的书里，不能串到别条引用上
  assert.equal(c.findRefNum('置身事内.pdf', '', '有一对年轻情侣，', 'rd_bbbbbbbbbbbb'), '')
  // 没有 bookId 的老数据仍按书名认
  assert.equal(c.findRefNum('置身事内 完整书名', '', '有一对年轻情侣，'), 7)
  // 前缀兜底的旧行为
  assert.equal(c.findRefNum('置身事内 完整书名', '', '有一对年轻情侣'), 7)
})

test('引用气泡书名：当前书有完整书名时优先显示完整书名（旧消息重开也生效）', () => {
  const full = '置身事内 中国政府与经济发展【完整书名】'
  const c = setup({ base: 'rd_aaaaaaaaaaaa', bookTitle: full })
  assert.equal(c.refDisplayBookTitle({ bookId: 'rd_aaaaaaaaaaaa', bookTitle: '置身事内.pdf' }), full)
  assert.equal(c.refDisplayBookTitle({ bookId: 'rd_bbbbbbbbbbbb', bookTitle: '另一本书' }), '另一本书')
})

test('引用气泡不再输出 #? 占位；提交时把序号一并带入等待队列', () => {
  assert.doesNotMatch(source, /#\$\{num \|\| '\?'\}/)
  assert.match(source, /ref\.refNum \|\| findRefNum\(ref\.bookTitle, ref\.chapter, ref\.selectedText, ref\.bookId\)/)
  assert.match(source, /refNum: selectedAnn\.refNum/)
  assert.match(source, /refDisplayBookTitle\(ref\)/)
  // 实时回复用服务端 replyRef 时，也要把队列里记下的序号带过去
  assert.match(source, /replyRef\.refNum = queuedRef\.refNum/)
})
