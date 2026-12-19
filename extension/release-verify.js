/**
 * 发布清单验签（浏览器扩展与单测共用，不依赖 Node API）。
 *
 * 发版脚本用私钥（RSA-4096）对「清单原始文本的 UTF-8 字节」签名，
 * 私钥对应的公钥写死在 release-public-key.js 里；这里用 Web Crypto 验证。
 * 验签通过只说明这份清单确实由官方私钥签过，不等于安装包安全 ——
 * 还要在下完 zip 后核对它的 SHA-256 与清单一致（由本机更新脚本做）。
 */
import { RELEASE_PUBLIC_KEY_SPKI_B64 } from './release-public-key.js'

export const RELEASE_SIGNATURE_ALGORITHM = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }

/** base64 文本 → 字节数组（容忍换行/空白）。 */
export function base64ToBytes(base64) {
  const clean = String(base64 ?? '').replace(/\s+/g, '')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * 验证清单文本的签名。任何格式问题都当作验签失败（返回 false），不抛出。
 * @param {string} text 清单的原始文本（与服务器上的字节逐字一致，UTF-8）
 * @param {string} signatureBase64 .sig 文件的内容（base64）
 * @param {string} [spkiBase64] 公钥（SPKI DER 的 base64）；默认用内置官方公钥
 */
export async function verifyReleaseSignature(text, signatureBase64, spkiBase64 = RELEASE_PUBLIC_KEY_SPKI_B64) {
  try {
    if (typeof text !== 'string' || !text) return false
    const signature = base64ToBytes(signatureBase64)
    const keyBytes = base64ToBytes(spkiBase64)
    if (!signature.length || !keyBytes.length) return false
    const subtle = globalThis.crypto && globalThis.crypto.subtle
    if (!subtle) return false
    const key = await subtle.importKey('spki', keyBytes, RELEASE_SIGNATURE_ALGORITHM, false, ['verify'])
    const data = new TextEncoder().encode(text)
    return await subtle.verify(RELEASE_SIGNATURE_ALGORITHM, key, signature, data)
  } catch {
    return false
  }
}

/** 清单地址对应的签名文件地址：<清单 URL>.sig。 */
export function signatureUrlFor(url) {
  return String(url || '') + '.sig'
}
