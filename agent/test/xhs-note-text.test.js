import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanXhsNoteText, isXhsNoteSource } from '../lib/xhs-note-text.js'
import { resolveReadingSource } from '../lib/guided-reading.js'

const noisy = [
  'Codex 的短期记忆是怎么实现的？先说第一件事，短期记忆到底长什么样。',
  '',
  '< 备忘录',
  '面试官问：',
  'Codex 的短期记忆是怎么实现',
  '的？',
  '你回答：',
  '就是对话里一堆消息，一条条',
  '堆在上下文里，模型就能记住',
  '前面说了啥',
  '恭喜你，出门右拐回家等通知吧。',
  '',
  '< 备忘录',
  'Codex 的短期记忆是怎么实现的？先说第一件事，短期记忆到底长什么样。',
  '',
  '< 备忘录',
  '而且 Codex 有个小心机：每次新请求的开头，都',
  '和上一次请求完全一样。这样 OpenAI 服务端就能',
  '认出来“这一段我算过了”，直接跳过，不重复计',
  '费。这就是 Prompt Caching，说白了就是省钱。',
  '',
  '< 备忘录',
  'and codex keeps the prefix; OpenAI can reuse it.',
  '',
  '© 沉默王二',
  '',
  '这个知识点你学会了吗？想解锁更多 AI 硬核知识，点赞关注，我是二哥，咱们下期见！',
].join('\n')

test('小红书图文 OCR：去界面字、硬折行与跨图重复，去掉结尾广告', () => {
  const cleaned = cleanXhsNoteText(noisy)
  assert.doesNotMatch(cleaned, /< 备忘录|©|点赞关注|解锁更多|下期见/)
  assert.equal((cleaned.match(/Codex 的短期记忆是怎么实现的？/g) || []).length, 1, '重复截图里的同一句只保留一次')
  assert.match(cleaned, /而且 Codex 有个小心机：每次新请求的开头，都和上一次请求完全一样。/)
  assert.match(cleaned, /Prompt Caching，说白了就是省钱。/)
  assert.match(cleaned, /面试官问：\n你回答：/)
  assert.match(cleaned, /前面说了啥\n恭喜你，出门右拐回家等通知吧。/)
  assert.match(cleaned, /and codex keeps the prefix; OpenAI can reuse it\./)
  assert.doesNotMatch(cleaned, /重复截图|点个赞|关注我/)
})

test('小红书图文 OCR：只有界面字与重复内容时不伪造正文；普通正文不被删改', () => {
  assert.equal(cleanXhsNoteText('< 备忘录\n© 作者\n点赞关注'), '')
  const ordinary = '第一段正常正文。\n\n第二段正常正文。'
  assert.equal(cleanXhsNoteText(ordinary), ordinary)
  assert.equal(isXhsNoteSource('https://www.xiaohongshu.com/explore/abc', 'note'), true)
  assert.equal(isXhsNoteSource('https://www.xiaohongshu.com/explore/abc', 'video'), false)
  assert.equal(isXhsNoteSource('https://www.douyin.com/note/123', 'note'), false)
})

test('小红书图文 OCR 清理也发生在深度代读读取正文时', async () => {
  const source = await resolveReadingSource({ scope: 'note', title: '测试笔记', text: noisy,
    sourceUrl: 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa' }, {})
  assert.doesNotMatch(source.text, /< 备忘录|©|点赞关注/)
  assert.match(source.text, /Prompt Caching，说白了就是省钱。/)
  assert.equal(source.scope, '整条笔记')
})
