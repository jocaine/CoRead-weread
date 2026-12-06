import fs from 'node:fs'
import path from 'node:path'

const USAGE = '/l3 查看回答流程\n/l3 debug on|off 开关调试记录'
const exists = (file) => { try { return fs.existsSync(file) } catch { return false } }

/**
 * 执行一条 /l3 指令。
 * @param {string} arg 斜杠后面的部分
 * @param {object} p {debugFile, log} 文件路径由调用方给（测试可传临时文件）
 * @returns {{reply:string, mode:string, debug:boolean, changed:boolean}}
 */
export function handleL3Command(arg, { modeFile, debugFile, log = () => {} } = {}) {
  const raw = String(arg || '').trim()
  const [head, ...rest] = raw.split(/\s+/)
  const sub = (head || '').toLowerCase()
  const mode0 = 'tasks'
  const debug0 = exists(debugFile)
  const state = `当前：模式 \`${mode0}\`（提纲 → 检查讨论材料 → 汇总回答）｜调试 ${debug0 ? '**已开**' : '关'}`

  if (!raw) return { reply: `${state}\n\n${USAGE}`, mode: mode0, debug: debug0, changed: false }

  if (sub === 'debug') {
    const want = (rest[0] || '').toLowerCase()
    if (!['on', 'off'].includes(want)) return { reply: `用法：/l3 debug on|off\n\n${state}`, mode: mode0, debug: debug0, changed: false }
    try {
      if (want === 'on') {
        fs.mkdirSync(path.dirname(debugFile), { recursive: true })
        if (!exists(debugFile)) fs.writeFileSync(debugFile, '')
      } else if (exists(debugFile)) {
        fs.unlinkSync(debugFile)
      }
    } catch (e) {
      return { reply: `调试开关没能改（${e.message}）——检查 data\\config 能不能写。`, mode: mode0, debug: debug0, changed: false }
    }
    const on = want === 'on'
    log(`调试 ${on ? '开' : '关'}`)
    return {
      reply: `调试已${on ? '开' : '关'}。${on
        ? '\n下一句**引用到旧知识点**的话，会多出三样东西：\n· 脑图（跑完自动用浏览器打开）\n· 逐字全过程（data\\runtime\\l3-trace\\）\n· 这一轮的输入快照（data\\config\\l3-dump.json）\n⚠️ 里面有你的真实对话，看完记得 /l3 debug off。'
        : '\n不再生成记录与脑图（已经生成的还在 data\\runtime\\l3-trace\\）。'}`,
      mode: mode0, debug: on, changed: true,
    }
  }

  return { reply: `认不出 \`${sub}\`。\n\n${state}\n\n${USAGE}`, mode: mode0, debug: debug0, changed: false }
}
