#!/usr/bin/env node
/**
 * 升级脚本（installer/launcher/update.ps1）的回归测试 —— 2026-11
 *
 * 为什么要它：这个脚本干的活是**删文件**，而它删的正是程序自己那几格。删错一格
 * （比如把 data\ 也当成程序文件）就是用户几年的阅读记录没了 —— 这类错误不能靠人眼
 * 复查，得让机器每次打包前跑一遍。
 *
 * 造的场景是"覆盖升级了好几个版本的老目录"，把已知的三种残留都塞进去：
 *   · builtin\knowledge-graph-results.json —— 新版本不再分发、**但代码还在读**它
 *     （agent/index.js 的回退图）。这正是"文件消失了却还在起作用"的活样本。
 *   · internal\run-hidden.vbs —— 0.3.1 时代隐藏启动用的，现在没人调它。
 *   · 01-START-CoRead.bat / unblock.bat —— 老入口与老排障脚本，留在根目录会让用户
 *     不知道该点哪个。
 * 同时放进"用户自己的东西"（data\、logs\、根目录一份笔记），断言它们**一个字节没动**。
 *
 * 跑法：node --test agent/test/update-script.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { signReleaseText } from '../../installer/publish/index.mjs'
import { createLocalGraphEmbedding, LOCAL_EMBEDDING_FILES } from '../lib/local-embedding.js'
import { createEmbeddingTraining } from '../lib/embedding-training.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const UPDATE_PS1 = path.join(ROOT, 'installer', 'launcher', 'update.ps1')

const w = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
const psEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))
const ps = (args) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args],
  { encoding: 'utf8', timeout: 180000, env: psEnv })

// 每轮测试单独生成发布钥匙。使用更新器现有的 ReleaseBase 参数读本地签名清单，
// 正常走验签、核对文件、更新的完整流程，不访问线上下载源。
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const { n, e } = publicKey.export({ format: 'jwk' })
const b64 = field => Buffer.from(field, 'base64url').toString('base64')
const publicXml = '<RSAKeyValue><Modulus>' + b64(n) + '</Modulus><Exponent>' + b64(e) + '</Exponent></RSAKeyValue>'
const fingerprint = file => ({ size: fs.statSync(file).size, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') })
function installPackage(install, zip, { script = UPDATE_PS1, delta, corrupt = false } = {}) {
  const dir = path.dirname(zip)
  const file = path.basename(zip)
  const [, version] = /^CoRead-(\d+\.\d+\.\d+)-(?:portable|delta)\.zip$/.exec(file)
  const info = { file, ...fingerprint(zip) }
  const manifest = JSON.stringify(delta ? { version, delta: { ...info, from: delta.from }, files: delta.files } : { version, ...info })
  const name = path.join(dir, 'packages', version + '.json')
  w(name, corrupt ? manifest + ' ' : manifest)
  w(name + '.sig', signReleaseText(manifest, privateKey))
  const updater = path.join(dir, 'updater', 'update.ps1')
  w(updater, fs.readFileSync(script))
  w(path.join(dir, 'updater', 'release-public-key.xml'), publicXml)
  return ps(['-File', updater, '-Root', install, '-Zip', zip, '-ReleaseBase', pathToFileURL(dir).href, ...(delta ? ['-Delta'] : [])])
}

/** 造一个"装过好几个版本、攒了一堆残留"的老目录 */
function makeOldInstall(dir) {
  w(path.join(dir, 'internal', 'tray.ps1'), '# old tray')
  w(path.join(dir, 'internal', 'stop.bat'), '@echo off\r\nrem old stop\r\n')
  w(path.join(dir, 'internal', 'node.exe'), 'FAKE-NODE-OLD')
  w(path.join(dir, 'internal', 'agent', 'index.js'), '// old agent')
  w(path.join(dir, 'internal', 'receiver', 'index.js'), '// old receiver')
  w(path.join(dir, 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'CoRead — AI 共读', version: '1.0.0', description: '微信读书划线共读、框选与划词翻译' }))
  w(path.join(dir, 'extension', 'sidebar.js'), '// old sidebar')
  w(path.join(dir, 'assets', 'icons', 'coread.ico'), 'old-ico')
  w(path.join(dir, 'Start-CoRead.vbs'), "' old entry")
  w(path.join(dir, 'README-FIRST.txt'), 'old readme')
  // ── 残留一号：不再分发、但代码还在读的回退图谱 ──
  w(path.join(dir, 'builtin', 'knowledge-graph-results.json'), '{"graph":{"nodes":[{"id":"ghost"}],"edges":[]}}')
  // ── 残留二号：老时代的隐藏启动脚本 ──
  w(path.join(dir, 'internal', 'run-hidden.vbs'), "' old hidden launcher")
  // ── 残留三号：老入口与老排障脚本 ──
  w(path.join(dir, '01-START-CoRead.bat'), '@echo off\r\nrem old entry\r\n')
  w(path.join(dir, 'unblock.bat'), '@echo off\r\nrem removed long ago\r\n')
  // ── 用户自己的东西：一个字节都不许动 ──
  w(path.join(dir, 'data', 'sessions', 'chat.db'), 'USER-CHAT-DB-BYTES')
  w(path.join(dir, 'data', 'config', 'api-config.json'), '{"apiKey":"sk-user-secret"}')
  w(path.join(dir, 'data', 'profile', 'portrait.md'), '# 用户的画像')
  w(path.join(dir, 'logs', 'tray.log'), 'user log line\n')
  w(path.join(dir, '我的笔记.txt'), '放在程序目录里的私人笔记')
}

/** 造一个"新版本便携包"的 zip */
function makeNewZip(srcDir, zipPath, desktopVersion) {
  w(path.join(srcDir, 'internal', 'tray.ps1'), '# new tray')
  w(path.join(srcDir, 'internal', 'stop.bat'), '@echo off\r\nrem new stop\r\n')
  w(path.join(srcDir, 'internal', 'update.ps1'), '# new update script')
  w(path.join(srcDir, 'internal', 'node.exe'), 'FAKE-NODE-NEW')
  w(path.join(srcDir, 'internal', 'agent', 'index.js'), '// new agent')
  w(path.join(srcDir, 'internal', 'receiver', 'index.js'), '// new receiver')
  if (desktopVersion) {
    w(path.join(srcDir, 'internal', 'receiver', 'package.json'), JSON.stringify({ version: desktopVersion }))
  }
  w(path.join(srcDir, 'internal', 'agent', 'models', 'local-training', 'python', 'python.exe'), 'NEW-TRAINING-RUNTIME')
  w(path.join(srcDir, 'internal', 'agent', 'models', 'local-training', 'model', 'model.safetensors'), 'NEW-GENERIC-BASE')
  w(path.join(srcDir, 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'CoRead — AI 共读', version: '1.0.1', description: '微信读书划线共读、框选与划词翻译' }))
  w(path.join(srcDir, 'extension', 'sidebar.js'), '// new sidebar')
  w(path.join(srcDir, 'assets', 'icons', 'coread.ico'), 'new-ico')
  w(path.join(srcDir, 'Start-CoRead.vbs'), "' new entry")
  w(path.join(srcDir, 'README-FIRST.txt'), 'new readme')
  w(path.join(srcDir, 'Update-CoRead.cmd'), '@echo off\r\nrem updater\r\n')
  w(path.join(srcDir, 'data', 'README.txt'), '你的数据放在这里')
  fs.mkdirSync(path.join(srcDir, 'builtin'), { recursive: true })   // 新版是空目录
  createZip(srcDir, zipPath)
}

function createZip(srcDir, zipPath) {
  const r = ps(['-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${srcDir}', '${zipPath}')`])
  assert.equal(r.status, 0, '造测试 zip 失败：' + (r.stderr || r.stdout))
}

function updateFixture(t, delta = false) {
  const scratch = path.join(ROOT, 'test', 'scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const work = fs.mkdtempSync(path.join(scratch, 'update-browser-'))
  t.after(() => {
    assert.equal(path.dirname(work), scratch)
    assert.equal(fs.lstatSync(work).isSymbolicLink(), false)
    fs.rmSync(work, { recursive: true, force: true })
  })
  const install = path.join(work, 'old')
  const src = path.join(work, 'new')
  const zip = path.join(work, delta ? 'CoRead-1.0.2-delta.zip' : 'CoRead-1.0.2-portable.zip')
  makeOldInstall(install)
  w(path.join(install, 'internal/receiver/package.json'), JSON.stringify({ version: '1.0.0' }))
  const sidebar = path.join(install, 'extension/sidebar.js')
  return { install, src, zip, sidebar }
}

for (const delta of [false, true]) {
  test((delta ? '差量包' : '完整包') + '只更新后台时，浏览器打开的扩展文件不被替换，也不提示重载', t => {
    const { install, src, zip, sidebar } = updateFixture(t, delta)
    const options = {}
    if (delta) {
      w(path.join(src, 'internal/agent/index.js'), '// new agent')
      w(path.join(src, 'internal/receiver/package.json'), JSON.stringify({ version: '1.0.2' }))
      createZip(src, zip)
      const files = {}
      for (const dir of [install, src]) {
        for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue
          const full = path.join(entry.parentPath, entry.name)
          const rel = path.relative(dir, full).replaceAll('\\', '/')
          if (/^(internal|extension|assets)\//.test(rel) || ['Start-CoRead.vbs', 'README-FIRST.txt'].includes(rel)) {
            files[rel] = fingerprint(full)
          }
        }
      }
      options.delta = { from: '1.0.0', files }
    } else {
      makeNewZip(src, zip, '1.0.2')
      fs.cpSync(path.join(src, 'extension'), path.join(install, 'extension'), { recursive: true })
    }
    // 保持一个读句柄，原来的独占写入预检会被它挡住。再用旧时间戳证明没有覆盖。
    fs.utimesSync(sidebar, 1600000000, 1600000000)
    const before = fs.statSync(sidebar)
    const fd = fs.openSync(sidebar, 'r')
    let result
    try { result = installPackage(install, zip, options) } finally { fs.closeSync(fd) }
    const output = result.stdout + result.stderr
    assert.equal(result.status, 0, output)
    assert.match(output, /浏览器扩展未改动，无需重新加载/)
    assert.doesNotMatch(output, /重新打开阅读器|请先关闭浏览器/)
    assert.equal(fs.statSync(sidebar).mtimeMs, before.mtimeMs)
    assert.equal(fs.statSync(sidebar).ino, before.ino)
    assert.equal(fs.readFileSync(path.join(install, 'internal/agent/index.js'), 'utf8'), '// new agent')
    assert.equal(fs.readFileSync(path.join(install, 'data/sessions/chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES')
  })
}

test('即使版本相同，扩展中的文件损坏也会被完整包修复', t => {
  const { install, src, zip, sidebar } = updateFixture(t)
  makeNewZip(src, zip, '1.0.2')
  fs.copyFileSync(path.join(src, 'extension/manifest.json'), path.join(install, 'extension/manifest.json'))
  const result = installPackage(install, zip)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /随包的浏览器扩展已更新/)
  assert.equal(fs.readFileSync(sidebar, 'utf8'), '// new sidebar')
})

test('清单改动后即使版本匹配也拒绝更新，前后端和个人记录都保持原样', t => {
  const { install, src, zip, sidebar } = updateFixture(t)
  makeNewZip(src, zip, '1.0.2')
  const result = installPackage(install, zip, { corrupt: true })
  assert.notEqual(result.status, 0)
  assert.match(result.stdout, /清单签名不对/)
  assert.equal(fs.readFileSync(sidebar, 'utf8'), '// old sidebar')
  assert.equal(fs.readFileSync(path.join(install, 'internal/agent/index.js'), 'utf8'), '// old agent')
  assert.equal(fs.readFileSync(path.join(install, 'data/sessions/chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES')
})

test('升级脚本：保留全部个人模型文件，新运行组件继续使用和训练最新个人权重', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-update-test-'))
  const install = path.join(work, 'CoRead-old')
  const src = path.join(work, 'newpkg')
  const zip = path.join(work, 'CoRead-1.0.2-portable.zip')
  try {
    makeOldInstall(install)
    const trainingDir = path.join(install, 'data', 'profile', 'embedding-training')
    const latestModel = path.join(trainingDir, 'versions', 'personal-two', 'model')
    const putModel = (dir, name) => {
      for (const file of [...Object.keys(LOCAL_EMBEDDING_FILES), 'model.safetensors']) w(path.join(dir, file), Buffer.from(`${name}:${file}\0\xff`, 'utf8'))
    }
    for (const version of ['personal-one', 'personal-two']) {
      putModel(path.join(trainingDir, 'versions', version, 'model'), version)
      w(path.join(trainingDir, 'versions', version, 'job.json'), JSON.stringify({ parent: 'old-program-path', version }))
      w(path.join(trainingDir, 'versions', version, 'worker.log'), 'previous worker output\n')
    }
    w(path.join(trainingDir, 'active.json'), JSON.stringify({ version: 'personal-two', trainedThrough: 2, recipeId: 'previous-recipe' }))
    w(path.join(trainingDir, 'diagnostics.jsonl'), '{"stage":"previous-training"}\n')
    const feedback = Array.from({ length: 4 }, (_, i) => ({ seq: i + 1, question: '问题 ' + i, trainingQuery: '检索问题 ' + i,
      points: [{ id: 'A', matchedText: '相关材料', related: true }, { id: 'B', matchedText: '无关材料', related: false }] }))
    w(path.join(trainingDir, 'feedback.jsonl'), feedback.map(r => JSON.stringify(r)).join('\n') + '\n')
    const filesOf = dir => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
      .map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(dir, file), fs.readFileSync(file)] }))
    const savedTraining = filesOf(trainingDir)
    makeNewZip(src, zip, '1.0.2')

    const r = installPackage(install, zip)
    const out = (r.stdout || '') + (r.stderr || '')
    assert.equal(r.status, 0, '升级脚本应当成功退出，实际输出：\n' + out)
    assert.match(out, /已更新：1\.0\.0 → 1\.0\.2/, '应报告后台版本变化')

    // ① 残留必须被清掉
    assert.equal(fs.existsSync(path.join(install, 'builtin', 'knowledge-graph-results.json')), false,
      'builtin\\ 里的旧回退图谱必须清掉（它虽然不再分发，代码却还在读它）')
    assert.equal(fs.existsSync(path.join(install, 'internal', 'run-hidden.vbs')), false, '老隐藏启动脚本必须清掉')
    assert.equal(fs.existsSync(path.join(install, '01-START-CoRead.bat')), false, '老入口必须清掉')
    assert.equal(fs.existsSync(path.join(install, 'unblock.bat')), false, '老排障脚本必须清掉')

    // ② 新版本的文件必须到位（含升级通道本身）
    assert.equal(JSON.parse(fs.readFileSync(path.join(install, 'extension', 'manifest.json'), 'utf8')).version, '1.0.1',
      '版本号应变成新包的')
    assert.equal(fs.readFileSync(path.join(install, 'internal', 'tray.ps1'), 'utf8'), '# new tray', '托盘脚本应是新的')
    assert.equal(fs.readFileSync(path.join(install, 'internal', 'node.exe'), 'utf8'), 'FAKE-NODE-NEW', 'node.exe 应是新的')
    assert.ok(fs.existsSync(path.join(install, 'internal', 'update.ps1')), '更新脚本自己也要跟着更新')
    assert.ok(fs.existsSync(path.join(install, 'Update-CoRead.cmd')), '下次升级的入口要到位')

    // ③ 用户数据一个字节都不许动
    assert.equal(fs.readFileSync(path.join(install, 'data', 'sessions', 'chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES',
      '聊天库必须原样')
    assert.equal(fs.readFileSync(path.join(install, 'data', 'config', 'api-config.json'), 'utf8'), '{"apiKey":"sk-user-secret"}',
      'API 配置（含密钥）必须原样')
    assert.equal(fs.readFileSync(path.join(install, 'data', 'profile', 'portrait.md'), 'utf8'), '# 用户的画像',
      '画像必须原样')
    assert.equal(fs.readFileSync(path.join(install, 'logs', 'tray.log'), 'utf8'), 'user log line\n',
      '日志必须原样（只追加我们自己的 update.log）')
    assert.equal(fs.readFileSync(path.join(install, '我的笔记.txt'), 'utf8'), '放在程序目录里的私人笔记',
      '根目录里用户自己的文件不许删')

    // ④ 留痕：升级日志要写上（出问题时有据可查）
    const log = fs.readFileSync(path.join(install, 'logs', 'update.log'), 'utf8')
    assert.match(log, /update 1\.0\.0 -> 1\.0\.2/, '升级日志应记下后台版本变化')

    assert.deepEqual(filesOf(trainingDir), savedTraining, '全部模型、浮点权重、配置、反馈和登记必须逐字节保留')
    const runtimeDir = path.join(install, 'internal', 'agent', 'models', 'local-training')
    const newBase = path.join(runtimeDir, 'model')
    assert.equal(fs.readFileSync(path.join(runtimeDir, 'python', 'python.exe'), 'utf8'), 'NEW-TRAINING-RUNTIME')
    assert.equal(fs.readFileSync(path.join(newBase, 'model.safetensors'), 'utf8'), 'NEW-GENERIC-BASE')
    const loader = async dir => {
      assert.equal(dir.includes(path.join('versions')), true, '应加载个人模型而非新包通用模型')
      return async texts => ({ tolist: () => texts.map(() => Array.from({ length: 512 }, (_, j) => j === 0 ? 1 : 0)) })
    }
    const embedding = createLocalGraphEmbedding({ trainingDir, checkpointDir: newBase, baseDir: newBase, loader })
    assert.equal(embedding.trainedThrough, 2)
    assert.equal(embedding.checkpointDir, latestModel)
    await embedding.embed(['升级后的检索'])
    let idle = false, workerCalls = 0
    const training = createEmbeddingTraining({ embedding, dir: trainingDir, runtimeDir, minQuestions: 2, canTrain: () => idle,
      runWorker: async jobFile => {
        workerCalls++
        const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
        assert.equal(job.parent, latestModel, '继续训练必须以用户第二轮权重为父模型')
        assert.equal(job.parentRecipeId, 'previous-recipe')
        assert.equal(job.parentFloatWeightHash, createHash('sha256').update(fs.readFileSync(path.join(latestModel, 'model.safetensors'))).digest('hex'))
        assert.deepEqual(job.records.map(r => r.seq), [3, 4], '已训练反馈不能重跑，未训练反馈不能漏掉')
        putModel(job.output, 'personal-three')
      } })
    try {
      assert.equal(training.pendingQuestions, 2)
      idle = true
      assert.equal(await training.trainNow(), true)
      assert.equal(workerCalls, 1)
      assert.equal(embedding.trainedThrough, 4)
      assert.notEqual(embedding.checkpointDir, newBase)
      assert.notEqual(embedding.checkpointDir, latestModel)
      assert.deepEqual(fs.readFileSync(path.join(latestModel, 'model.safetensors')), savedTraining[path.join('versions', 'personal-two', 'model', 'model.safetensors')])
    } finally { await training.close(); embedding.dispose() }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('升级脚本：递进来一个不是 CoRead 包的 zip —— 拒绝，且一个文件都不删', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-update-bad-'))
  const install = path.join(work, 'CoRead')
  const junkSrc = path.join(work, 'junk')
  const zip = path.join(work, 'CoRead-1.0.1-portable.zip')
  try {
    makeOldInstall(install)
    w(path.join(junkSrc, 'hello.txt'), 'not coread')
    const mk = ps(['-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `[System.IO.Compression.ZipFile]::CreateFromDirectory('${junkSrc}', '${zip}')`])
    assert.equal(mk.status, 0, '造垃圾 zip 失败')

    const r = installPackage(install, zip)
    const out = (r.stdout || '') + (r.stderr || '')
    assert.notEqual(r.status, 0, '不是 CoRead 包时必须失败退出')
    assert.match(out, /不像是 CoRead 便携包/, '要说清拒绝的原因')
    // 关键：拒绝发生在"动手之前"，老目录必须还是完整的
    assert.ok(fs.existsSync(path.join(install, 'internal', 'tray.ps1')), '老程序文件不能被删')
    assert.equal(fs.readFileSync(path.join(install, 'data', 'sessions', 'chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES', '数据不能被删')
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('同版本覆盖：明确报告已重新安装、完成时间、文件核对和浏览器生效步骤', () => {
  const scratch = path.join(ROOT, 'test', 'scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const work = fs.mkdtempSync(path.join(scratch, 'update-same-version-'))
  const install = path.join(work, 'CoRead'), src = path.join(work, 'newpkg'), zip = path.join(work, 'CoRead-1.0.1-portable.zip')
  try {
    makeOldInstall(install)
    w(path.join(install, 'extension', 'manifest.json'), JSON.stringify({ version: '1.0.1' }))
    makeNewZip(src, zip)
    const r = installPackage(install, zip)
    const out = (r.stdout || '') + (r.stderr || '')
    assert.equal(r.status, 0, out)
    assert.match(out, /同版本重新安装完成/)
    assert.match(out, /版本号仍为 1\.0\.1；程序文件已重新替换并核对/)
    assert.match(out, /完成时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
    assert.match(out, /校验结果：\d+ 个程序文件与所选更新包一致/)
    assert.match(out, /随包的浏览器扩展已更新/)
    assert.equal(fs.readFileSync(path.join(install, 'extension', 'sidebar.js'), 'utf8'), '// new sidebar')
    assert.match(out, /重新打开阅读器/)
    assert.ok(out.indexOf('[6/6]') < out.indexOf('同版本重新安装完成'))
    assert.equal(fs.readFileSync(path.join(install, 'internal', 'agent', 'index.js'), 'utf8'), '// new agent')
    assert.equal(fs.readFileSync(path.join(install, 'data', 'sessions', 'chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES')
  } finally { fs.rmSync(work, { recursive: true, force: true }) }
})

test('文件存在但内容不一致：不能报告更新完成', () => {
  const scratch = path.join(ROOT, 'test', 'scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const work = fs.mkdtempSync(path.join(scratch, 'update-verify-'))
  const install = path.join(work, 'CoRead'), src = path.join(work, 'newpkg'), zip = path.join(work, 'CoRead-1.0.1-portable.zip')
  try {
    makeOldInstall(install)
    makeNewZip(src, zip)
    const altered = fs.readFileSync(UPDATE_PS1, 'utf8').replace("Step '程序文件已替换'",
      "Step '程序文件已替换'\n[System.IO.File]::WriteAllText((Join-Path $root 'internal\\agent\\index.js'), '// bad agent')")
    const script = path.join(work, 'corrupt-copy.ps1')
    w(script, altered)
    assert.ok(fs.readFileSync(script).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])))
    const r = installPackage(install, zip, { script })
    const out = (r.stdout || '') + (r.stderr || '')
    assert.notEqual(r.status, 0, out)
    assert.match(out, /更新未完成/)
    assert.match(out, /文件不一致或缺失：internal\\agent\\index.js/)
    assert.doesNotMatch(out, /当前已安装版本：|同版本重新安装完成|已更新：/)
    assert.equal(fs.readFileSync(path.join(install, 'data', 'sessions', 'chat.db'), 'utf8'), 'USER-CHAT-DB-BYTES')
  } finally { fs.rmSync(work, { recursive: true, force: true }) }
})

test('升级脚本：agent 已退出但随包 Python 仍运行时，中止替换并保留个人权重', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-update-worker-'))
  const install = path.join(work, 'CoRead'), src = path.join(work, 'newpkg'), zip = path.join(work, 'CoRead-1.0.1-portable.zip')
  let worker
  try {
    makeOldInstall(install)
    const weight = path.join(install, 'data', 'profile', 'embedding-training', 'versions', 'personal', 'model', 'model.safetensors')
    w(weight, 'USER-FLOAT-WEIGHTS')
    makeNewZip(src, zip)
    // 用独立进程模拟遗留训练进程的可执行文件路径，不启动真实训练或接触当前用户目录。
    const python = path.join(install, 'internal', 'agent', 'models', 'local-training', 'python', 'python.exe')
    const ready = path.join(work, 'worker-ready')
    fs.mkdirSync(path.dirname(python), { recursive: true })
    fs.copyFileSync(process.execPath, python)
    worker = spawn(python, ['-e', `require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`], { windowsHide: true, stdio: 'ignore' })
    for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(fs.existsSync(ready), '模拟训练进程须实际启动')
    const r = installPackage(install, zip)
    assert.notEqual(r.status, 0)
    assert.match((r.stdout || '') + (r.stderr || ''), /本地训练进程/)
    assert.equal(fs.readFileSync(path.join(install, 'internal', 'agent', 'index.js'), 'utf8'), '// old agent')
    assert.equal(fs.readFileSync(weight, 'utf8'), 'USER-FLOAT-WEIGHTS')
  } finally {
    if (worker && worker.exitCode === null) {
      const closed = new Promise(resolve => worker.once('close', resolve))
      worker.kill()
      await closed
    }
    fs.rmSync(work, { recursive: true, force: true })
  }
})
