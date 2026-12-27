import { cleanBookTitle } from './knowledge-graph.js'

const normalize = text => String(text ?? '').normalize('NFKC').replace(/[\s《》]/g, '').toLowerCase()

function bookTitle(title) {
  const name = normalize(cleanBookTitle(title))
  if (!name || name.length > 300) throw Error('需要提供一个有效书名')
  return name
}

// 历史回测只能近似模拟首次开书。首次同书讨论的收口时间是上界，不等于真正的开书时间。
export function selectMotiveHistory(title, index, graph) {
  const name = bookTitle(title)
  const byId = new Map(graph.nodes.map(n => [n.id, n]))
  const sameBook = new Set()
  let before = null
  for (const node of graph.nodes) {
    if (!node.discussions?.some(d => {
      const book = normalize(cleanBookTitle(d.book))
      return book === name || book.startsWith(name + ':') || (name.length >= 4 && book.includes(name))
    })) continue
    sameBook.add(node.id)
    if (node.closedAt > 0) before = Math.min(before ?? Infinity, node.closedAt)
  }
  const mention = text => String(text || '').replace(/\s/g, '').normalize('NFKC').toLowerCase().includes('《' + name + '》')
  const nodes = index.nodes.filter(n => {
    const original = byId.get(n.nodeId)
    if (!original || sameBook.has(n.nodeId)) return false
    if (before && !(n.closedAt > 0 && n.closedAt < before)) return false
    if (original.discussions?.some(d => d.excerpts?.some(e => mention(e.q)))) return false
    return !Object.values(n.aspects).some(items => items.some(item => mention(item.text)))
  })
  return {
    index: { ...index, nodes }, byId,
    history: { available: nodes.length, excluded: index.nodes.length - nodes.length,
      sameBook: sameBook.size, before: before ? new Date(before).toISOString() : null },
  }
}
