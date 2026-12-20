/**
 * 「额度/鉴权类致命错误」之后的服务可用性探测（2026-12）。
 *
 * 背景：402 余额不足后，旧实现把队列整体停 10 分钟——用户看到报错就去充值，
 * 钱到账了还得干等。这里提供一个很轻的探测：
 *   · DeepSeek（api.deepseek.com）：GET /user/balance，不消耗 token，看 is_available；
 *   · 其它 OpenAI 兼容服务商：发一条 max_tokens=1 的最小对话请求，只看 HTTP 状态。
 * 探测只回答“现在能不能继续”，不写库、不产生失败气泡；恢复后由队列正常重试原提问。
 */

function normalizeBase(apiBase) { return String(apiBase || '').trim().replace(/\/+$/, '') }

function isDeepSeek(base) {
  try { return /(^|\.)deepseek\.com$/i.test(new URL(base).hostname) } catch { return false }
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try { return await fetchImpl(url, { ...options, signal: controller.signal }) }
  finally { clearTimeout(timer) }
}

/**
 * @returns {Promise<{ready: boolean, detail: string}>}
 *   网络/超时错误会抛出，由调用方决定继续等待。
 */
export async function probeQuotaReady({ apiBase, apiKey, model, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const base = normalizeBase(apiBase)
  if (!base || !apiKey) return { ready: false, detail: 'API 未配置' }

  if (isDeepSeek(base)) {
    const resp = await fetchWithTimeout(fetchImpl, `${base}/user/balance`, {
      method: 'GET', headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    }, timeoutMs)
    if (resp && resp.ok) {
      let data = null
      try { data = await resp.json() } catch {}
      if (data && typeof data.is_available === 'boolean') {
        return { ready: data.is_available, detail: data.is_available ? '余额已可用' : '余额仍不足' }
      }
    }
    // 余额接口不可用（非 200 / 结构不认识）→ 落到下面的最小对话请求
  }

  const resp = await fetchWithTimeout(fetchImpl, `${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
  }, timeoutMs)
  const ok = !!(resp && resp.ok)
  return { ready: ok, detail: ok ? '最小请求已通过' : `最小请求 HTTP ${resp ? resp.status : '无响应'}` }
}
