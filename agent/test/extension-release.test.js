// 只在 test/scratch 新建的目录里写测试文件，不接触本机已有的发行包。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import extensionSource from '../../installer/extension-source.cjs'
import { stagedVersions } from '../../installer/publish/index.mjs'

const { extensionPlan, stageExtension, confirmedRelease } = extensionSource
const root = path.resolve(import.meta.dirname, '../..')
const release = JSON.parse(fs.readFileSync(path.join(root, 'installer/extension-release.json'), 'utf8'))
function fixture(t) {
  const scratch = path.join(root, 'test/scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'extension-release-'))
  t.after(() => {
    assert.equal(path.dirname(dir), scratch)
    assert.equal(fs.lstatSync(dir).isSymbolicLink(), false)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
function write(dir, file, value) {
  const target = path.join(dir, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value))
}

test('同版只取确认过的提交，按数字比较升版，拒绝无效来源、降版和坏版本', t => {
  const dir = fixture(t)
  const previous = { version: '2.0.9', commit: 'a'.repeat(40) }
  const check = (version, stable = previous) => {
    write(dir, 'extension/manifest.json', { version })
    return extensionPlan(dir, stable)
  }
  assert.equal(check('2.0.9').stable, previous)
  assert.equal(check('2.0.10').stable, null)
  assert.equal(check('2.1.0').stable, null)
  assert.throws(() => check('2.0.9', { ...previous, commit: 'HEAD' }), /提交编号/)
  assert.throws(() => check('2.0.8'), /已发行版本/)
  assert.throws(() => check('2.1'), /三段数字/)
})

test('打包和登记相互核对，开发文件不能混进已发行扩展，同版本不会覆盖商店包', t => {
  for (const file of ['.github/workflows/release.yml', 'installer/Build-Release.cmd']) {
    const command = fs.readFileSync(path.join(root, file), 'utf8')
    assert.match(command, /pack-store-extension\.cjs"?\s+--if-new/, file + ' 应在扩展未升版时跳过商店包')
  }
  const dir = fixture(t)
  const out = path.join(dir, 'approved')
  const plan = { version: release.version, stable: release }
  const files = stageExtension(root, out, plan)
  assert.ok(files.includes('manifest.json') && files.includes('sidebar.js'))
  assert.ok(!files.some(name => name.startsWith('test/')))
  assert.deepEqual(confirmedRelease(root, release.commit, out), release)
  assert.throws(() => stageExtension(root, out, plan), /EEXIST/)

  for (const name of ['extension-source.cjs', 'pack-store-extension.cjs', 'extension-release.json']) {
    write(dir, 'installer/' + name, fs.readFileSync(path.join(root, 'installer', name), 'utf8'))
  }
  write(dir, 'extension/manifest.json', { version: release.version })
  write(dir, 'extension/sidebar.js', 'unfinished')
  const zip = 'installer/build/out/CoRead-' + release.version + '-browser-store.zip'
  write(dir, zip, 'original')
  const output = execFileSync(process.execPath, ['installer/pack-store-extension.cjs', '--if-new'],
    { cwd: dir, encoding: 'utf8', windowsHide: true })
  assert.match(output, /跳过商店包/)
  assert.equal(fs.readFileSync(path.join(dir, zip), 'utf8'), 'original')
  write(out, 'sidebar.js', 'unfinished')
  assert.throws(() => confirmedRelease(root, release.commit, out), /内容不符/)
  write(out, 'draft.js', 'extra')
  assert.throws(() => confirmedRelease(root, release.commit, out), /文件列表/)
})

test('发布配套关系取自打包目录，后台或扩展版本改变后须重打包', t => {
  const dir = fixture(t)
  const stage = path.join(dir, 'stage')
  write(dir, 'receiver/package.json', { version: '2.0.22' })
  write(dir, 'extension/manifest.json', { version: '2.0.8' })
  write(stage, 'internal/receiver/package.json', { version: '2.0.22' })
  write(stage, 'extension/manifest.json', { version: '2.0.8' })
  assert.deepEqual(stagedVersions(stage, dir), { version: '2.0.22', extensionVersion: '2.0.8' })
  write(dir, 'extension/manifest.json', { version: '2.0.9' })
  assert.throws(() => stagedVersions(stage, dir), /重新打包/)
  write(dir, 'extension/manifest.json', { version: '2.0.8' })
  write(dir, 'receiver/package.json', { version: '2.0.24' })
  assert.throws(() => stagedVersions(stage, dir), /重新打包/)
})
