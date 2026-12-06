import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { handleL3Command } from '../lib/l3-cmd.js'
test('旧模式指令不再生效，残留旧配置也不能改变当前流程', t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'coread-mode-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const files={modeFile:path.join(dir,'mode'),debugFile:path.join(dir,'debug')}
 fs.writeFileSync(files.modeFile,'full')
 for(const mode of ['full','off','both','tasks']) {
  const result=handleL3Command(mode,files)
  assert.equal(result.changed,false)
  assert.equal(result.mode,'tasks')
 }
 assert.match(handleL3Command('',files).reply,/tasks/)
 assert.equal(handleL3Command('debug on',files).debug,true)
 assert.equal(handleL3Command('debug off',files).debug,false)
 assert.equal(fs.readFileSync(files.modeFile,'utf8'),'full')
})
