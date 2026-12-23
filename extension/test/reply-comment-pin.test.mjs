import vm from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const js = readFileSync(new URL('../reply-comments.js', import.meta.url), 'utf8')
const sidebarJs = readFileSync(new URL('../sidebar.js', import.meta.url), 'utf8')
const html = readFileSync(new URL('../sidebar.html', import.meta.url), 'utf8')

test('朗读操作行脱离文档流只淡入淡出，选区浮层开着时仍钉住可见', () => {
  // 2026-12-17 用户实报：划线松手后按钮出现，鼠标刚移上去画面一抖、按钮消失；
  // 另一个问题：朗读按钮悬停展开会把整条消息撑高，画面上下移动。
  // 现在 .reply-actions 绝对定位在气泡右侧外面、紧贴边框，只切换 opacity / pointer-events，不再改高度。
  const actions = html.match(/\.reply-actions\s*\{([^}]*)\}/)?.[1] || ''
  assert.match(actions, /position:\s*absolute/)
  assert.match(actions, /left:\s*calc\(100% \+ 6px\)/)
  assert.match(actions, /right:\s*auto/)
  assert.match(actions, /bottom:\s*4px/)
  assert.match(actions, /opacity:\s*0/)
  assert.match(actions, /pointer-events:\s*none/)
  assert.doesNotMatch(actions, /max-height|margin-top|overflow:\s*hidden/)
  assert.match(html, /\.msg-assistant\s*\{[^}]*position:\s*relative/)
  assert.match(html, /\.msg-assistant \.bubble\s*\{[^}]*position:\s*relative/, '朗读按钮以气泡本身为定位参照，才能贴回气泡')
  assert.doesNotMatch(html, /\.msg-assistant \.bubble:has\(> \.reply-actions\)/, '不能为了按钮给气泡增加内边距或收窄正文')
  assert.match(sidebarJs, /function syncReplyJumpAvoidance\(\)/, '只检测真实重叠，不移动朗读按钮')
  assert.match(sidebarJs, /classList\.toggle\('is-yielding-reply', overlap\)/)
  assert.doesNotMatch(sidebarJs, /actions\.style\.(top|bottom)\s*=/, '朗读按钮位置固定，不随滚动或碰撞上下跳')
  assert.match(sidebarJs, /bubble\.addEventListener\('pointerenter', scheduleReplyJumpAvoidance\)/)
  assert.match(sidebarJs, /bubble\.addEventListener\('pointerleave', scheduleReplyJumpAvoidance\)/)
  assert.match(html, /#jump-fab\.is-yielding-reply,[\s\S]*?\{\s*opacity:\s*0;\s*pointer-events:\s*none;\s*\}/, '只在朗读按钮确实重叠时让跳转条暂避')
  assert.match(html, /\.msg-assistant:hover \.reply-actions,[\s\S]*?\.msg-assistant\.reply-comments-open \.reply-actions,[\s\S]*?\{\s*opacity:\s*1;\s*pointer-events:\s*auto;\s*\}/)
  assert.match(js, /function pinActions\(message\)/)
  assert.match(js, /panel\.hidden = false\n\s+pinActions\(bubble\.closest\('\.msg-assistant'\)\)/)
  assert.match(js, /pinnedActions\?\.classList\.remove\('reply-comments-open'\)/)
})

test('评论输入即时写回注释：直接点角标/发送也不丢；取消或 Esc 恢复打开时的原值', () => {
  assert.match(js, /function syncEditorComment\(\)/)
  assert.match(js, /commentInput\.addEventListener\('input', \(\) => \{\n\s*if \(syncEditorComment\(\)\) persistDrafts\(\)/)
  assert.match(js, /function cancelEditor\(\)[\s\S]*?editing\.comment = editingBefore[\s\S]*?closeEditor\(\)/)
  assert.match(js, /editing = entry; editingBefore = entry\.comment \|\| ''; commentInput\.value = entry\.comment \|\| ''/)
  assert.match(js, /if \(event\.key === 'Escape'\) \{ event\.preventDefault\(\); cancelEditor\(\) \}/)
})

test('朗读时提问条保留点击能力，碰到停止按钮才换位置，停止后恢复',()=>{
  assert.doesNotMatch(html,/body:has\(\.reply-speak\[aria-pressed="true"\]\) #jump-fab/)
  const classes = new Set()
  let y = 340, active = true
  const jump = {
    classList:{remove:(...names)=>names.forEach(n=>classes.delete(n)),add:n=>classes.add(n),
      toggle:(n,on)=>on?classes.add(n):classes.delete(n)},
    getBoundingClientRect:()=>({left:300,right:330,width:30,top:220,bottom:580,height:360})
  }
  const button = {closest:()=>({querySelector:()=>button}),
    getBoundingClientRect:()=>({left:298,right:326,width:28,height:28,top:y,bottom:y+28})}
  const sync = vm.runInNewContext(sidebarJs.slice(sidebarJs.indexOf('function syncReplyJumpAvoidance()'),
    sidebarJs.indexOf('function scheduleReplyJumpAvoidance()'))+'\nsyncReplyJumpAvoidance',{
    window:{innerHeight:800},document:{getElementById:()=>jump,querySelector:q=>active && q.includes('aria-pressed')?button:null}
  })
  sync(); assert.deepEqual([...classes],['below-speech'])
  y=600; sync(); assert.equal(classes.size,0)
  y=410; sync(); assert.deepEqual([...classes],['above-speech'])
  active=false; sync(); assert.equal(classes.size,0)
})
