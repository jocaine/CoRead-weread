/**
 * NapCat 本机管理接口客户端（CoRead 代管层）
 * 目的：登录二维码、扫码进度、是否已登录，都由 CoRead 后台向 NapCat 读取并在
 * 「工具箱 → QQ」页里显示，用户不再打开 NapCat 的 WebUI，也不需要输入任何管理令牌。
 * 令牌从本机 NapCat 的 config/webui.json 读取；调用凭证仅在本进程内存中缓存。
 */
import fs from 'node:fs'
import crypto from 'node:crypto'

function unwrapData(json) {
  const d = json && json.data
  if (d && typeof d === 'object' && !Array.isArray(d) && Object.prototype.hasOwnProperty.call(d, 'data')) return d.data
  return d
}

export class NapCatClient {
  constructor({ configFile, baseUrl = 'http://127.0.0.1:6099', fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    this.configFile = configFile
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.credential = null
    this.autoLoginUin = ''
    this._autoLoginWarned = false
  }

  async _login() {
    const cfg = JSON.parse(fs.readFileSync(this.configFile, 'utf8'))
    const token = String(cfg && cfg.token || '')
    if (!token) throw new Error('NapCat 管理配置里没有令牌')
    const hash = crypto.createHash('sha256').update(token + '.napcat').digest('hex')
    const json = await this._request('/api/auth/login', { hash }, null)
    if (!json || json.code !== 0 || !json.data || !json.data.Credential) throw new Error((json && json.message) || 'NapCat 管理登录失败')
    this.credential = json.data.Credential
    return this.credential
  }

  async _request(path, body, credential) {
    const headers = { 'Content-Type': 'application/json' }
    if (credential) headers.Authorization = 'Bearer ' + credential
    const resp = await this.fetchImpl(this.baseUrl + path, {
      method: 'POST', headers, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(this.timeoutMs),
    })
    const json = await resp.json().catch(() => null)
    if (!json) throw new Error('NapCat 接口返回了无法识别的内容（HTTP ' + resp.status + '）')
    return json
  }

  async call(path, body = {}, retried = false) {
    const cred = this.credential || await this._login()
    const json = await this._request('/api/' + path, body, cred)
    if (json.code === 0) return unwrapData(json)
    if (!retried && /Unauthorized|revoked|expired/i.test(String(json.message || ''))) {
      this.credential = null
      return this.call(path, body, true)
    }
    throw new Error(json.message || 'NapCat 接口调用失败')
  }

  /**
   * 让 NapCat 记住机器人自己的 QQ，下次代管进程启动时先尝试“快速登录”（用它在本机保存的登录凭据）。
   * 这里只写机器人当前已登录的 uin，不接触个人 QQ，也不保存密码；凭据过期时 NapCat 仍会退回二维码。
   */
  async rememberLoginAccount(uin) {
    const qq = String(uin || '').trim()
    if (!/^[1-9]\d{4,14}$/.test(qq)) return false
    if (this.autoLoginUin === qq) return true
    const current = await this.call('QQLogin/GetQuickLoginQQ', {})
    const saved = typeof current === 'string' ? current : String((current && (current.uin || current.account)) || '')
    if (saved !== qq) await this.call('QQLogin/SetQuickLoginQQ', { uin: qq })
    this.autoLoginUin = qq
    return true
  }

  /**
   * 退出当前机器人、准备改用另一个 QQ 扫码时，让 NapCat 下次启动不要自动登录旧账号。
   * 只清“下次自动登录哪个号”，不删 QQ 本机保存的登录凭据；因此随后还能无扫码恢复原账号。
   */
  async forgetAutoLoginAccount() {
    await this.call('QQLogin/SetQuickLoginQQ', { uin: '' })
    this.autoLoginUin = ''
    return true
  }

  /** 给 QQ 页用：包含二维码内容（需要扫码时）、当前阶段、是否已登录、是否已记住下次自动尝试登录。 */
  async loginStatus() {
    const d = await this.call('QQLogin/CheckLoginStatus', {})
    const info = d && typeof d === 'object' ? d : {}
    let autoLoginSaved = false
    let uin = ''
    if (info.isLogin) {
      try {
        const who = await this.call('QQLogin/GetQQLoginInfo', {})
        uin = String((who && (who.uin || who.account)) || '').trim()
        autoLoginSaved = await this.rememberLoginAccount(uin)
      } catch (e) {
        if (!this._autoLoginWarned) {
          this._autoLoginWarned = true
          console.log('[qq] 暂时没能记住下次自动登录的账号：' + ((e && e.message) || e))
        }
      }
    }
    return {
      isLogin: !!info.isLogin,
      isOffline: !!info.isOffline,
      phase: String(info.loginPhase || ''),
      qrAccepted: !!info.qrLoginAccepted,
      error: String(info.loginError || ''),
      qrcode: typeof info.qrcodeurl === 'string' ? info.qrcodeurl : '',
      autoLoginSaved,
      uin,
    }
  }

  async refreshQr() {
    const d = await this.call('QQLogin/RefreshQRcode', {})
    const info = d && typeof d === 'object' ? d : {}
    return { qrcode: typeof info.qrcodeurl === 'string' ? info.qrcodeurl : '', restarting: !!info.restarting }
  }
}
