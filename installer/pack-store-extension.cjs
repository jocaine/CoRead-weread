// node installer/pack-store-extension.cjs 显式重建商店包。日常发版传 --if-new，
// 扩展版本未变时跳过，连同名旧包的修改时间也不动。扩展版本必须是三段数字。
// 传 --test 时：不改版本号，用当前工作区的扩展文件打一个小的前端测试包到 installer/build/test/。
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { extensionPlan, stageExtension } = require('./extension-source.cjs')

const root = path.resolve(__dirname, '..')
const isTest = process.argv.includes('--test')
const plan = isTest ? extensionPlan(root, undefined, { test: true }) : extensionPlan(root)
if (!isTest && plan.stable && process.argv.includes('--if-new')) {
  console.log('沿用扩展 ' + plan.version + '，本次只更新 Windows 后台，跳过商店包。')
  process.exit(0)
}

const output = path.join(__dirname, 'build', isTest ? 'test' : 'out')
let zip
if (isTest) {
  const d = new Date()
  const pad = n => String(n).padStart(2, '0')
  const base = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
  let id = base
  let n = 2
  zip = path.join(output, 'CoRead-' + plan.version + '-extension-test-' + id + '.zip')
  while (fs.existsSync(zip)) {
    id = base + '-' + n
    n++
    zip = path.join(output, 'CoRead-' + plan.version + '-extension-test-' + id + '.zip')
  }
} else {
  zip = path.join(output, 'CoRead-' + plan.version + '-browser-store.zip')
}
fs.mkdirSync(output, { recursive: true })
const scratch = path.join(root, 'test', 'scratch')
fs.mkdirSync(scratch, { recursive: true })
const work = fs.mkdtempSync(path.join(scratch, 'store-extension-'))
const stage = path.join(work, 'extension')
const temporaryZip = path.join(work, 'store.zip')
try {
  const files = stageExtension(root, stage, plan)
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:COREAD_STORE_STAGE, $env:COREAD_STORE_ZIP)"],
    { env: { ...process.env, COREAD_STORE_STAGE: stage, COREAD_STORE_ZIP: temporaryZip }, stdio: 'inherit' })
  } else {
    execFileSync('zip', ['-q', '-r', temporaryZip, '.'], { cwd: stage, stdio: 'inherit' })
  }
  fs.renameSync(temporaryZip, zip)
  console.log((isTest ? '前端扩展测试包：' : '') + zip + ' (' + files.length + ' 个文件，' + fs.statSync(zip).size + ' 字节)')
} finally {
  if (path.dirname(work) !== scratch || fs.lstatSync(work).isSymbolicLink()) throw Error('商店包临时路径不正确')
  fs.rmSync(work, { recursive: true, force: true })
}
