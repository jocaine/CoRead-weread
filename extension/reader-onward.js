/** 与划选共用页内坐标。每次只取一批文字，不绘制页面。 */
export async function readOnwardChunk(request, { totalPages, pageTextAt }) {
  const page = request.page
  if (!Number.isSafeInteger(page) || page < 1 || page > totalPages ||
      !Number.isSafeInteger(request.offset) || request.offset < 0) throw Error('PDF 阅读位置无效。')
  const src = await pageTextAt(page)
  if (!src || src.total === 0) throw Error('第 ' + page + ' 页没有可读取的文字，已停止代读。')
  if (request.offset >= src.total) throw Error('起点超过本页文字范围，请重新选中起点。')
  const units = []
  let offset = request.offset
  const raw = src.raw ?? src.slice(0, src.total)
  const batchEnd = Math.min(src.total, offset + 1800)
  // 优先在句末分开，超长无标点文本最多 600 个位置一块；坐标仍对应 PDF 原文字流。
  const pieces = raw.slice(offset).matchAll(/[^。！？!?\n]{1,600}[。！？!?」”’]*|[。！？!?」”’\n]+/gu)
  for (const piece of pieces) {
    const end = offset + piece[0].length
    const text = src.slice(offset, end)
    // 单独的换行仍计入坐标，但不交给模型当成一块正文。
    if (text.trim()) units.push({ text, anchor: { page, start: offset, end } })
    offset = end
    if (offset >= batchEnd) break
  }
  const eof = offset === src.total && page === totalPages
  return { units, eof, next: offset < src.total ? { page, offset } : eof ? null : { page: page + 1, offset: 0 } }
}
