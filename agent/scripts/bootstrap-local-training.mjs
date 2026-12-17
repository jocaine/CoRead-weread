/** 构建机下载便携 CPU 训练组件；最终用户运行时完全离线。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function run(command, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'inherit', env: {
      ...process.env, PIP_NO_CACHE_DIR: '1', PYTHONDONTWRITEBYTECODE: '1',
      ...extraEnv,
    } })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(Error(`训练组件准备失败：${command}，退出 ${code}`)))
  })
}

async function download(url, file, expected) {
  if (fs.existsSync(file) && (!expected || checksum(file) === expected)) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
  if (!response.ok) throw Error(`组件下载失败：HTTP ${response.status} ${url}`)
  const temp = file + '.part'
  const fd = fs.openSync(temp, 'w')
  try { for await (const chunk of response.body) fs.writeSync(fd, chunk) } finally { fs.closeSync(fd) }
  if (expected && checksum(temp) !== expected) throw Error(`组件校验失败：${file}`)
  fs.renameSync(temp, file)
}
const checksum = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export async function bootstrapLocalTraining(dest) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('便携 CPU 训练包需要 Windows x64 构建机')
  const buildDir = path.join(dest, '.build')
  const runtime = path.join(dest, 'python')
  const site = path.join(runtime, 'Lib', 'site-packages')
  fs.mkdirSync(site, { recursive: true })
  const archive = path.join(buildDir, 'python.zip')
  await download('https://www.python.org/ftp/python/3.13.9/python-3.13.9-embed-amd64.zip', archive,
    '91d828c2da3a029b41699e918674a0cb379c02cf20dab9c501306885f837402a')
  // 用 Windows 自带的 tar.exe 解压，不经过 Expand-Archive：
  // GitHub Actions 的打包步骤在 PowerShell 7 里启动 Node，子进程 powershell.exe（5.1）
  // 会继承 PS7 的 PSModulePath，加载到不兼容的 Microsoft.PowerShell.Archive 模块而报
  // “Cannot find an overload for ExtractToDirectory”。2026-12-12 的 v2.0.0 CI 就死在这里：
  // Python 没解开 → python.exe 不存在 → 训练组件准备失败 → OSS 上传一步被跳过。
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  if (!fs.existsSync(tar)) throw Error('找不到 Windows 自带的 tar.exe，无法解压 Python 运行时')
  await run(tar, ['-xf', archive, '-C', runtime])
  fs.writeFileSync(path.join(runtime, 'python313._pth'), 'python313.zip\n.\nLib/site-packages\nimport site\n')
  const python = path.join(runtime, 'python.exe')
  const metadata = await (await fetch('https://pypi.org/pypi/pip/25.3/json')).json()
  const wheel = metadata.urls.find(f => f.filename.endsWith('.whl'))
  const pipWheel = path.join(buildDir, wheel.filename)
  await download(wheel.url, pipWheel, wheel.digests.sha256)
  const pip = ['-I', '-B', '-c', 'import sys,runpy;sys.path.insert(0,sys.argv.pop(1));runpy.run_module("pip",run_name="__main__")', pipWheel,
    'install', '--no-warn-script-location', '--only-binary=:all:', '--no-deps', '--upgrade', '--target', site]
  await run(python, [...pip, 'torch==2.9.1+cpu', '--index-url', 'https://download.pytorch.org/whl/cpu'])
  const requirements = fs.readFileSync(fileURLToPath(new URL('./local-training-requirements.txt', import.meta.url)), 'utf8')
  const deps = path.join(buildDir, 'requirements.txt')
  fs.writeFileSync(deps, requirements.split(/\r?\n/).filter(line => !line.startsWith('torch==')).join('\n'))
  await run(python, [...pip, '-r', deps])
  fs.writeFileSync(path.join(dest, 'requirements-lock.txt'), requirements)
  const revision = '7999e1d3359715c523056ef9478215996d62a620'
  for (const name of ['config.json', 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'vocab.txt']) {
    await download(`https://huggingface.co/BAAI/bge-small-zh-v1.5/resolve/${revision}/${name}`,
      path.join(dest, 'model', name), name === 'model.safetensors'
        ? '354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026' : undefined)
  }
  fs.writeFileSync(path.join(dest, 'model-revision.txt'), revision)
  // 与已验证的实验包采用同一裁剪范围。保留运行库、许可证和包元数据。
  await run(python, ['-I', '-B', '-c', `import pathlib,shutil,sys
root=pathlib.Path(sys.argv[1]).resolve()
site=root/'Lib/site-packages'
targets=[p for p in site.rglob('*') if p.is_dir() and p.name in {'test','tests','__pycache__'}]
targets += [site/'torch/include',site/'torch/share/cmake',site/'torch/bin',site/'pip']
targets += list((site/'torch/lib').glob('*.lib'))
keep={'auto','bert','t5','mt5','encoder_decoder','align','bark'}
targets += [p for p in (site/'transformers/models').iterdir() if p.is_dir() and p.name not in keep]
for p in sorted(targets,key=lambda p:len(p.parts)):
 if not p.exists(): continue
 resolved=p.resolve()
 assert resolved.is_relative_to(root) and resolved!=root and not p.is_symlink(), str(p)
 if p.is_dir(): shutil.rmtree(p)
 else: p.unlink()
`, runtime])
}
