// 便携包和商店包共用一个入口。扩展版本未变时，只取上次确认过的代码，
// 即使本地有未提交的页面或已提交但还没送审的功能，也不会混入桌面更新。
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const release = require('./extension-release.json')

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
}

function filesIn(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort()
}

function checkVersion(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('扩展版本必须是三段数字（x.y.z）')
}

function checkSource(stable) {
  checkVersion(stable.version)
  if (typeof stable.commit !== 'string' || !/^[a-f0-9]{40}$/.test(stable.commit)) throw Error('上次扩展版本的提交编号无效')
}

function compareRelease(version, stable) {
  checkVersion(version)
  checkSource(stable)
  if (version === stable.version) {
    return { version, stable }
  }
  if (Number(version.split('.')[2]) % 2 !== 1) {
    throw Error('扩展版本最后一段必须是奇数（前端奇数、后台偶数）')
  }
  const previous = stable.version.split('.').map(Number)
  const change = version.split('.').map((n, i) => Number(n) - previous[i]).find(n => n !== 0)
  if (!(change > 0)) throw Error('扩展版本不能低于或重复已发行版本 ' + stable.version)
  return { version, stable: null }
}

function extensionPlan(root, stable = release, { test = false } = {}) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'))
  // 测试包不升版本号，也不要求版本高于已发行版；直接取当前工作区的扩展。
  if (test) {
    checkVersion(version)
    return { version, stable: null, test: true }
  }
  return compareRelease(version, stable)
}

// 测试和发送后台更新共用这份名单。开发版升版时，仍要照顾正在商店使用的那一版。
function supportedReleases({ previous = [], ...current } = release) {
  const versions = new Set()
  const releases = [current, ...previous]
  for (const entry of releases) {
    checkSource(entry)
    if (versions.has(entry.version)) throw Error('扩展版本重复：' + entry.version)
    versions.add(entry.version)
  }
  return releases
}

const isRuntime = name => /\.(?:js|css|html)$/.test(name)
const windowsLines = bytes => Buffer.from(bytes.toString('utf8').replace(/\r?\n/g, '\r\n'))

function stageExtension(root, target, plan = extensionPlan(root)) {
  const { version, stable } = plan
  const src = path.join(root, 'extension')
  // 只写新目录，不能覆盖开发目录或已经打好的商店包。
  fs.mkdirSync(target)
  if (stable) {
    // 直接从已确认的提交取出扩展。找不到该提交就报错，不能悄悄改用开发中的文件。
    const tree = stable.commit + ':extension'
    const entries = git(root, 'ls-tree', '-z', '--name-only', tree).toString('utf8').split('\0')
      .filter(name => isRuntime(name) || ['vendor', 'icons', 'shared', 'THIRD-PARTY.md', 'manifest.json'].includes(name))
    const archive = git(root, '-c', 'core.autocrlf=false', 'archive', '--format=tar', tree, '--', ...entries)
    execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xf', '-', '-C', target],
      { input: archive, windowsHide: true })
  } else {
    const tracked = git(root, 'ls-files', '-z', '--', 'extension/vendor', 'extension/icons')
      .toString('utf8').split('\0').filter(Boolean).map(file => file.slice('extension/'.length))
    const runtime = fs.readdirSync(src, { withFileTypes: true })
      .filter(file => file.isFile() && isRuntime(file.name)).map(file => file.name)
    // 共用模块（extension/shared/）：前后端共用的唯一一份，打进商店扩展时一并带上。
    const sharedDir = path.join(src, 'shared')
    const sharedRuntime = fs.existsSync(sharedDir)
      ? fs.readdirSync(sharedDir, { withFileTypes: true })
        .filter(file => file.isFile() && isRuntime(file.name)).map(file => 'shared/' + file.name)
      : []
    for (const file of ['manifest.json', 'THIRD-PARTY.md', ...runtime, ...sharedRuntime, ...tracked]) {
      const source = path.join(src, file)
      if (!fs.lstatSync(source).isFile()) throw Error('不是普通文件：' + file)
      const output = path.join(target, file)
      fs.mkdirSync(path.dirname(output), { recursive: true })
      fs.copyFileSync(source, output)
    }
  }
  const files = filesIn(target)
  // 还原商店包的 Windows 换行，避免更新器把只差换行的文件当成改动。
  for (const file of stable?.crlf || []) {
    if (!files.includes(file)) throw Error('扩展换行清单有误：' + file)
    const output = path.join(target, file)
    fs.writeFileSync(output, windowsLines(fs.readFileSync(output)))
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'))
  if (manifest.version !== version) throw Error('实际装包的扩展版本与预期不符，应为 ' + version)
  for (const file of [
    ...Object.values(manifest.icons), manifest.action.default_popup, manifest.background.service_worker,
    manifest.side_panel.default_path, ...manifest.content_scripts.flatMap(s => s.js),
    ...manifest.web_accessible_resources.flatMap(group => group.resources),
  ]) {
    if (!files.includes(file)) throw Error('扩展清单引用了未打包的文件：' + file)
  }
  return files
}

// 只在确认发行了新扩展后手动调用。对照实际商店包逐个文件核验，拒绝遗漏和未提交的改动。
function confirmedRelease(root, ref, unpacked) {
  const { version } = JSON.parse(fs.readFileSync(path.join(unpacked, 'manifest.json'), 'utf8'))
  const commit = git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').toString().trim()
  const stable = { version, commit, crlf: [] }
  const scratch = path.join(root, 'test', 'scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const work = fs.mkdtempSync(path.join(scratch, 'confirm-extension-'))
  try {
    const dir = path.join(work, 'extension')
    const files = stageExtension(root, dir, compareRelease(version, stable))
    if (JSON.stringify(files) !== JSON.stringify(filesIn(unpacked))) throw Error('商店包文件列表与指定提交不符')
    for (const file of files) {
      const actual = fs.readFileSync(path.join(unpacked, file))
      const original = fs.readFileSync(path.join(dir, file))
      if (original.equals(actual)) continue
      if (!windowsLines(original).equals(actual)) throw Error('商店包与指定提交内容不符：' + file)
      stable.crlf.push(file)
    }
    return stable
  } finally {
    if (path.dirname(work) !== scratch || fs.lstatSync(work).isSymbolicLink()) throw Error('扩展核对路径不正确')
    fs.rmSync(work, { recursive: true, force: true })
  }
}

module.exports = { extensionPlan, stageExtension, confirmedRelease, supportedReleases }

if (require.main === module) {
  const root = path.resolve(__dirname, '..')
  if (process.argv[2] === '--record') {
    const [, , , ref, unpacked] = process.argv
    if (!ref || !unpacked) throw Error('用法：node installer/extension-source.cjs --record <发版提交或标签> <商店包解压目录>')
    const next = confirmedRelease(root, ref, path.resolve(unpacked))
    if (compareRelease(next.version, release).stable) throw Error('不能替换同一版本的已发行扩展')
    next.previous = supportedReleases()
    fs.writeFileSync(path.join(__dirname, 'extension-release.json'), JSON.stringify(next, null, 2) + '\n')
    console.log('已核对并记录扩展 ' + next.version + '，后续后台更新会沿用这份扩展。')
    process.exit(0)
  }
  const args = process.argv.slice(2)
  const test = args.includes('--test')
  const target = args.find(name => name !== '--test')
  if (!target || target.startsWith('-')) throw Error('请指定扩展暂存目录（可加 --test 取当前工作区扩展）')
  const plan = extensionPlan(root, release, { test })
  const files = stageExtension(root, path.resolve(target), plan)
  const sourceLabel = plan.test ? '测试包使用当前工作区扩展 ' : (plan.stable ? '沿用已发行扩展 ' : '包含新版扩展 ')
  console.log(sourceLabel + plan.version + '，共 ' + files.length + ' 个文件')
}
