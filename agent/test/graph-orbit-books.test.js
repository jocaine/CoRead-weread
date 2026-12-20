#!/usr/bin/env node
/**
 * 星系分组的回归测试（2026-12）：同一本书的多种 book 写法必须落进同一个星系。
 *
 * 用户报：《置身事内》的节点被放到了三个星系里。实测图谱里同一本书有三种写法：
 *   ① 微读元数据长标题「置身事内 中国政府与经济发展【…】」；
 *   ② 本地 PDF 完整文件名「…【…】 -- 兰小欢 -- 上海人民出版社 -- <hash> -- Anna’s Archive.pdf」；
 *   ③ PDF 回退文件名「置身事内.pdf」。
 * 根因：节点里存的是可变的书名快照，没有存书的稳定身份（bookId）。修法：节点固化时把
 * bookId 写进 discussions[]；graphScene 按 bookId 归组，老节点没有 bookId 才按书名兜底。
 *
 * 跑法：node --test agent/test/graph-orbit-books.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const LONG = '置身事内 中国政府与经济发展【复旦经院“毕业课”解读经济生活背后的政府角色。罗永浩、刘格菘、张军、周黎安、王烁联袂推荐】'
const FILENAME = LONG + ' -- 兰小欢 -- 上海人民出版社 -- 1bbf227e5c7b9621d4474c412fc3d82f -- Anna’s Archive.pdf'

function loadOrbit() {
  const sandbox = {
    console, setTimeout, clearTimeout, Date, Math,
    document: { createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }) },
    addEventListener() {},
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  for (const file of ['graph-view.js', 'graph-orbit.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension', file), 'utf8'), sandbox, { filename: file })
  }
  return sandbox
}

const node = (id, book, bookId = '') => ({ id, point: id, discussions: [{ book, bookId, chapter: '', question: id, excerpts: [] }] })

test('graphScene：同一本书的三种写法只生成一个星系（《置身事内》曾裂成三个）', () => {
  const sandbox = loadOrbit()
  const { graphScene } = sandbox.CoReadGraphView
  assert.equal(typeof graphScene, 'function', 'graph-orbit.js 应导出 graphScene 供测试')
  const graph = {
    nodes: [
      node('a', FILENAME),
      node('b', LONG),
      node('c', '置身事内.pdf'),
      node('d', '列宁：怎么办？'),
      node('e', '列宁：国家与革命'),
      node('f', ''),
    ],
    edges: [],
  }
  const scene = graphScene(graph, null)
  const named = scene.books.filter((b) => b.name)
  assert.equal(scene.books.filter((b) => b.name === '置身事内').length, 1, '只该有一个《置身事内》星系')
  const target = named.find((b) => b.name === '置身事内')
  assert.deepEqual([...target.nodes.map((n) => n[4])].sort(), ['a', 'b', 'c'], '三份写法的节点都进同一个星系')
  assert.equal(target.nodes.every((n) => n[3][0][0] === '置身事内'), true, '详情里的书名也归一')
  // 别的书不受影响：两本不同的列宁著作各自一个星系
  assert.equal(named.some((b) => b.name === '列宁：怎么办？'), true)
  assert.equal(named.some((b) => b.name === '列宁：国家与革命'), true)
  // 无书名的节点进「未归书」组（name 为空）
  assert.equal(scene.books.find((b) => b.name === '').nodes.length, 1)
  assert.equal(named.length, 3, '整张图 3 本有名字的书 + 1 个未归书组')
})

test('graphScene：同一 bookId 改名不裂星系；不同 bookId 同名不误并；老节点按书名并进书号组', () => {
  const sandbox = loadOrbit()
  const { graphScene } = sandbox.CoReadGraphView
  const graph = {
    nodes: [
      node('a', FILENAME, 'rd_dfa'),
      node('b', LONG, 'rd_dfa'),
      node('c', '置身事内.pdf'),                    // 老节点：没有 bookId → 按书名并进 rd_dfa 组
      node('d', '完全不同的旧文件名', 'rd_dfa'),      // 同一书号、书名完全不同 → 仍是同一本
      node('e', '同名书', 'rd_aaa'),
      node('f', '同名书', 'rd_bbb'),
    ],
    edges: [],
  }
  const scene = graphScene(graph, null)
  const byKey = new Map(scene.books.map((b) => [b.key, b]))
  assert.ok(byKey.has('id:rd_dfa'), '有 bookId 的组用 id: 作为稳定键')
  assert.deepEqual([...byKey.get('id:rd_dfa').nodes.map((n) => n[4])].sort(), ['a', 'b', 'c', 'd'], '改名节点与老节点都归到同一个书号组')
  assert.equal(byKey.get('id:rd_aaa').nodes.length, 1)
  assert.equal(byKey.get('id:rd_bbb').nodes.length, 1)
  assert.notEqual(byKey.get('id:rd_aaa'), byKey.get('id:rd_bbb'), '书号不同的同名书必须是两个星系')
  assert.equal(scene.books.length, 3, '只有 rd_dfa / rd_aaa / rd_bbb 三个星系')
  // 位置记录也以稳定键为身份（改名不会把星系位置弄丢）
  const recA = scene.placement.records.find((r) => r.key === 'id:rd_dfa')
  assert.ok(recA, 'placement 里应有 id:rd_dfa 的位置记录')
  const again = graphScene(graph, scene.placement)
  assert.equal(again.books.find((b) => b.key === 'id:rd_dfa').fresh, false, '同一份图再次构建不应被当成新书')
})
