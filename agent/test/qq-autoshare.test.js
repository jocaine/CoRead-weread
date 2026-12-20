import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { QqAutoShare } from '../../receiver/qq-autoshare.js'

test('自动发送：只发绑定后新完成的视频，跳过书籍、图文和接读交代，重启后不重发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-autoshare-'))
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, status TEXT, payload TEXT)')
    const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?)')
    const add = (id, scope, role = 'assistant', status = 'ok') => insert.run(id, role, status, JSON.stringify({ guidedReading: { scope } }))
    add(10, '整个视频')
    const store = { db }
    const sentFiles = [], sentTexts = []
    const mk = (overrides = {}) => new QqAutoShare({
      stateFile: path.join(dir, 'state.json'), exportsDir: path.join(dir, 'exports'), store,
      getStatus: () => ({ enabled: true, autoShareEnabled: true, autoShareQq: '123456789', connected: true }),
      sendFile: async (uid, filePath, name) => { sentFiles.push({ uid, filePath, name }); if (overrides.failId === uid && overrides.shouldFail && String(filePath).includes(overrides.failName)) throw new Error('upload rejected') },
      sendText: async (uid, text) => { sentTexts.push({ uid, text }) },
      getDocument: (_store, id) => ({ id, title: '视频' + id, content: '# 正文' + id, scope: '整个视频', createdAt: 100, reading: { scope: '整个视频' } }),
      exportPdf: ({ title, exportsDir }) => { const filePath = path.join(exportsDir, title + '.pdf'); fs.mkdirSync(exportsDir, { recursive: true }); fs.writeFileSync(filePath, 'fake-pdf'); return { fileName: title + '.pdf', filePath, bytes: 8 } },
      log: () => {}, now: () => 123,
    })
    const svc = mk()
    // 未绑定的状态不激活、不建基线
    svc.configure({ enabled: true, autoShareEnabled: false, autoShareQq: '' })
    svc.tick(); await svc.tick()
    assert.equal(svc.getInfo().active, false)
    svc.configure({ enabled: true, autoShareEnabled: true, autoShareQq: '123456789' })
    assert.equal(svc.getInfo().active, true)
    // 绑定当下已有的结果不发；之后新完成的 11、12 自动发
    add(11, '整个视频')
    add(12, '选中范围')
    add(13, 'onward')
    add(14, '整条笔记')
    add(15, '指定文章')
    insert.run(16, 'assistant', 'ok', '{broken')
    add(17, '整个视频', 'assistant', 'streaming')
    add(18, '整个视频', 'user')
    add(19, '整个视频')
    await svc.tick()
    assert.equal(sentFiles.length, 2)
    assert.deepEqual(sentFiles.map((x) => x.uid), [123456789, 123456789])
    assert.deepEqual(sentFiles.map((x) => x.name), ['视频11.pdf', '视频19.pdf'])
    assert.equal(sentTexts.length, 2)
    assert.match(sentTexts[0].text, /视频11/)
    assert.equal(svc.getInfo().last.id, 19)
    assert.equal(svc.getInfo().last.status, 'sent')
    // 再 tick 不会重复发
    await svc.tick(); assert.equal(sentFiles.length, 2)
    // 模拟重启：同一个绑定接着上次的进度，不重置 lastScannedId
    const svc2 = mk(); add(99, '整个视频'); svc2.configure({ enabled: true, autoShareEnabled: true, autoShareQq: '123456789' })
    assert.equal(svc2.state.lastScannedId, 19)
    // 换绑定账号 / 解绑
    svc2.configure({ enabled: true, autoShareEnabled: false, autoShareQq: '' }); assert.equal(svc2.getInfo().active, false)
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('自动发送格式：选 HTML 时只导出并发出 .html；切回 PDF 从下一份开始，不把旧结果换格式重发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-autoshare-format-'))
  try {
    let maxId = 10
    let pending = []
    let mode = 'html'
    const store = { db: { prepare(sql) { return sql.includes('MAX(id)') ? { get: () => ({ id: maxId }) } : { all: (after) => pending.filter((id) => id > after).map((id) => ({ id })) } } } }
    const stateFile = path.join(dir, 'state.json')
    const exportsDir = path.join(dir, 'exports')
    const sentFiles = [], sentTexts = [], exported = []
    const status = () => ({ enabled: true, autoShareEnabled: true, autoShareQq: '123456789', autoShareFormat: mode, connected: true })
    const svc = new QqAutoShare({
      stateFile, exportsDir, store, getStatus: status,
      sendFile: async (uid, filePath, name) => { sentFiles.push({ uid, filePath, name }) },
      sendText: async (uid, text) => { sentTexts.push({ uid, text }) },
      getDocument: (_store, id) => ({ id, title: '视频' + id, content: '# 正文' + id, createdAt: 100, reading: { scope: '整个视频' } }),
      exportPdf: ({ title }) => { exported.push('pdf'); const filePath = path.join(exportsDir, title + '.pdf'); fs.mkdirSync(exportsDir, { recursive: true }); fs.writeFileSync(filePath, 'fake-pdf'); return { fileName: title + '.pdf', filePath, bytes: 8, title } },
      exportHtml: ({ title }) => { exported.push('html'); const filePath = path.join(exportsDir, title + '.html'); fs.mkdirSync(exportsDir, { recursive: true }); fs.writeFileSync(filePath, '<!doctype html>'); return { fileName: title + '.html', filePath, bytes: 15, title } },
      log: () => {}, now: () => 123,
    })
    svc.configure(status())
    assert.equal(svc.getInfo().format, 'html')
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).format, 'html')

    // 选中网页版后完成的第一份：走 HTML 导出器，附件扩展名与说明文字都是网页版
    maxId = 11; pending = [11]
    await svc.tick()
    assert.deepEqual(exported, ['html'])
    assert.equal(sentFiles.length, 1)
    assert.match(sentFiles[0].name, /\.html$/)
    assert.match(sentFiles[0].filePath, /\.html$/)
    assert.equal(sentFiles[0].uid, 123456789)
    assert.match(sentTexts[0].text, /网页版 HTML/)
    assert.match(sentTexts[0].text, /浏览器打开/)
    assert.equal(svc.getInfo().last.id, 11)
    assert.equal(svc.getInfo().last.status, 'sent')
    assert.equal(svc.getInfo().last.format, 'html')

    // 同一绑定切回 PDF：先把扫描基线推到当下；之前的结果（包括 11 之外尚未扫过的）不补发
    maxId = 12; mode = 'pdf'
    svc.configure(status())
    assert.equal(svc.getInfo().format, 'pdf')
    assert.equal(svc.getInfo().recipient, '123456789')
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).format, 'pdf')
    pending = [11, 12, 15]; maxId = 15
    await svc.tick()
    assert.deepEqual(exported, ['html', 'pdf'])
    assert.equal(sentFiles.length, 2)
    assert.match(sentFiles[1].name, /视频15\.pdf$/)
    assert.match(sentTexts[1].text, /已整理成 PDF/)
    assert.ok(!/<html|html/i.test(sentFiles[1].name), '切回 PDF 后不误发 HTML')
    await svc.tick()
    assert.equal(sentFiles.length, 2, '同格式重复检查不重发')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
