// 小红书 MAIN world 桥（xiaohongshu-page-state.js）的专辑读法：
// 页面状态 → 笔记列表（含签名 token）。结构靠不住，这里把 2026-12 实测路径钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../xiaohongshu-page-state.js', import.meta.url), 'utf8')
const BOARD_ID = '6b1eaf3a000000003101d969'
const NOTE_ID = '6b1eac7e000000001003ff98'

function run({ state, pathname = '/board/' + BOARD_ID }) {
  const posted = []
  const listeners = []
  const context = {
    location: { hostname: 'www.xiaohongshu.com', pathname, search: '', href: 'https://www.xiaohongshu.com' + pathname },
    document: { querySelector: () => null, title: 'coread - 小红书' },
    __INITIAL_STATE__: state,
    URLSearchParams,
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn) },
    postMessage: data => posted.push(data),
  }
  context.window = context
  vm.createContext(context)
  vm.runInContext(source, context)
  return { context, global: vm.runInContext('globalThis', context), listeners, posted }
}

function ask(harness, data) {
  const handler = harness.listeners[0]
  assert.ok(handler, '桥应该注册了 message 监听')
  // 页面里 event.source 是同一个 window；vm 里 window 是 context 的全局代理，不是外面这个对象
  handler({ source: harness.global, data: { __coreadXhs: 'coread-xhs-request', reqId: 'r1', ...data } })
  return harness.posted[0]?.data
}

test('专辑状态：读得到笔记列表和签名 token', () => {
  const notes = [{
    noteId: NOTE_ID,
    xsecToken: 'ABk33U1xEcuHrD56kl9eK5LAIXZJYQwPEnLBB6z6OmiSA=',
    type: 'normal',
    displayTitle: 'Agent 的三层效率模型',
    cover: { urlDefault: 'https://sns-webpic-qc.xhscdn.com/cover.jpg' },
  }]
  const state = {
    board: {
      // 真实页面里 boardFeedsMap 是 Vue 的 ref，数据在 value / _rawValue
      boardFeedsMap: { __v_isRef: true, value: { [BOARD_ID]: { notes, hasMore: false } } },
      boardDetails: { name: 'coread' },
    },
  }
  const harness = run({ state })
  const data = ask(harness, { kind: 'board', boardId: BOARD_ID })
  assert.equal(data.ok, true)
  assert.equal(data.boardId, BOARD_ID)
  assert.equal(data.title, 'coread')
  assert.equal(data.loading, false)
  assert.equal(data.hasMore, false)
  assert.equal(data.allNotesRecognized, true)
  // vm 里造的数组原型和外面不同，转成外层对象再比
  assert.deepEqual(JSON.parse(JSON.stringify(data.notes)), [{
    noteId: NOTE_ID,
    token: 'ABk33U1xEcuHrD56kl9eK5LAIXZJYQwPEnLBB6z6OmiSA=',
    type: 'normal',
    title: 'Agent 的三层效率模型',
    cover: 'https://sns-webpic-qc.xhscdn.com/cover.jpg',
  }])
})

test('笔记页：图文笔记返回描述文字和图片地址（图片里才是正文）', () => {
  const state = {
    note: {
      noteDetailMap: {
        [NOTE_ID]: {
          note: {
            noteId: NOTE_ID,
            type: 'normal',
            desc: '   ',
            title: '标题',
            imageList: [
              { urlDefault: 'https://sns-webpic-qc.xhscdn.com/a.webp' },
              { infoList: [{ imageScene: 'WB_DFT', url: 'https://sns-webpic-qc.xhscdn.com/b.webp' }] },
              // 同一张图的另一种尺寸：去重后不该多一条
              { urlPre: 'https://sns-webpic-qc.xhscdn.com/a.webp' },
            ],
          },
        },
      },
    },
  }
  const harness = run({ state, pathname: '/explore/' + NOTE_ID })
  const data = ask(harness, {})
  assert.equal(data.ok, true)
  assert.equal(data.kind, 'note')
  assert.equal(data.noteId, NOTE_ID)
  assert.equal(data.text, '')
  assert.deepEqual(JSON.parse(JSON.stringify(data.images)), [
    'https://sns-webpic-qc.xhscdn.com/a.webp',
    'https://sns-webpic-qc.xhscdn.com/b.webp',
  ])
})

test('专辑状态：结构变了不硬报错，返回空列表让隔离世界降级', () => {
  const harness = run({ state: { board: {} } })
  const data = ask(harness, { kind: 'board', boardId: BOARD_ID })
  assert.equal(data.ok, true)
  assert.equal(data.loading, true)
  assert.equal(data.notes.length, 0)
  assert.notEqual(data.hasMore, false)
  assert.equal(data.allNotesRecognized, false)
})
