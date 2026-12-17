// node installer/pack-store-extension.cjs
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const extension = path.join(root, 'extension')
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'))
if (!/^\d+\.\d+\.\d*[13579]$/.test(manifest.version)) {
  throw new Error('扩展版本必须是三段数字，最后一段为奇数')
}
const output = path.join(__dirname, 'build', 'out')
const zip = path.join(output, `CoRead-${manifest.version}-browser-store.zip`)
const tracked = execFileSync('git', ['ls-files', '-z', '--', 'extension/vendor', 'extension/icons'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0').filter(Boolean).map(file => file.slice('extension/'.length))
const runtime = fs.readdirSync(extension, { withFileTypes: true })
  .filter(file => file.isFile() && /\.(?:js|css|html)$/.test(file.name))
  .map(file => file.name)
const files = ['manifest.json', 'THIRD-PARTY.md', ...runtime, ...tracked]
const manifestFiles = [
  ...Object.values(manifest.icons),
  manifest.action.default_popup,
  manifest.background.service_worker,
  manifest.side_panel.default_path,
  ...manifest.content_scripts.flatMap(script => script.js),
  ...manifest.web_accessible_resources.flatMap(group => group.resources),
]
for (const file of manifestFiles) {
  if (!files.includes(file)) throw new Error(`扩展清单引用了未打包的文件：${file}`)
}

fs.mkdirSync(output, { recursive: true })
const scratch = path.join(root, 'test', 'scratch')
fs.mkdirSync(scratch, { recursive: true })
const stage = fs.mkdtempSync(path.join(scratch, 'store-extension-'))
for (const file of files) {
  const source = path.join(extension, file)
  if (!fs.lstatSync(source).isFile()) throw new Error(`不是普通文件：${file}`)
  const target = path.join(stage, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
}
if (process.platform === 'win32') {
  fs.rmSync(zip, { force: true })
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:COREAD_STORE_STAGE, $env:COREAD_STORE_ZIP)"],
  { env: { ...process.env, COREAD_STORE_STAGE: stage, COREAD_STORE_ZIP: zip }, stdio: 'inherit' })
} else {
  fs.rmSync(zip, { force: true })
  execFileSync('zip', ['-q', '-r', zip, '.'], { cwd: stage, stdio: 'inherit' })
}
for (const file of files) fs.unlinkSync(path.join(stage, file))
console.log(`${zip} (${files.length} 个文件，${fs.statSync(zip).size} 字节)`)
