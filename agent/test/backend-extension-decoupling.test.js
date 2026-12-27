// 2026-12-27 前后端拆分：后台可以引用 extension/shared/（两边共用的唯一一份，打包时复制进包），
// 但不得引用 extension/ 下其它文件（那些是前端专用，后台自己的逻辑放 agent/lib/）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../..')
const skip = new Set(['test', 'tests', 'node_modules', 'vendor', 'build', 'speech-runtime', 'models'])
const bad = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skip.has(entry.name)) walk(path.join(dir, entry.name))
    } else if (/\.(m?js|cjs)$/.test(entry.name)) {
      const file = path.join(dir, entry.name)
      const text = fs.readFileSync(file, 'utf8')
      if (/(?:from|import|require)\s*\(?\s*['"][^'"]*extension\/(?!shared\/)[^'"]+\.js['"]/.test(text)) {
        bad.push(path.relative(root, file).replaceAll('\\', '/'))
      }
    }
  }
}
for (const dir of ['agent', 'receiver']) walk(path.join(root, dir))

test('后台只引用 extension/shared/，不引用前端专用文件', () => {
  assert.deepEqual(bad, [], '后台只能引用 extension/shared/ 下的共用模块：' + bad.join(', '))
})
