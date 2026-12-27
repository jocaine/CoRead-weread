// 只在 test/scratch 新建的目录里写测试文件，不接触本机已有的发行包。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import extensionSource from '../../installer/extension-source.cjs'
import { otherSupportedVersions, stagedVersions } from '../../installer/publish/index.mjs'

const { extensionPlan, stageExtension, confirmedRelease, supportedReleases } = extensionSource
const root = path.resolve(import.meta.dirname, '../..')
const [release] = supportedReleases()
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

test('实际提交时拦住混交，未选中的扩展、单独提交和文档不受影响', t => {
  const dir = fixture(t)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  const opts = { cwd: dir, env, windowsHide: true, encoding: 'utf8' }
  const git = (...args) => execFileSync('git', args, opts)
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  git('config', 'user.name', 'CoRead Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'commit.gpgSign', 'false')
  git('config', 'core.hooksPath', path.join(root, '.githooks'))
  write(dir, 'agent/lib/read.js', 'read\n')
  write(dir, 'extension/新页面.js', 'page\n')
  write(dir, 'docs/reading.md', 'reading\n')
  git('add', '--', 'agent', 'docs', 'extension')
  const selected = git('diff', '--cached', '--name-only', '-z')
  const blocked = spawnSync('git', ['commit', '-qm', 'mixed'], opts)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /分开提交/)
  assert.equal(git('diff', '--cached', '--name-only', '-z'), selected)
  git('rm', '--cached', '-q', '--', 'extension/新页面.js')
  git('commit', '-qm', 'desktop')
  assert.equal(git('ls-tree', '--name-only', 'HEAD', 'extension'), '')
  write(dir, 'agent/lib/read.js', 'unselected\n')
  git('add', '--', 'extension')
  git('commit', '-qm', 'browser')
  assert.equal(git('diff', '--name-only', 'HEAD^', 'HEAD', '-z'), 'extension/新页面.js\0')
  assert.equal(git('diff', '--name-only', '-z'), 'agent/lib/read.js\0')
})

test('同版只取确认过的提交，按数字比较升版，拒绝无效来源、降版和坏版本', t => {
  const dir = fixture(t)
  const previous = { version: '2.0.9', commit: 'a'.repeat(40) }
  const check = (version, stable = previous) => {
    write(dir, 'extension/manifest.json', { version })
    return extensionPlan(dir, stable)
  }
  assert.equal(check('2.0.9').stable, previous)
  assert.equal(check('2.0.11').stable, null)
  assert.equal(check('2.1.1').stable, null)
  assert.throws(() => check('2.0.10'), /奇数/)
  assert.throws(() => check('2.0.9', { ...previous, commit: 'HEAD' }), /提交编号/)
  assert.throws(() => check('2.0.7'), /已发行版本/)
  assert.throws(() => check('2.1'), /三段数字/)
})

test('提供后台更新的版本必须全部进兼容检查，扩展送审期间仍包括上架版', () => {
  const versions = supportedReleases().map(item => item.version)
  assert.deepEqual(otherSupportedVersions(release.version), versions.slice(1))
  assert.deepEqual(otherSupportedVersions('999.0.0'), versions)
  assert.throws(() => supportedReleases({ ...release, previous: [release] }), /重复/)
  assert.throws(() => supportedReleases({ ...release, previous: [{ version: '1.0.0', commit: 'HEAD' }] }), /提交编号/)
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

test('前端扩展测试包取当前工作区扩展，允许沿用版本号，暂存内容与工作区一致', t => {
  const dir = fixture(t)
  write(dir, 'extension/manifest.json', { version: release.version })
  const plan = extensionPlan(dir, release, { test: true })
  assert.equal(plan.version, release.version)
  assert.equal(plan.stable, null)
  assert.equal(plan.test, true)
  // 测试包不参与发行版本比较：版本低于已发行版也照常暂存
  write(dir, 'extension/manifest.json', { version: '1.0.0' })
  assert.equal(extensionPlan(dir, release, { test: true }).version, '1.0.0')
  write(dir, 'extension/manifest.json', { version: '1.0' })
  assert.throws(() => extensionPlan(dir, release, { test: true }), /三段数字/)

  // 实际暂存仓库当前工作区的扩展（不要求与已上架快照一致）
  const out = path.join(dir, 'stage')
  const actual = extensionPlan(root, release, { test: true })
  const files = stageExtension(root, out, actual)
  assert.ok(files.includes('manifest.json') && files.includes('sidebar.js'))
  assert.ok(files.includes('shared/guided-reading-model.js'))
  assert.ok(fs.readFileSync(path.join(out, 'sidebar.js')).equals(fs.readFileSync(path.join(root, 'extension', 'sidebar.js'))))
})

test('测试包入口与正式发版分开，包名和标记都不冒充正式包', () => {
  const entry = path.join(root, 'installer', 'Build-Test.cmd')
  const bytes = fs.readFileSync(entry)
  assert.ok([...bytes].every(b => b < 128), 'Build-Test.cmd 必须纯 ASCII')
  assert.match(bytes.toString('ascii'), /pack-portable-zip\.ps1"?\s+-Test/)
  const pack = fs.readFileSync(path.join(root, 'installer', 'pack-portable-zip.ps1'), 'utf8')
  assert.match(pack, /\[switch\]\$Test/)
  assert.match(pack, /CoRead-\$ver-test-\$testId\.zip/)
  assert.match(pack, /TEST-BUILD\.txt/)
  assert.doesNotMatch(pack, /extArgs \+= '--test'/, '后端测试包也应沿用正式打包的扩展来源规则')
  const extEntry = fs.readFileSync(path.join(root, 'installer', 'Build-Test-Extension.cmd'))
  assert.ok([...extEntry].every(b => b < 128), 'Build-Test-Extension.cmd 必须纯 ASCII')
  assert.match(extEntry.toString('ascii'), /pack-store-extension\.cjs"?\s+--test/, '前端测试包入口应调用 --test')
  const store = fs.readFileSync(path.join(root, 'installer', 'pack-store-extension.cjs'), 'utf8')
  assert.match(store, /--test/, '扩展打包脚本应支持测试模式')
  assert.match(store, /-extension-test-/, '前端测试包文件名应带 extension-test')
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'installer/Build-Release.cmd'), 'utf8'),
    /pack-portable-zip\.ps1[^\r\n]*-Test/, '正式发版入口不应打测试包')
  // 测试包和正式发版共用同一个工作流，避免两套步骤越走越不一样。
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')
  assert.match(workflow, /workflow_dispatch:/, '正式发版工作流要能手动触发测试包')
  assert.match(workflow, /pack-portable-zip\.ps1 -Test -NodeDir \$nodeDir/, '手动触发才带 -Test')
  assert.match(workflow, /pack-portable-zip\.ps1 -NodeDir \$nodeDir/, '正式发版仍走原打包命令')
  assert.match(workflow, /pack-store-extension\.cjs --test/, '手动触发还要打前端扩展测试包')
  assert.match(workflow, /upload-artifact/, '测试包要作为 Actions 附件提供下载')
  assert.ok((workflow.match(/github\.event_name == 'push'/g) || []).length >= 4, '发版步骤必须只在推 tag 时执行')
  assert.equal(fs.existsSync(path.join(root, '.github/workflows/test-package.yml')), false, '不要维护第二套测试包工作流')
})
