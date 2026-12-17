/**
 * test\scratch\ 占用体检 —— 只统计，不删除。
 *
 * 用法（仓库根）：
 *   node agent/scripts/scratch-size.mjs
 *
 * 为什么要有它：2026-12 清理时，test\scratch\ 攒了 25.88 GB / 136,812 个文件，
 * 其中 18.33 GB 是 157 份模型权重 + 1,941 个 ONNX 副本，2.28 GB 是 5 份解压的
 * Python 运行时。规则见 AGENTS.md 第 7 条：大件用完就清，总量超 2 GB 要报给用户。
 * 本脚本只读不删；删什么由人/会话按规则决定。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DEVDATA_DIR } from '../lib/paths.js'

const SCRATCH_DIR = path.join(DEVDATA_DIR, 'scratch')
const BUDGET_BYTES = 2 * 1024 ** 3
const LARGE_FILE_BYTES = 50 * 1024 ** 2
const LARGE_DIR_BYTES = 200 * 1024 ** 2

const mb = (n) => (n / 1024 ** 2).toFixed(1)

function walk(dir, files, errors) {
  let names
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    errors.push(`${dir}：${e.message}`)
    return
  }
  for (const ent of names) {
    const full = path.join(dir, ent.name)
    if (ent.isSymbolicLink()) continue // 不跟链接/junction，防止绕圈
    if (ent.isDirectory()) walk(full, files, errors)
    else if (ent.isFile()) {
      try {
        files.push({ path: full, size: fs.statSync(full).size })
      } catch (e) {
        errors.push(`${full}：${e.message}`)
      }
    }
  }
}

if (!fs.existsSync(SCRATCH_DIR)) {
  console.log(`没有 ${SCRATCH_DIR}（便携包或全新目录里本来就没有）`)
  process.exit(0)
}

const files = []
const errors = []
walk(SCRATCH_DIR, files, errors)

const total = files.reduce((s, f) => s + f.size, 0)
const topLevel = new Map()
for (const f of files) {
  const rel = path.relative(SCRATCH_DIR, f.path)
  const top = rel.split(path.sep)[0]
  const cur = topLevel.get(top) || { size: 0, count: 0 }
  cur.size += f.size
  cur.count++
  topLevel.set(top, cur)
}

console.log(`位置：${SCRATCH_DIR}`)
console.log(`总量：${mb(total)} MB（${(total / 1024 ** 3).toFixed(2)} GB），${files.length} 个文件`)
console.log(`警戒线：${mb(BUDGET_BYTES)} MB${total > BUDGET_BYTES ? ' —— 已超出' : '（未超出）'}`)
console.log('')
console.log('最大的顶层条目：')
for (const [name, v] of [...topLevel.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 12)) {
  const flag = v.size >= LARGE_DIR_BYTES ? '  ← 大目录（≥200 MB）' : ''
  console.log(`  ${mb(v.size).padStart(9)} MB  ${String(v.count).padStart(6)} 个文件  ${name}${flag}`)
}
console.log('')
const bigFiles = files.filter((f) => f.size >= LARGE_FILE_BYTES).sort((a, b) => b.size - a.size)
if (bigFiles.length > 0) {
  console.log(`大文件（≥50 MB）：`)
  for (const f of bigFiles.slice(0, 20)) {
    console.log(`  ${mb(f.size).padStart(9)} MB  ${path.relative(SCRATCH_DIR, f.path)}`)
  }
  if (bigFiles.length > 20) console.log(`  …另有 ${bigFiles.length - 20} 个`)
}
if (errors.length > 0) {
  console.log('')
  console.log(`读取失败 ${errors.length} 项（统计可能偏小）：`)
  for (const e of errors.slice(0, 5)) console.log(`  ${e}`)
}
