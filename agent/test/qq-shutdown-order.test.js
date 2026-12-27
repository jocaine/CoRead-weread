// 托盘退出顺序回归（2026-12-26）
// 现象：退出 CoRead 后约 1 秒，receiver 的 QQ 巡检把刚停掉的 QQ 代管又拉了起来并快速登录；
// 随后托盘 8 秒超时把它强杀，用户 20:38 重新打开时又一次快速登录。两次登录只隔 57 秒。
// 这里盯住真实托盘脚本的顺序：必须先停 receiver，再停 QQ 代管。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const source = fs.readFileSync(path.join(ROOT, 'installer/launcher/tray.ps1'), 'utf8')

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start + startMarker.length)
  assert.ok(start >= 0, '找不到 ' + startMarker)
  assert.ok(end > start, '找不到 ' + endMarker)
  return source.slice(start, end)
}

test('退出 CoRead 时先停 receiver，再停 QQ 代管，不给 QQ 巡检留下重新拉起代管的空档', () => {
  const stopAll = sliceBetween('function Stop-All', 'function Get-Status')
  // 只看实际执行的命令行，避免把注释里提前提到的函数名当成调用。
  const calls = stopAll.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
  const iReceiver = calls.findIndex((line) => /^Stop-Receiver\b/.test(line))
  const iQqHost = calls.findIndex((line) => /^Stop-QqHost\b/.test(line))
  assert.ok(iReceiver >= 0, 'Stop-All 里应调用 Stop-Receiver')
  assert.ok(iQqHost >= 0, 'Stop-All 里应调用 Stop-QqHost')
  assert.ok(iReceiver < iQqHost, 'Stop-Receiver 必须在 Stop-QqHost 之前')
  assert.equal(calls.filter((line) => /^Stop-Receiver\b/.test(line)).length, 1, 'Stop-Receiver 应只调用一次')
})

test('Stop-Receiver 只认 receiver/index.js（不能把 receiver/qq-host.js 也杀了），并等它退出', () => {
  const fn = sliceBetween('function Stop-Receiver', 'function Stop-QqHost')
  assert.match(fn, /\$ReceiverScript/, '按托盘自己的 receiver 入口路径筛进程，兼容便携包和开发布局')
  assert.match(fn, /Stop-Process/, '应结束匹配到的 receiver 进程')
  assert.doesNotMatch(fn, /\*receiver\*/, '不能只用宽松的 *receiver*，那会连 receiver\\qq-host.js 一起匹配')
  assert.match(fn, /while\s*\(/, '杀完应等一下，确认 receiver 确实消失再停 QQ 代管')
})
