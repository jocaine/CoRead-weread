import { randomBytes } from 'node:crypto'

const cookie = '__Secure-coread_dashboard'
const lifetime = 12 * 60 * 60
const attributes = '; Path=/analytics/; Secure; HttpOnly; SameSite=Strict'

// 登录状态只保存在进程里。重启、过期或退出后，浏览器里原有的凭证都不能再用。
export function createDashboardSessions(now = Date.now) {
  const expiry = new Map()
  function read(req) {
    const pair = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(cookie + '='))
    return pair?.slice(cookie.length + 1)
  }
  return {
    active(req) {
      const key = read(req)
      if (expiry.get(key) > now()) return true
      expiry.delete(key)
      return false
    },
    signIn(req, res) {
      const time = now()
      expiry.delete(read(req))
      for (const [key, until] of expiry) if (until <= time) expiry.delete(key)
      if (expiry.size >= 128) expiry.delete(expiry.keys().next().value)
      const key = randomBytes(32).toString('base64url')
      expiry.set(key, time + lifetime * 1000)
      res.setHeader('Set-Cookie', cookie + '=' + key + attributes + '; Max-Age=' + lifetime)
    },
    signOut(req, res) {
      expiry.delete(read(req))
      res.setHeader('Set-Cookie', cookie + '=' + attributes + '; Max-Age=0')
    },
  }
}
