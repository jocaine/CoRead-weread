// 编号和正文位置从同一个标记生成。随后仍须交给 validateReadingBite 核对已读问题。
export function bindQuote(section) {
  const marks = [...section.body.matchAll(/\{\{Q:([^{}\s:]+):([1-9]\d*)\}\}/gu)]
  if (marks.length > 1 || section.body.includes('[用户原话]') || section.memories?.length) throw Error('引用必须只用一个提问标记')
  const [mark] = marks
  const body = mark ? section.body.replace(mark[0], '[用户原话]') : section.body
  if (body.includes('{{Q')) throw Error('提问标记不完整')
  return { ...section, body, memories: mark ? [{ id: mark[1], questionId: Number(mark[2]) }] : [] }
}
