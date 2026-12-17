// 封面资料跟对话放在同一个本机数据库，卸载扩展不会清掉。
export function syncVideoMeta(db, entries = {}, { onlyMissing = false } = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS video_meta (key TEXT PRIMARY KEY, payload TEXT NOT NULL)')
  const read = db.prepare('SELECT payload FROM video_meta WHERE key = ?')
  const write = db.prepare('INSERT OR REPLACE INTO video_meta (key, payload) VALUES (?, ?)')
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [key, value] of Object.entries(entries || {})) {
      if (!/^(BV[0-9A-Za-z]+|xhs_[0-9a-f]{24}|dy_(?:\d{15,25}|feed_[a-f0-9]{24}))$/.test(key) || !value || typeof value !== 'object') continue
      const prev = JSON.parse(read.get(key)?.payload || '{}')
      const next = { ...prev }
      const cover = typeof value.cover === 'string' && value.cover.length <= 8192 && /^https?:\/\//.test(value.cover) ? value.cover : ''
      const owner = typeof value.owner === 'string' ? value.owner.slice(0, 300) : ''
      const duration = Number(value.duration)
      for (const [field, val] of Object.entries({ cover, owner, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 })) {
        if (val && (!onlyMissing || !prev[field])) next[field] = val
      }
      if (Object.keys(next).length) write.run(key, JSON.stringify(next))
    }
    db.exec('COMMIT')
  } catch (error) { db.exec('ROLLBACK'); throw error }
  return Object.fromEntries(db.prepare('SELECT key, payload FROM video_meta').all().map(row => [row.key, JSON.parse(row.payload)]))
}

export function syncVideoViewed(db, ids = []) {
  db.exec('CREATE TABLE IF NOT EXISTS video_viewed (id INTEGER PRIMARY KEY)')
  const write = db.prepare("INSERT OR IGNORE INTO video_viewed (id) SELECT id FROM messages WHERE id = ? AND conv GLOB 'video_*' AND role = 'assistant'")
  for (const id of Array.isArray(ids) ? ids : []) {
    if (Number.isSafeInteger(Number(id)) && Number(id) > 0) write.run(Number(id))
  }
  return db.prepare('SELECT v.id FROM video_viewed v JOIN messages m ON m.id = v.id').all().map(row => row.id)
}
