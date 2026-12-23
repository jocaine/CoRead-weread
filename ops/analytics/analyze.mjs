// 管理电脑上的 AI 用本命令读取共读统计。直接执行 --help 不需要网络。
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { flags, plan, QueryError, schema } from './reports/options.mjs'

const help = [
  '共读统计 · 只读查询。默认查询北京时间最近 7 个完整自然日，返回一份 JSON（程序可直接读取的汇总表）。',
  'node ops/analytics/analyze.mjs --catalog                 查看有数据的日期、扩展版本与可选功能',
  'node ops/analytics/analyze.mjs --days 7 --compare previous   与前 7 天比较',
  'node ops/analytics/analyze.mjs --days 1 --include-today  只看今天截至现在',
  'node ops/analytics/analyze.mjs --from 2026-12-01 --to 2026-12-15 --mode question --by day',
  'node ops/analytics/analyze.mjs --mode chapter --version 2.0.8 --compare 2.0.7',
  '日期包含首尾，最长 366 天。--by day 按天拆分，--by version 按扩展版本拆分。',
  '--mode 选择 all 全部、newcomer 新人、question 书籍问答、selection 选段代读、onward 从这里替我读、chapter 代读整章、favorite 自动代读。',
  '--version 按发起时的扩展版本筛选，unknown 代表缺少版本号。--compare previous 对比前一个等长时段。',
  '只使用本机已有的 SSH（服务器加密连接），不需要看板密码。没有记录时先看 coverage 和 warnings，不能认定发生了流失。',
].join('\n')

// 远程程序和主机均固定。筛选条件仅经标准输入传递，不拼进命令行，不允许指定文件或任意查询语句。
const remote = 'cd /home/ubuntu/coread-analytics && exec /usr/bin/node --permission' +
  ' --allow-fs-read=./reports --allow-fs-read=./summary.mjs --allow-fs-read=./event-source.mjs' +
  ' --allow-fs-read=./data/events.ndjson reports/read.mjs'
const sshOptions = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
  '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', 'ubuntu@aipitabox.site', remote,
]

export function parseOptions(args) {
  const options = Object.fromEntries(Object.entries(flags).map(([key, type]) => [key, { type }]))
  options.help = { type: 'boolean', short: 'h' }
  let parsed
  try { parsed = parseArgs({ args, options, tokens: true, allowPositionals: false, strict: true }) }
  catch { throw new QueryError('参数无法识别，请用 --help 查看。') }
  const { values, tokens } = parsed
  if (tokens.length !== Object.keys(values).length) throw new QueryError('请勿重复指定参数。')
  if (!values.help) plan(values)
  return values
}

export function analyze(args, run = spawnSync) {
  const query = parseOptions(args)
  if (query.help) return help
  const binary = process.platform === 'win32' ? process.env.SystemRoot + '\\System32\\OpenSSH\\ssh.exe' : 'ssh'
  const result = run(binary, sshOptions, {
    windowsHide: true, shell: false, input: JSON.stringify(query), encoding: 'utf8',
    timeout: 45000, maxBuffer: 2 * 1024 * 1024,
  })
  if (result.error || result.status === 255) {
    throw new QueryError('服务器连接失败，请检查网络和这台电脑的 SSH 登录配置。未取得统计结果。')
  }
  let report
  try { report = JSON.parse(result.stdout) } catch {}
  if (report?.schema !== schema || typeof report.ok !== 'boolean') {
    throw new QueryError('服务器未返回兼容的统计报告，请核对查询工具版本。')
  }
  if (result.status !== 0 || !report.ok) throw new QueryError(report.error || '统计查询失败。')
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = analyze(process.argv.slice(2))
    console.log(typeof result === 'string' ? result : JSON.stringify(result))
  } catch (error) {
    console.error(JSON.stringify({ ok: false, schema, error: error instanceof QueryError ? error.message : '查询失败。' }))
    process.exitCode = 1
  }
}
