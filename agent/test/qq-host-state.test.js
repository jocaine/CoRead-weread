import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildOtherQqCheckScript, hostStateAlive, isPidRunning } from '../../receiver/qq-host-state.js'

function withState(state, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-qq-host-state-'))
  try {
    const file = path.join(dir, 'qq-host.json')
    if (state !== undefined) fs.writeFileSync(file, typeof state === 'string' ? state : JSON.stringify(state), 'utf8')
    return fn(file)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('QQ 代管存活判断：睡眠唤醒后心跳过期但旧进程还在，不能当成已死再拉第二个', () => {
  const now = 1_800_000_000_000
  const sleeping = { phase: 'running', hostPid: 4321, childPid: 8765, updatedAt: now - 9 * 60 * 60 * 1000 }
  withState(sleeping, (file) => {
    assert.equal(hostStateAlive(file, { now, pidRunning: (pid) => pid === 4321 }), true, '旧 hostPid 仍存活 → 视为在跑')
    assert.equal(hostStateAlive(file, { now, pidRunning: () => false }), false, '旧 hostPid 已退出 → 才允许补拉')
  })
})

test('QQ 代管存活判断：心跳新鲜时按原逻辑视为存活；退出/缺失/坏文件视为不在', () => {
  const now = 1_800_000_000_000
  withState({ phase: 'starting', hostPid: 11, updatedAt: now - 1000 }, (file) => {
    assert.equal(hostStateAlive(file, { now, pidRunning: () => false }), true)
  })
  withState({ phase: 'running', hostPid: 11, updatedAt: now - 60_000 }, (file) => {
    assert.equal(hostStateAlive(file, { now, pidRunning: () => true }), true)
  })
  withState({ phase: 'exited', hostPid: 11, updatedAt: now - 60_000 }, (file) => {
    assert.equal(hostStateAlive(file, { now, pidRunning: () => true }), false, '已标记退出的状态不再算存活')
  })
  withState(undefined, (file) => assert.equal(hostStateAlive(file, { now }), false))
  withState('{坏 JSON', (file) => assert.equal(hostStateAlive(file, { now }), false))
  assert.equal(isPidRunning(process.pid), true)
  assert.equal(isPidRunning(0), false)
  assert.equal(isPidRunning(-1), false)
})

test('识别普通 QQ：排除所有由本项目 NapCat 引导器拉起的 QQ，并兼容带单引号的路径', () => {
  const dir = "D:\\CoRead's data\\qq\\napcat"
  const script = buildOtherQqCheckScript(dir, 2468)
  assert.ok(script.includes("D:\\CoRead''s data\\qq\\napcat\\NapCatWinBootMain.exe"), '路径里的单引号按 PowerShell 规则转义')
  assert.ok(script.includes("Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $bootExe }"))
  assert.ok(script.includes('$boots -notcontains [int]$_.ParentProcessId'), '只数父进程不是自有 NapCat 引导器的 QQ 主进程')
  assert.ok(script.includes('$boots += 2468'), '仍兼容从状态文件读到的 bootPid')
  assert.ok(script.includes("$_.CommandLine -notmatch '--type='"), 'QQ 的渲染/网络子进程不算另一个 QQ')
  assert.ok(buildOtherQqCheckScript(dir, 0).includes('if (0 -gt 0'), '没有状态 bootPid 时不会把 0 当成进程号')
})
