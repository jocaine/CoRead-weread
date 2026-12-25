// 侧栏与收藏用的隐藏页面共用扩展自己的数据库。只暂存文字和音频指纹，不保存声音或下载地址。
// 每次重新读取时核对这一段声音，避免换源或原视频被替换后拼入旧字幕。
const STORE = 'parts'
const WEEK = 7 * 86400000

function openParts() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('coread-video-transcription', 1)
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: ['video', 'provider', 'start'] })
      store.createIndex('time', 'time')
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => resolve(req.result)
  })
}

async function transaction(action, mode = 'readwrite') {
  const db = await openParts()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const req = action(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(req?.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

export function forgetParts(video) {
  return transaction(store => store.delete(IDBKeyRange.bound([video], [video, []])))
}

export async function videoParts(video, provider) {
  await transaction(store => {
    const req = store.index('time').openCursor(IDBKeyRange.upperBound(Date.now() - WEEK))
    req.onsuccess = () => {
      const cursor = req.result
      if (cursor) {
        cursor.delete()
        cursor.continue()
      }
    }
  })
  return async (buffer, start, recognize) => {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)).join('.')
    const part = await transaction(store => store.get([video, provider, start]), 'readonly')
    if (part?.hash === hash) return part.result
    const result = await recognize()
    await transaction(store => store.put({ video, provider, start, hash, time: Date.now(), result }))
    return result
  }
}
