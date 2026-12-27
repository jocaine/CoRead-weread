/**
 * 聊天存储（SQLite，2026-10-02 方案 B）：替代 chat_input.jsonl / chat_output.jsonl / .chat_input_cursor
 * / .chat_input_replied 四件套，成为消息的唯一真源。
 *
 * ── 为什么换（旧结构实测画像）──────────────────────────────────────────────
 * 旧 chat_output.jsonl：63.2 MB / 33168 行，其中 **97.1% 的字节是流式累计快照**
 * （31919 条，平均每条回复 56.3 条；抽样 31527 条是最终回复的前缀 = 零新增信息），
 * 真正"消息"只有 567 条。而且：45% 的记录没有 bookKey；255 个时间戳同毫秒有多条记录
 * （时间戳不是唯一键）；提问与回答分在两个文件里靠时间戳 join。
 * 由此派生出一堆补丁与事故：没有主键 → 只能发明"指纹"去重（其多行格式 bug 就是
 * 2026-09-28 重放 288 条的根因）；删除只能整文件重写 → 与 300ms 轮询撞出"读到空文件"
 * → 游标归零；接收端每 100ms 整读 63 MB（40 小时烧掉约 2700 秒 CPU）；配对只能靠
 * 时间序 + 归属启发式（于是 ⚠️ 错误气泡会被当成"回答"）。
 *
 * ── 新结构 ────────────────────────────────────────────────────────────────
 * 线性日志 → 关系表，键都在库里，不再需要外部记账：
 *   conversations  每个 bookKey / 自由对话一行（含归档墓碑信息）
 *   messages       id 自增主键 = 队列游标；status = pending|streaming|ok|failed；
 *                  reply_to 指向被回答的提问（配对从"推断"变成"引用"）；
 *                  attempts 支持失败重试；book/chapter/selected/refs/payload 各归其列
 *   events         graph-hit 这类非消息事件（不进 messages，不再污染配对）
 *   meta           schema 版本、迁移标记
 * 流式快照**不再落盘**：打字机走进程间瞬态通道（inbox/stream.jsonl，可随时清空），
 * 断线重连由接收端补一条"正在生成"状态。
 *
 * 并发：WAL + busy_timeout，agent 与 receiver 可同时读写（旧结构做不到这一点，
 * 只能靠"原子替换 + 游标 + 指纹"绕）。
 *
 * 只做本机文件 IO；不调模型、不发网络请求。
 */

import fs from 'fs'
import path from 'path'

export const SCHEMA_VERSION = 1
export const DEFAULT_DB_FILE = 'chat.db'

/**
 * 本模块需要的最低 Node 版本。
 * 原因：聊天库用的是 Node 内置的 SQLite（`node:sqlite`），不装任何第三方依赖，
 * 所以 Node 版本就是硬门槛——版本不够时连模块都加载不出来。
 * 版本沿革（官方文档）：
 *   v22.5.0        首次加入，但必须加 --experimental-sqlite 启动参数
 *   v22.13.0/v23.4.0 不再需要那个参数
 *   v24.15.0       进入 release candidate（v24.x LTS 线）
 * 本项目按 >=24 要求，并用本机 v24.15.0 实测。
 */
export const MIN_NODE_MAJOR = 24

export function assertNodeVersion() {
  const major = Number(process.versions.node.split('.')[0])
  if (major >= MIN_NODE_MAJOR) return
  throw new Error(
    `聊天库需要 Node >= ${MIN_NODE_MAJOR}（当前 v${process.versions.node}）。\n` +
    `  原因：数据存在 SQLite 里，用的是 Node 自带的 node:sqlite 模块，不引入第三方依赖。\n` +
    `  旧版 Node 上该模块要么不存在，要么必须加 --experimental-sqlite 启动参数。\n` +
    `  处理：升级 Node 到 ${MIN_NODE_MAJOR} 或更高（当前 LTS 即满足），然后重新运行。`,
  )
}

assertNodeVersion()

// 动态 import：先查版本再加载模块，这样旧版 Node 上看到的是上面那句清晰报错，
// 而不是一句 "Cannot find module 'node:sqlite'"。
const { DatabaseSync } = await import('node:sqlite')

/** 打开（必要时初始化）数据库。 */
export function openChatStore(dbFile, opts = {}) {
  return new ChatStore(dbFile, opts)
}

export class ChatStore {
  /**
   * @param {string} dbFile 数据库文件路径
   * @param {{readonly?: boolean, create?: boolean}} [opts]
   */
  constructor(dbFile, opts = {}) {
    this.file = dbFile
    const readonly = !!opts.readonly
    if (!readonly) fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    const exists = fs.existsSync(dbFile)
    if (!exists && (readonly || opts.create === false)) {
      throw new Error(`聊天库不存在：${dbFile}`)
    }
    this.db = new DatabaseSync(dbFile, readonly ? { readOnly: true } : {})
    if (!readonly) {
      // WAL：读写并发；NORMAL：每事务 fsync 一次（本机单用户足够安全且快得多）
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = NORMAL')
      this.db.exec('PRAGMA busy_timeout = 5000')
      this.db.exec('PRAGMA foreign_keys = ON')
      this.#migrateSchema()
    } else {
      this.db.exec('PRAGMA busy_timeout = 5000')
    }
  }

  #migrateSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        key TEXT PRIMARY KEY,
        title TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',      -- active | archived
        created_at INTEGER,
        updated_at INTEGER,
        archived_at INTEGER,
        archive_memory INTEGER DEFAULT 0,
        archive_graph INTEGER DEFAULT 0,
        note TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,       -- 自增 = 队列游标 + 稳定主键（去重不再需要指纹）
        conv TEXT NOT NULL,                         -- bookKey / 自由对话 key（归属不再是启发式）
        role TEXT NOT NULL,                         -- user | assistant | system
        content TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL,                        -- 毫秒时间戳（与旧文件同口径，便于对照）
        status TEXT NOT NULL DEFAULT 'ok',          -- pending | streaming | ok | failed
        attempts INTEGER NOT NULL DEFAULT 0,
        reply_to INTEGER REFERENCES messages(id),   -- 回答指向提问：配对从推断变引用
        error TEXT,
        book_id TEXT, book_title TEXT, chapter TEXT, chapter_uid TEXT, selected_text TEXT,
        refs TEXT,                                  -- JSON 数组（自由模式引用清单）
        payload TEXT                                -- JSON 对象（/归档 等指令的附加字段）
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conv, ts);
      CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);
      CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        conv TEXT DEFAULT '',
        kind TEXT NOT NULL,
        payload TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
      CREATE TABLE IF NOT EXISTS reading_notes (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (scope, id)
      );
    `)
    const v = this.getMeta('schema_version')
    if (!v) this.setMeta('schema_version', String(SCHEMA_VERSION))
  }

  close() { try { this.db.close() } catch {} }

  // ── meta ────────────────────────────────────────────────────────────────
  getMeta(key) {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key))
    return r ? r.value : null
  }
  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(String(key), String(value))
  }

  // ── 对话 ────────────────────────────────────────────────────────────────
  upsertConversation(key, fields = {}) {
    const k = String(key || '')
    if (!k) return
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO conversations(key, title, status, created_at, updated_at, archived_at, archive_memory, archive_graph, note)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
        status = excluded.status,
        updated_at = excluded.updated_at,
        archived_at = COALESCE(excluded.archived_at, conversations.archived_at),
        archive_memory = excluded.archive_memory,
        archive_graph = excluded.archive_graph,
        note = CASE WHEN excluded.note != '' THEN excluded.note ELSE conversations.note END
    `).run(
      k, String(fields.title || ''), String(fields.status || 'active'),
      Number(fields.createdAt || now), Number(fields.updatedAt || now),
      fields.archivedAt ? Number(fields.archivedAt) : null,
      fields.archiveMemory ? 1 : 0, fields.archiveGraph ? 1 : 0, String(fields.note || ''),
    )
  }
  getConversation(key) {
    return this.db.prepare('SELECT * FROM conversations WHERE key = ?').get(String(key || '')) || null
  }
  listConversations({ status } = {}) {
    if (status) return this.db.prepare('SELECT * FROM conversations WHERE status = ? ORDER BY updated_at DESC').all(String(status))
    return this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all()
  }

  // ── 消息 ────────────────────────────────────────────────────────────────
  /**
   * 插入一条消息。
   * @returns {number} 新消息 id
   */
  insertMessage(m) {
    const info = this.db.prepare(`
      INSERT INTO messages(conv, role, content, ts, status, attempts, reply_to, error,
                           book_id, book_title, chapter, chapter_uid, selected_text, refs, payload)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(m.conv || '_common'),
      String(m.role || 'assistant'),
      String(m.content == null ? '' : m.content),
      Number(m.ts || Date.now()),
      String(m.status || 'ok'),
      Number(m.attempts || 0),
      m.replyTo == null ? null : Number(m.replyTo),
      m.error == null ? null : String(m.error),
      m.bookId == null ? null : String(m.bookId),
      m.bookTitle == null ? null : String(m.bookTitle),
      m.chapter == null ? null : String(m.chapter),
      m.chapterUid == null ? null : String(m.chapterUid),
      m.selectedText == null ? null : String(m.selectedText),
      m.refs == null ? null : JSON.stringify(m.refs),
      m.payload == null ? null : JSON.stringify(m.payload),
    )
    return Number(info.lastInsertRowid)
  }

  updateMessage(id, fields = {}) {
    const sets = []
    const vals = []
    for (const [k, col] of [['status', 'status'], ['error', 'error'], ['attempts', 'attempts'], ['content', 'content'], ['replyTo', 'reply_to'], ['payload', 'payload']]) {
      if (fields[k] !== undefined) { sets.push(`${col} = ?`); vals.push(k === 'payload' && fields[k] != null ? JSON.stringify(fields[k]) : fields[k]) }
    }
    if (!sets.length) return
    vals.push(Number(id))
    this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
  }

  queueVideoReading(message) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db.prepare(
        "SELECT id, ts FROM messages WHERE conv = ? AND role = 'user' AND status = 'pending' AND (json_extract(payload, '$.guidedReading.scope') IN ('video', 'note', 'article') OR json_extract(payload, '$.videoRecommendation.scope') IN ('video', 'note')) ORDER BY id LIMIT 1",
      ).get(message.conv)
      if (existing) {
        this.db.exec('COMMIT')
        return { ...existing, deletedIds: [] }
      }
      const id = this.insertMessage(message)
      if (message.payload?.videoRecommendation) {
        this.db.exec('COMMIT')
        return { id, ts: message.ts, deletedIds: [] }
      }
      // 删掉这条内容的所有旧稿，避免列表回退到更早的一版。提问与普通聊天保留。
      const deletedIds = this.db.prepare(
        "DELETE FROM messages WHERE conv = ? AND role = 'assistant' AND json_extract(payload, '$.guidedReading.scope') IN ('整个视频', '整条笔记', '指定文章') RETURNING id",
      ).all(message.conv).map(row => row.id)
      this.db.exec('COMMIT')
      return { id, ts: message.ts, deletedIds }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  // 必须来自当前视频最近一次成功评分，不能用过期列表触发第二份代读。
  // 已经有基于当前推荐的代读结果时不再重复排队：返回 existingId，由调用方直接打开旧结果。
  // 真正想重读走结果页的「重新代读」（manageReading 的 regenerate），那里是显式覆盖。
  queueDeepVideoReading(conv, recommendationId, ts) {
    if (!Number.isSafeInteger(recommendationId) || recommendationId <= 0) return null
    // 先确认这个编号确实是当前视频最近一次成功评分；之后才允许「已经读过」的判定。
    // 不能先用下面的严格查询：它会把完成后的深度代读提问当成“更新的视频消息”，
    // 结果恰好让去重永远命不中。
    const current = this.db.prepare(`
      SELECT 1 FROM messages a JOIN messages q ON q.id = a.reply_to AND q.conv = a.conv
      WHERE a.conv = ? AND a.id = ? AND a.role = 'assistant' AND a.status = 'ok'
        AND json_type(a.payload, '$.videoRecommendation.score') = 'integer'
        AND q.role = 'user' AND q.status = 'ok' AND json_extract(q.payload, '$.videoRecommendation.scope') IN ('video', 'note')
        AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.conv = q.conv AND newer.id > q.id
          AND newer.role = 'user' AND json_type(newer.payload, '$.videoRecommendation') IS NOT NULL)
    `).get(conv, recommendationId)
    if (!current) return null
    const existing = this.db.prepare(`
      SELECT id FROM messages
      WHERE conv = ? AND role = 'assistant' AND status = 'ok'
        AND json_type(payload, '$.guidedReading') IS NOT NULL
        AND json_extract(payload, '$.guidedReading.deletedAt') IS NULL
        AND id > ?
      ORDER BY id DESC LIMIT 1
    `).get(conv, recommendationId)
    if (existing) return { existingId: Number(existing.id), deletedIds: [] }
    const row = this.db.prepare(`
      SELECT q.payload, a.payload AS recommendationPayload FROM messages a JOIN messages q ON q.id = a.reply_to AND q.conv = a.conv
      WHERE a.conv = ? AND a.id = ? AND a.role = 'assistant' AND a.status = 'ok'
        AND json_type(a.payload, '$.videoRecommendation.score') = 'integer'
        AND q.role = 'user' AND q.status = 'ok' AND json_extract(q.payload, '$.videoRecommendation.scope') IN ('video', 'note')
        AND NOT EXISTS (SELECT 1 FROM messages newer WHERE newer.conv = q.conv AND newer.id > q.id
          AND newer.role = 'user' AND (json_type(newer.payload, '$.videoRecommendation') IS NOT NULL
            OR json_extract(newer.payload, '$.guidedReading.scope') IN ('video', 'note')))
    `).get(conv, recommendationId)
    if (!row) return null
    const { mode, ...request } = JSON.parse(row.payload).videoRecommendation
    if (!request.text?.trim()) return null
    // 把当时那条推荐结论一起带进深读：只有“不推荐且内容质量低于底线”会改为以找漏洞为主线；
    // 只是不适合这位读者的“不推荐”不交给模型当依据，旧推荐没有分项时也按正常帮读处理。
    const advice = JSON.parse(row.recommendationPayload || '{}').videoRecommendation || {}
    const recommendation = {
      recommended: advice.recommended === true,
      ...(Number.isInteger(advice.score) ? { score: advice.score } : {}),
      ...(Number.isInteger(advice.qualityScore) ? { qualityScore: advice.qualityScore } : {}),
      ...(Number.isInteger(advice.personalScore) ? { personalScore: advice.personalScore } : {}),
      ...(typeof advice.qualityComment === 'string' && advice.qualityComment.trim() ? { qualityComment: advice.qualityComment.trim() } : {}),
      ...(typeof advice.personalComment === 'string' && advice.personalComment.trim() ? { personalComment: advice.personalComment.trim() } : {}),
    }
    return this.queueVideoReading({
      conv, role: 'user', content: '视频深度代读\n\n' + request.title, ts, status: 'pending',
      bookId: conv, bookTitle: request.title,
      payload: { guidedReading: { ...request, input: '', recommendation, deepReading: true } },
    })
  }

  getMessage(id) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(id)) || null
  }

  getReply(questionId) {
    const row = this.db.prepare(
      "SELECT * FROM messages WHERE role = 'assistant' AND reply_to = ? ORDER BY id DESC LIMIT 1",
    ).get(Number(questionId))
    return row ? rowToMessage(row) : null
  }

  hasMessage(id) {
    return Boolean(this.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(Number(id)))
  }

  listReadingNotes(scope) {
    return this.db.prepare('SELECT data FROM reading_notes WHERE scope = ? ORDER BY rowid').all(scope).map(r => JSON.parse(r.data))
  }

  /**
   * 这本书已完成的代读结果（阅读器用：重开页面时把覆盖范围标回来）。
   *
   * 只回 role=assistant / status=ok / payload 里带 guidedReading 的行，并且**在 SQL 里就按
   * 书筛掉**：代读结果带着整份原文，若把整本书的消息都读出来再过滤，一份"打开书"就会解析
   * 几十万字。按 id 倒序取最近 limit 条，返回时翻回正序（旧 → 新，与 /history 同一口径）。
   */
  listGuidedReadings(conv, { limit = 100 } = {}) {
    if (!conv) return []
    const rows = this.db.prepare(
      "SELECT * FROM messages WHERE conv = ? AND role = 'assistant' AND status = 'ok' AND payload LIKE '%\"guidedReading\"%' ORDER BY id DESC LIMIT ?",
    ).all(String(conv), Number(limit)).map(rowToMessage)
    return rows.reverse()
  }

  saveReadingNote(scope, note) {
    this.db.prepare('INSERT INTO reading_notes(scope,id,data) VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET data=excluded.data').run(scope, note.id, JSON.stringify(note))
  }
  deleteReadingNote(scope, id) { this.db.prepare('DELETE FROM reading_notes WHERE scope = ? AND id = ?').run(scope, id) }

  /**
   * 手动重试：只允许失败的问题重新入队；重复点击或已经答完时不重复提交，原引用原样保留。
   *
   * 语义是**替换**，不是"再追加一条"：
   *   · 这次重试提交时，就把同一条提问（reply_to）下的失败回复删掉 —— 重试成功后历史里
   *     不该还挂着那条 ⚠️（以前只把提问改回 pending，失败回复留在库里，成功一次就是
   *     "⚠️ + 回答"两条）；
   *   · 重试若再次失败，agent 会写一条新的失败回复；旧的那条已经删了，所以屏幕上始终
   *     只有一条失败提示，不会点一次多一条。
   * 删除与入队放在同一个事务里：要么"旧失败已撤 + 提问重新入队"，要么都不动。
   * 只删同一条提问下的失败回复，别的轮次不碰。
    *
    * 2026-12：提问停在 pending 但挂着失败回复，是「额度/鉴权致命错误后队列暂停」的形态
    * （agent 特意不把提问标成 failed，等探测恢复后自动重试）。此时也要允许手动重试：
    * 刷新 ts 后 agent 会把它当成“用户要求现在再试”，立刻解除暂停。正在处理的提问
    * 不会有挂着 reply_to 的失败回复（提交重试时已删掉）。
   */
  retryFailedReply(replyId) {
    const reply = this.getMessage(replyId)
    if (!reply || reply.role !== 'assistant' || reply.status !== 'failed' || !reply.reply_to) return null
    const questionId = Number(reply.reply_to)
    const user = this.db.prepare("SELECT id, status FROM messages WHERE id = ? AND role = 'user'").get(questionId)
    if (!user || (user.status !== 'failed' && user.status !== 'pending')) return null
    // 重试是这轮的新起点：提问的 timestamp 一并刷新。它是“这一轮”的身份证——
    // 侧栏/视频列表用它算已经等了多久，逐段进度的归属和“停止”信号也按它认轮次；
    // 沿用旧值的话，重试后的运行态一上来就显示“已等 3600 秒”。
    const startedAt = Date.now()
    this.db.exec('BEGIN')
    try {
      this.db.prepare("DELETE FROM messages WHERE role = 'assistant' AND status = 'failed' AND reply_to = ?").run(questionId)
      this.db.prepare("UPDATE messages SET status = 'pending', error = NULL, ts = ? WHERE id = ?").run(startedAt, questionId)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return rowToMessage(this.getMessage(questionId))
  }

  /** 队列：待处理（含失败可重试）的用户消息，按 id 升序 = 到达顺序。 */
  listPending({ limit = 50, includeFailed = false, excludeIds = [] } = {}) {
    const statuses = includeFailed ? "('pending','failed')" : "('pending')"
    const exclude = excludeIds.length ? ' AND id NOT IN (SELECT value FROM json_each(?))' : ''
    return this.db.prepare(
      `SELECT * FROM messages WHERE role = 'user' AND status IN ${statuses}${exclude} ORDER BY id ASC LIMIT ?`,
    ).all(...(exclude ? [JSON.stringify(excludeIds)] : []), Number(limit)).map(rowToMessage)
  }

  /** 按对话取消息（可选增量：sinceId）。 */
  listMessages({ conv, sinceId = 0, limit = 0, roles } = {}) {
    const where = ['id > ?']
    const vals = [Number(sinceId) || 0]
    if (conv) { where.push('conv = ?'); vals.push(String(conv)) }
    if (roles && roles.length) { where.push(`role IN (${roles.map(() => '?').join(',')})`); vals.push(...roles) }
    let sql = `SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id ASC`
    if (limit) { sql += ' LIMIT ?'; vals.push(Number(limit)) }
    return this.db.prepare(sql).all(...vals).map(rowToMessage)
  }

  /**
   * 按「书」取消息（整书会话 + 该书的各章节会话）。
   *
   * 为什么需要它（2026-10-25）：/history 首屏只回**全库最近 500 条**，旧书会被
   * 后面的新消息挤出窗口 —— 侧栏按书过滤后一条不剩，点开就是开场卡，看起来像
   * "记录没了"（实测两本 9 月的书 214 / 107 条，一条都不在窗口里）。
   * 侧栏现在点开某本书时按书补拉一趟，这个方法给出"这本书的全部"。
   *
   * 书与会话的对应关系（messages.conv）：
   *   <base>              整本书的会话
   *   <base>k<章节哈希>    该书的章节会话（2026-08 起）
   * 不能写成 `conv LIKE base || 'k%'`：base 里的 `_` 是 LIKE 的通配符，会多匹配
   * 别的书（`mia_x` 会匹配 `miaXx`）。所以先按已有 conv 精确筛，再用 IN 查。
   *
   * @param {string} bookBase 基础书 ID（不含 k 后缀）
   * @param {{limit?: number}} [opts] limit > 0 时只取最近这么多条（单本也无上限会撑爆侧栏）
   * @returns {Array} 消息对象（字段同 listMessages，按 ts 升序）
   */
  listMessagesForBook(bookBase, { limit = 0 } = {}) {
    const base = String(bookBase || '')
    if (!base) return []
    const keys = Object.keys(this.countByConv()).filter(
      (k) => k === base || (k.startsWith(base) && k.charAt(base.length) === 'k'),
    )
    if (!keys.length) return []
    const rawRows = this.db.prepare(
      `SELECT * FROM messages WHERE conv IN (${keys.map(() => '?').join(',')}) ORDER BY ts ASC, id ASC`,
    ).all(...keys)
    // 回答通常没有重复保存 book_id/book_title。用 reply_to 找回提问的稳定书籍身份，
    // 让历史回放不依赖消息显示顺序，也不受书名变化影响。
    const parentIds = rawRows.filter(r => r.role === 'assistant' && r.reply_to != null).map(r => Number(r.reply_to))
    const parents = new Map()
    if (parentIds.length) {
      const unique = [...new Set(parentIds)]
      const parentRows = this.db.prepare(
        `SELECT id, book_id, book_title, chapter, chapter_uid, selected_text FROM messages WHERE id IN (${unique.map(() => '?').join(',')})`,
      ).all(...unique)
      for (const p of parentRows) parents.set(Number(p.id), p)
    }
    const rows = rawRows.map(r => {
      const m = rowToMessage(r)
      const p = r.reply_to == null ? null : parents.get(Number(r.reply_to))
      if (p) {
        if (!m.bookId && p.book_id) m.bookId = p.book_id
        if (!m.bookTitle && p.book_title) m.bookTitle = p.book_title
        if (!m.chapter && p.chapter) m.chapter = p.chapter
        if (!m.chapterUid && p.chapter_uid) m.chapterUid = p.chapter_uid
        if (!m.selectedText && p.selected_text) m.selectedText = p.selected_text
      }
      return m
    })
    return limit > 0 && rows.length > limit ? rows.slice(-limit) : rows
  }

  /** 全部消息里最大 id（接收端 SSE 增量推送的水位线）。 */
  lastMessageId() {
    const r = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM messages').get()
    return Number(r ? r.n : 0)
  }

  countByConv() {
    const out = {}
    for (const r of this.db.prepare('SELECT conv, COUNT(*) AS n FROM messages GROUP BY conv').all()) out[r.conv] = Number(r.n)
    return out
  }

  /**
   * 配对：每条 user 消息 → 它的回答（assistant/system）。
   * 旧实现靠"user 之后、下一条 user 之前第一条非空 assistant"推断（还会把 ⚠️ 当成回答），
   * 现在优先用 reply_to 直接引用；没有 reply_to 的历史数据按旧规则回退，且默认跳过失败气泡。
   */
  pairReplies({ conv, includeFailedReplies = false } = {}) {
    const rows = conv
      ? this.db.prepare('SELECT * FROM messages WHERE conv = ? AND role IN (\'user\',\'assistant\',\'system\') ORDER BY ts ASC, id ASC').all(String(conv))
      : this.db.prepare("SELECT * FROM messages WHERE role IN ('user','assistant','system') ORDER BY ts ASC, id ASC").all()
    const byId = new Map(rows.map((r) => [Number(r.id), r]))
    const pairs = new Map()   // user message id → reply（已转成消息对象，字段名与旧 JSONL 一致）
    for (const r of rows) {
      if (r.role === 'user') continue
      // `l3 both` 的**对照**那份答案只给用户"同时看两份"用，**不进历史**：它和主答案指向
      // 同一条提问，放进来会把主答案顶掉（pairs 是 Map，后写覆盖先写），下一轮上下文就变成对照那份。
      //
      // 2026-10-27 修：判据从 `=== 'B'` 改成"带 l3variant 就算对照"。当天 A/B 对调过（主 = 新路径 B、
      // 副 = 旧路径 A，标记 `l3variant:'A'`），认死 'B' 就等于把**副**那份当成了主答案——
      // 实测同一轮里 pairs 先写入 B、再被 A 覆盖，下一轮接着聊的成了用户没在看的那一份。
      // 主答案永远不带 l3variant（index.js 只给副的写 payload），所以这条判据两边都成立。
      if (rowVariant(r)) continue
      if (r.reply_to != null && byId.has(Number(r.reply_to))) { pairs.set(Number(r.reply_to), r); continue }
      if (r.status === 'failed' && !includeFailedReplies) continue
      if (String(r.content || '').startsWith('⚠️') && !includeFailedReplies) continue
      // 回退：时间上最近的前一条 user（同一对话内）
      let best = null
      for (const u of rows) {
        if (u.role !== 'user') continue
        if (conv == null && u.conv !== r.conv) continue
        if (Number(u.ts) <= Number(r.ts) && (!best || Number(u.ts) > Number(best.ts))) best = u
      }
      if (best && !pairs.has(Number(best.id))) pairs.set(Number(best.id), r)
    }
    // 统一出口：调用方拿到的是消息对象（timestamp/bookKey/... 与旧 JSONL 同名字段）
    const out = new Map()
    for (const [uid, r] of pairs) out.set(uid, rowToMessage(r))
    return out
  }

  /**
   * 重建某对话的轮次（启动恢复历史用）。2026-11 重写，三条口径都改了，每条都踩过：
   *
   * ① **取数范围由 afterId 决定，不再"固定取最近 N 条"。**
   *    旧实现 ORDER BY id DESC LIMIT 60，注释说是"最近 N 轮"，实际 LIMIT 数的是**消息行**，
   *    60 行 = 30 轮；而恢复调用方以为拿到的是"从第一条开始的整段"，再拿它去跳过"已丢弃
   *    条数"——两个坐标系一减，游标一超过 60（96 轮左右必然发生：预算 99 轮触发一次截尾就
   *    跳 ~118）就 `Math.min` 成 0 条，**整本书的历史在重启后全空**（实测两个游标 148/158
   *    正踩在这条线上）。现在按 afterId 过滤，取多少由调用方的点位决定，不再有魔法数字。
   *
   * ② **界取"回答"的 id，不取提问的 id。**
   *    重试过的提问 id 很老、回答很新；内存里它排在末尾。按提问 id 过滤会把整轮丢掉。
   *
   * ③ **顺序 = 回答落库时间，不按提问 id。**
   *    内存里 hist.push 发生在回答生成完之后（提问失败时那半轮还被 pop 掉、重试成功时再
   *    从末尾推回去），所以"回答时间"才是它在内存里的位置。"提问 id"会把重试轮排回它当初
   *    的位置，导致恢复出来的序列和关掉前不一致（缓存前缀、上下文承接都跟着错）。
   *
   * 另修一处潜伏 bug：旧实现把 pairReplies 已经转好的消息对象又套了一次 rowToMessage，
   * 而 rowToMessage 认的是数据库列名（ts / book_id），转换过的对象上这些字段已改名——
   * 结果是 assistant.timestamp 变成 NaN、bookId/chapter/selectedText 全丢。此前只读 content
   * 所以没暴露，但上面 ③ 的排序要读 timestamp，必须挡住。
   *
   * @param {string} conv 对话 key
   * @param {{afterId?: number, limit?: number, includeFailed?: boolean}} [opts]
   *   afterId：只取「回答 id > afterId」的轮次（0 = 全量）
   *   limit：0 = 不限（默认）。恢复历史必须拿全——上限由 trimHistoryByBudget 按 token 预算管
   * @returns {Array<{user: object, assistant: object}>} 按回答时间升序
   */
  loadTurns(conv, { afterId = 0, limit = 0, includeFailed = false } = {}) {
    const key = String(conv)
    const pairs = this.pairReplies({ conv: key })   // 提问 id → 回答（pairReplies 出口已转成消息对象）
    const users = new Map(
      this.db.prepare("SELECT * FROM messages WHERE conv = ? AND role = 'user'").all(key)
        .map((r) => [Number(r.id), rowToMessage(r)]),
    )
    const turns = []
    for (const [uid, rep] of pairs) {
      // rep 是 pairReplies 转好的消息对象，**不能再套 rowToMessage**（见函数头注释）
      // 只认 assistant：/相处、/归档 这类指令的回执是 role='system' 的库内行，它们由
      // appendChatOutput 直接写库、**从不进内存 hist**（那条路不走 say）。放进恢复结果
      // 就会凭空多出内存里从来没有的条目，和关掉前的状态分叉。
      if (rep.role !== 'assistant') continue
      if (rep.status === 'failed' && !includeFailed) continue
      if (Number(rep.id) <= Number(afterId)) continue     // 这一轮在截尾点之前：在线时已丢弃
      const u = users.get(Number(uid))
      if (!u) continue
      turns.push({ user: u, assistant: rep })
    }
    turns.sort((a, b) => (a.assistant.timestamp - b.assistant.timestamp) || (a.assistant.id - b.assistant.id))
    return limit > 0 ? turns.slice(-limit) : turns
  }

  // ── 事件 ────────────────────────────────────────────────────────────────
  insertEvent({ ts = Date.now(), conv = '', kind, payload = null } = {}) {
    const info = this.db.prepare('INSERT INTO events(ts, conv, kind, payload) VALUES(?,?,?,?)')
      .run(Number(ts), String(conv || ''), String(kind || ''), payload == null ? null : JSON.stringify(payload))
    return Number(info.lastInsertRowid)
  }
  listEvents({ sinceId = 0, limit = 100, kind } = {}) {
    const where = ['id > ?']
    const vals = [Number(sinceId) || 0]
    if (kind) { where.push('kind = ?'); vals.push(String(kind)) }
    const rows = this.db.prepare(`SELECT * FROM events WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`).all(...vals, Number(limit))
    return rows.map((r) => ({ id: Number(r.id), ts: Number(r.ts), conv: r.conv, kind: r.kind, payload: r.payload ? JSON.parse(r.payload) : null }))
  }
  lastEventId() {
    const r = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM events').get()
    return Number(r ? r.n : 0)
  }
  /**
   * 某场对话**最近一条**图命中事件（2026-10-27 加，给 receiver 的 /stack-hits 用）。
   *
   * 用途：图命中只画"当前这一轮真用上的节点"。新写的讨论栈条目自带 `used`（agent 的
   * applyStackTurn 记的），但升级前写的老栈没有——这时退回这条事件里的 hits（它记的正是
   * 那一轮的有效节点），不必等用户再问一轮才修好显示。
   *
   * @param {string} conv 对话 key（= 讨论栈的 bookKey）
   * @returns {{id:number, ts:number, conv:string, payload:object|null}|null}
   */
  latestGraphHit(conv) {
    const row = this.db.prepare(
      `SELECT id, ts, conv, payload FROM events WHERE conv = ? AND kind = 'graph-hit' ORDER BY id DESC LIMIT 1`
    ).get(String(conv || ''))
    if (!row) return null
    let payload = null
    try { payload = row.payload ? JSON.parse(row.payload) : null } catch {}
    return { id: Number(row.id), ts: Number(row.ts) || 0, conv: String(row.conv || ''), payload }
  }

  // ── 删除 ────────────────────────────────────────────────────────────────
  /**
   * 删一场对话的全部消息与事件（事务内，不再整文件重写）。
   *
   * `throughId`（只删 id <= 这个数的消息，2026-12）：给"先收口归档、再删除"用——归档指令
   * 排队期间用户又对同一视频发起新代读，新消息的 id 更大，不能被这次旧归档连带删掉。
   * 事件没有指向消息的外键（只有 ts），按整场删：归档脚本不产事件，留着只会是旧对话的命中。
   */
  deleteConversation(conv, { throughId } = {}) {
    const key = String(conv || '')
    if (!key) return { messages: 0, events: 0 }
    const through = Number(throughId)
    if (Number.isSafeInteger(through) && through > 0) {
      const m = this.db.prepare('DELETE FROM messages WHERE conv = ? AND id <= ?').run(key, through)
      return { messages: Number(m.changes || 0), events: 0 }
    }
    const m = this.db.prepare('DELETE FROM messages WHERE conv = ?').run(key)
    const e = this.db.prepare('DELETE FROM events WHERE conv = ?').run(key)
    return { messages: Number(m.changes || 0), events: Number(e.changes || 0) }
  }

  /**
   * 只删一支视频的深度代读轮次（2026-12-26）。
   *
   * 视频列表的一项现在先有推荐结论，深度代读是之后可选的一步。结果页的「删除代读」
   * 只撤掉 guidedReading 的请求、回答（含失败回复），保留推荐结论和用户自己的普通追问；
   * 列表项因此回到“只有推荐”的状态，不会消失。一项正常情况下只有最新一份深度代读，
   * 旧稿在重读 / 重新生成时已经替换，所以整类清掉不会退回旧版本。
   *
   * 先删回答再删请求：messages.reply_to 有外键，反着删会撞约束；没有剩余消息时
   * 一并清 conversations / events 的壳，避免留下打不开的空项。
   */
  deleteVideoReadings(conv) {
    const key = String(conv || '')
    if (!key) return { removed: 0, deletedIds: [] }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const deletedIds = this.db.prepare(
        "SELECT id FROM messages WHERE conv = ? AND role = 'assistant' AND json_type(payload, '$.guidedReading') IS NOT NULL ORDER BY id",
      ).all(key).map(row => Number(row.id))
      const replies = this.db.prepare(`
        DELETE FROM messages
        WHERE conv = ? AND role = 'assistant'
          AND (json_type(payload, '$.guidedReading') IS NOT NULL
            OR reply_to IN (SELECT id FROM messages WHERE conv = ? AND role = 'user'
                            AND json_type(payload, '$.guidedReading') IS NOT NULL))
      `).run(key, key)
      const requests = this.db.prepare(
        "DELETE FROM messages WHERE conv = ? AND role = 'user' AND json_type(payload, '$.guidedReading') IS NOT NULL",
      ).run(key)
      const left = Number(this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conv = ?').get(key)?.n || 0)
      if (!left) {
        this.db.prepare('DELETE FROM events WHERE conv = ?').run(key)
        this.db.prepare('DELETE FROM conversations WHERE key = ?').run(key)
      }
      this.db.exec('COMMIT')
      return { removed: Number(replies.changes || 0) + Number(requests.changes || 0), deletedIds }
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  /** 删除指定 id 的消息（清理失败气泡等）。 */
  deleteMessages(ids) {
    const list = (ids || []).map(Number).filter(Number.isFinite)
    if (!list.length) return 0
    const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?')
    let n = 0
    this.db.exec('BEGIN')
    try { for (const id of list) n += Number(stmt.run(id).changes || 0); this.db.exec('COMMIT') } catch (e) { this.db.exec('ROLLBACK'); throw e }
    return n
  }

  /**
   * 按对话与类型批量删事件（整场清空用）。
   *
   * ⚠️ 2026-10-27：**停止一轮不要用它**——它会把这整场对话的同类事件全删掉。
   * 只撤某一轮请用 deleteGraphHit(conv, replyToTs)。
   * @param {{conv?: string, kind?: string}} f 按对话与类型过滤（都不给则删全部）
   * @returns {number} 删掉的行数
   */
  deleteEvents({ conv, kind } = {}) {
    const where = []
    const vals = []
    if (conv != null) { where.push('conv = ?'); vals.push(String(conv)) }
    if (kind != null) { where.push('kind = ?'); vals.push(String(kind)) }
    if (!where.length) return 0
    const r = this.db.prepare(`DELETE FROM events WHERE ${where.join(' AND ')}`).run(...vals)
    return Number(r.changes || 0)
  }

  /**
   * 只删**某一轮**写的图命中事件（2026-10-27 修）。
   *
   * 为什么单开一个：`deleteEvents({conv, kind})` 会把这场对话**所有**命中事件删掉——
   * 停止一轮时用了它，等于把整本书的命中历史清空（用户点一次停止，图上亮过的全没了）。
   * 而每条事件里本来就带着 `payload.replyToTs`（见 index.js 的 appendGraphHit），
   * 够精确地认回"这是哪一轮写的"。
   *
   * 为什么不用 SQL 的 json_extract：那个要 SQLite 编译时带 JSON1，本机带了不代表
   * 打包后的 node.exe 也带。事件数量很小（每轮一条），取出来在 JS 里筛最稳。
   *
   * @param {string} conv 对话 key
   * @param {number} replyToTs 那一轮提问落库的 timestamp
   * @returns {number} 删掉的行数（没有匹配就是 0，不要退化成"全删"）
   */
  deleteGraphHit(conv, replyToTs) {
    const ts = Number(replyToTs) || 0
    if (!ts) return 0
    const rows = this.db.prepare(`SELECT id, payload FROM events WHERE conv = ? AND kind = 'graph-hit'`).all(String(conv))
    const ids = []
    for (const r of rows) {
      let p = null
      try { p = r.payload ? JSON.parse(r.payload) : null } catch {}
      if (p && Number(p.replyToTs) === ts) ids.push(Number(r.id))
    }
    if (!ids.length) return 0
    const del = this.db.prepare(`DELETE FROM events WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids)
    return Number(del.changes || 0)
  }

  // ── 统计/维护 ───────────────────────────────────────────────────────────
  stats() {
    const one = (sql) => Number(this.db.prepare(sql).get().n || 0)
    return {
      file: this.file,
      sizeBytes: fs.existsSync(this.file) ? fs.statSync(this.file).size : 0,
      messages: one('SELECT COUNT(*) AS n FROM messages'),
      userMessages: one("SELECT COUNT(*) AS n FROM messages WHERE role='user'"),
      replies: one("SELECT COUNT(*) AS n FROM messages WHERE role='assistant'"),
      systemMessages: one("SELECT COUNT(*) AS n FROM messages WHERE role='system'"),
      pending: one("SELECT COUNT(*) AS n FROM messages WHERE status='pending'"),
      failed: one("SELECT COUNT(*) AS n FROM messages WHERE status='failed'"),
      events: one('SELECT COUNT(*) AS n FROM events'),
      conversations: one('SELECT COUNT(*) AS n FROM conversations'),
    }
  }
  /**
   * 搬运动作（checkpoint）：把暂存本（-wal）里已提交的数据搬回主库（-db），
   * 并把暂存本截断成 0 字节。
   *
   * 为什么要有它：WAL 模式下新数据先写暂存本，主库滞后。搬完之后，
   * 只拷 chat.db 一个文件就是完整的——这是备份的前置动作。
   *
   * 失败不再静默：以前是 `catch {}`，失败了你不知道，会拿到一个不完整的备份。
   * 仍然不抛异常（调用方多为收尾流程），但会返回结果并把原因打到 stderr。
   * @returns {{ok: boolean, busy?: number, log?: number, checkpointed?: number, error?: string}}
   */
  checkpoint({ quiet = false } = {}) {
    try {
      const r = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      const busy = Number(r?.busy || 0)
      const log = Number(r?.log || 0)
      const checkpointed = Number(r?.checkpointed || 0)
      if (busy !== 0) {
        const msg = `暂存本搬运动作未完成：有 ${busy} 个读操作占用，${log} 帧中只搬回 ${checkpointed} 帧`
        if (!quiet) console.error(`⚠️ ${msg}`)
        return { ok: false, busy, log, checkpointed, error: msg }
      }
      if (checkpointed < log) {
        const msg = `暂存本搬运动作未搬完：${log} 帧中只搬回 ${checkpointed} 帧`
        if (!quiet) console.error(`⚠️ ${msg}`)
        return { ok: false, busy, log, checkpointed, error: msg }
      }
      return { ok: true, busy, log, checkpointed }
    } catch (e) {
      if (!quiet) console.error(`⚠️ 暂存本搬运动作失败：${e.message}`)
      return { ok: false, error: e.message }
    }
  }
}

/**
 * 这一行是不是 `l3 both` 模式下那份"只给看、不进历史"的 B 答案。
 * 标记写在 payload 里（`{ l3variant: 'B' }`），不写进正文——正文要原样给人读。
 */
function rowVariant(r) {
  try {
    const p = JSON.parse(r && r.payload ? r.payload : 'null')
    return p && typeof p === 'object' ? p.l3variant : undefined
  } catch { return undefined }
}

/** DB 行 → 消息对象（字段名与旧 JSONL 保持一致，消费者尽量不用改）。 */
export function rowToMessage(r) {
  if (!r) return null
  return {
    id: Number(r.id),
    conv: r.conv,
    role: r.role,
    content: r.content,
    timestamp: Number(r.ts),
    status: r.status,
    attempts: Number(r.attempts || 0),
    replyTo: r.reply_to == null ? null : Number(r.reply_to),
    error: r.error || null,
    bookKey: r.conv,
    bookId: r.book_id || undefined,
    bookTitle: r.book_title || undefined,
    chapter: r.chapter || undefined,
    chapterUid: r.chapter_uid || undefined,
    selectedText: r.selected_text || undefined,
    refs: r.refs ? safeJson(r.refs) : undefined,
    payload: r.payload ? safeJson(r.payload) : undefined,
  }
}
function safeJson(s) { try { return JSON.parse(s) } catch { return undefined } }

/**
 * `/history` 的显示口径：被重试取代的失败回复不再回放（2026-12）。
 *
 * 旧实现里重试只把提问改回 pending，失败回复一直追加。结果一条提问可能同时挂着
 * 「⚠️ 失败」和后来成功的回答（用户报"重试成功后原来的失败显示还在"），重试再失败
 * 一次还会再多一条 ⚠️。新流程在重试提交时就删掉旧失败回复（见 retryFailedReply），
 * 这里再给修补前的旧数据兜底：
 *   · 同一条提问已经有成功回答 → 所有失败回复都不回放（用户要看的是最终结果）；
 *   · 还没有成功回答 → 只回放最新那条失败回复（它仍可点「重试」）。
 * 只处理认得出提问（replyTo 非空）的行；更早的裸失败气泡（没有 replyTo）原样保留。
 *
 * @param {Array<object>} rows `listMessages` / `listMessagesForBook` 出来的消息对象
 * @returns {Array<object>} 过滤后的行（顺序不变）
 */
export function visibleHistoryRows(rows) {
  const answered = new Set()
  const latestFailed = new Map()
  for (const m of rows) {
    if (m.role !== 'assistant' || m.replyTo == null) continue
    const questionId = Number(m.replyTo)
    if (m.status === 'failed') {
      if (!latestFailed.has(questionId) || Number(m.id) > latestFailed.get(questionId)) latestFailed.set(questionId, Number(m.id))
    } else {
      answered.add(questionId)
    }
  }
  return rows.filter((m) => {
    if (m.role !== 'assistant' || m.status !== 'failed' || m.replyTo == null) return true
    const questionId = Number(m.replyTo)
    return !answered.has(questionId) && latestFailed.get(questionId) === Number(m.id)
  })
}
