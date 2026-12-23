// 只在统计服务器上运行。标准输入是筛选条件，标准输出只有汇总或固定的错误信息。
import { open } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { eventsFile } from '../event-source.mjs'
import { createReport } from './aggregate.mjs'
import { QueryError, schema } from './options.mjs'

async function readQuery() {
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk
    if (input.length > 2048) throw new QueryError('查询过长。')
  }
  try { return JSON.parse(input) }
  catch { throw new QueryError('查询格式有误。') }
}

async function readReport() {
  const query = await readQuery()
  if (!process.permission || process.permission.has('fs.write') || process.permission.has('child')) {
    throw new QueryError('只读运行限制未启用，已停止查询。')
  }
  const file = await open(eventsFile, 'r')
  try {
    // 固定截止字节，读取时新追加的批次统一留到下次查询。逐行读取，不传输原始文件。
    const { size } = await file.stat()
    const report = createReport(query)
    if (size) {
      const stream = file.createReadStream({ end: size - 1, autoClose: false, encoding: 'utf8' })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      for await (const line of lines) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch { row = null }
        report.observeRow(row)
      }
    }
    return report.finish()
  } finally { await file.close() }
}

try {
  console.log(JSON.stringify(await readReport()))
} catch (error) {
  console.log(JSON.stringify({ ok: false, schema, error: error instanceof QueryError ? error.message :
    '统计记录暂时无法读取，不能将读取失败当成零记录。' }))
  process.exitCode = 1
}
