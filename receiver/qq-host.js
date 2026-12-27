/**
 * CoRead 的 NapCat 后台代管进程（隐藏窗口，以当前普通用户身份运行）。
 * 由 receiver 在「启用随身共读」时直接启动；它只做三件事：
 *   1) 用已安装的 QQ 启动 NapCatShell（无控制台窗口，输出写 logs\qq-host.log 与 napcat.log）；
 *   2) 在运行目录写心跳，让 CoRead 知道它在跑；二维码/令牌都由 receiver 直接向 NapCat 本机接口取；
 *   3) 看到 stop-request 文件或被终止时，仅结束它自己拉起的 NapCat 进程树，不碰用户其它 QQ。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileAtomic } from '../agent/lib/atomic-write.js'
import { buildQqHostEnv } from './qq-host-env.js'

const args = Object.fromEntries(process.argv.slice(2).map((x) => { const i = x.indexOf('='); return [x.slice(0, i), x.slice(i + 1)] }))
for (const k of ['napcatDir', 'runtimeDir', 'logFile']) if (!args[k]) { process.stderr.write('missing ' + k + '\n'); process.exit(2) }
const napcatDir = args.napcatDir
const runtimeDir = args.runtimeDir
const logFile = args.logFile
fs.mkdirSync(runtimeDir, { recursive: true }); fs.mkdirSync(path.dirname(logFile), { recursive: true })
const stopFile = path.join(runtimeDir, 'qq-stop-request')
try { fs.unlinkSync(stopFile) } catch {}
const log = (s) => { try { fs.appendFileSync(logFile, '[' + new Date().toISOString() + '] ' + s + '\n') } catch {} }

function findQQ() {
  for (const key of ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ']) {
    const r = spawnSync('reg.exe', ['query', key, '/v', 'UninstallString'], { encoding: 'utf8', windowsHide: true })
    const m = r.status === 0 && String(r.stdout || '').match(/REG_(?:EXPAND_)?SZ\s+(.+)/)
    if (m) { const exe = path.join(path.dirname(m[1].trim().replace(/^"|"$/g, '')), 'QQ.exe'); if (fs.existsSync(exe)) return exe }
  }
  for (const p of ['D:\\qq\\Tencent\\QQNT\\QQ.exe', 'C:\\Program Files\\Tencent\\QQNT\\QQ.exe', 'C:\\Program Files (x86)\\Tencent\\QQNT\\QQ.exe']) if (fs.existsSync(p)) return p
  return ''
}

const boot = path.join(napcatDir, 'NapCatWinBootMain.exe')
const hook = path.join(napcatDir, 'NapCatWinBootHook.dll')
const qq = args.qqExe && fs.existsSync(args.qqExe) ? args.qqExe : findQQ()
if (!fs.existsSync(boot) || !fs.existsSync(hook)) { log('NapCat 组件不完整：' + napcatDir); process.exit(3) }
if (!qq) { log('没有找到已安装的 QQ.exe'); process.exit(4) }
log('隐藏启动 NapCat：' + napcatDir + '，QQ：' + qq)
const outFd = fs.openSync(path.join(path.dirname(logFile), 'napcat.out.log'), 'a')
const errFd = fs.openSync(path.join(path.dirname(logFile), 'napcat.err.log'), 'a')
// 环境变量除了 NapCat 入口，还要把 QQ 的用户数据目录隔离到 data\qq\runtime\qq-profile，
// 否则会和电脑上日常用的桌面 QQ 共用同一份登录库，导致快速登录经常失效。见 qq-host-env.js。
const napcatEnv = buildQqHostEnv({ runtimeDir, napcatDir })
log('QQ 数据隔离目录：' + napcatEnv.USERPROFILE)
const child = spawn(boot, [qq, hook], { cwd: napcatDir, env: napcatEnv, windowsHide: true, stdio: ['ignore', outFd, errFd] })
const stateFile = path.join(runtimeDir, 'qq-host.json')
// 每秒心跳用原子替换：直接覆盖会先截断旧文件，receiver 恰好此时读到空/半截 JSON，就会误判代管进程没活着。
const writeState = (phase, extra = {}) => { try { writeFileAtomic(stateFile, JSON.stringify({ phase, hostPid: process.pid, childPid: child.pid || 0, updatedAt: Date.now(), ...extra })) } catch {} }
writeState('starting')
child.on('exit', (code) => { log('NapCat 引导进程退出 code=' + code); writeState('exited', { code }); setTimeout(() => process.exit(0), 1500) })
child.on('error', (e) => { log('启动失败：' + e.message); writeState('error', { error: e.message }); process.exit(1) })
let ticks = 0
const timer = setInterval(() => {
  ticks++
  if (fs.existsSync(stopFile)) { log('收到停止请求，只结束本次拉起的 NapCat 进程树'); try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }) } catch {} try { fs.unlinkSync(stopFile) } catch {} try { child.kill() } catch {} setTimeout(() => process.exit(0), 1000); return }
  writeState('running')
}, 1000)
process.on('SIGTERM', () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }) } catch {} process.exit(0) })
