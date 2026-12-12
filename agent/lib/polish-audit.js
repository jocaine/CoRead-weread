import fs from 'fs'
import path from 'path'
import { POLISH_AUDIT_FILE } from './paths.js'

/**
 * 视频字幕润色的改动台账（2026-12-09 用户定）。
 *
 * 为什么要有：字幕润色是"模型改用户要读的原文"，而一条改动该不该收，现在靠几条机械规则
 * （删字白名单、改动间距、不许插字）。规则是拍脑袋定的，得拿真实数据回来核对。这里把
 * **模型每一次改字尝试**都记下来——收下的、被拒的都记——原始行、模型给的行、改动明细
 * （哪几个字换了/删了/加了）、为什么收/拒。事后可以直接看"白名单拦掉的删除里有多少其实
 * 是对的""被拒的改动有多离谱"。
 *
 * 为什么单独一个文件：logs 会被重启覆盖/滚动，而这里要能拿原始行复原；放 data/runtime/
 * （可随时删）不占正式数据。文件超过 1 MB 只留最近 400 条，免得长视频审计把盘写满。
 * 写失败一律吞掉：审计是旁路，不许影响代读本身。
 */
const MAX_BYTES = 1024 * 1024
const KEEP_LINES = 400

export function appendPolishAudit(entries, file = POLISH_AUDIT_FILE) {
  const rows = (Array.isArray(entries) ? entries : []).filter(Boolean)
  if (!rows.length) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    if (fs.statSync(file).size > MAX_BYTES) {
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
      fs.writeFileSync(file, lines.slice(-KEEP_LINES).join('\n') + '\n')
    }
  } catch {}
}
