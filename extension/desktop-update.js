// Windows 桌面程序（后台）的下载源与版本清单。
//
// 为什么不再用 GitHub：国内直连 github.com / api.github.com 经常不通。发版时由
// .github/workflows/release.yml 把便携包、按扩展版本分开的配套清单和 latest.json
// 传到阿里云 OSS；扩展只认下面这个域名。换域名或换存储时改这里，并同步
// manifest.json 的 host_permissions。
//
// “每个扩展版本配哪个 Windows 程序”存在 releases/extensions/<扩展版本>.json，
// 扩展拿自己 manifest 的版本号去取对应的那一份。这样 Windows 程序继续发新版时，
// 已有配套清单的扩展仍然只会看到自己配套的那个版本；只有它那份清单被更新才变化。
// 只认 latest.json 的旧版扩展（2.0.1 及更早）仍由 latest.json 得到最新 Windows 程序。
import { verifyReleaseSignature, signatureUrlFor } from './release-verify.js'

const releaseBase = 'https://coread-real.oss-cn-beijing.aliyuncs.com/releases/'
const versionPattern = /^\d+\.\d+\.\d+$/
const sha256Pattern = /^[0-9a-f]{64}$/

// 便携包的命名规则同时是发版脚本的约定（installer/publish/index.mjs）。
// 两边必须一致，否则清单校验会直接失败，用户看不到“下载”按钮。
export function portablePackageName(version) {
  return 'CoRead-' + version + '-portable.zip'
}

export function compareVersions(first, second) {
  const right = second.split('.').map(Number)
  const differences = first.split('.').map((part, index) => Number(part) - right[index])
  return Math.sign(differences.find(difference => difference !== 0) ?? 0)
}

/**
 * 校验一份 Windows 程序发布信息并顺手算出下载地址。
 *
 * 为什么校验这么严：下载地址来自一个公开文件，随后会交给浏览器去下载。任何字段
 * 不合格都宁可显示“检查失败”，也不去下载一个来路不明的链接。
 */
export function parseDesktopRelease(value) {
  const version = String(value?.version || '')
  if (!versionPattern.test(version)) throw new Error('发布清单里读不到版本号')
  const expectedName = portablePackageName(version)
  if (String(value?.file || '') !== expectedName) throw new Error('发布清单里的文件名和版本号对不上')
  const size = Number(value?.size)
  if (!Number.isFinite(size) || size <= 0) throw new Error('发布清单里的文件大小不对')
  const sha256 = String(value?.sha256 || '').toLowerCase()
  if (!sha256Pattern.test(sha256)) throw new Error('发布清单里的文件指纹不对')
  return { version, file: expectedName, size, sha256, url: releaseBase + expectedName }
}

export function selectDesktopUpdate(release, desktop) {
  const manifest = parseDesktopRelease(release)
  const installed = desktop?.desktopVersion
  if (versionPattern.test(installed) && compareVersions(manifest.version, installed) <= 0) return null
  return { ...manifest, installed: versionPattern.test(installed) }
}

// 某个扩展版本对应的配套清单地址：releases/extensions/<扩展版本>.json
export function extensionReleaseUrl(extensionVersion) {
  const version = String(extensionVersion || '')
  if (!versionPattern.test(version)) throw new Error('扩展版本号不合法')
  return releaseBase + 'extensions/' + version + '.json'
}

// 每个 Windows 安装包各自一份清单（update.ps1 按压缩包文件名里的版本号取它验签）。
export function packageManifestUrl(version) {
  const v = String(version || '')
  if (!versionPattern.test(v)) throw new Error('Windows 程序版本号不合法')
  return releaseBase + 'packages/' + v + '.json'
}

/**
 * 校验“扩展版本 → Windows 程序发布信息”的配套清单。
 *
 * 清单内容：
 *   { "extensionVersion": "2.0.2", "desktop": { "version": "2.0.4", ... } }
 * 其中 desktop 的字段与 latest.json 相同。必须与当前扩展版本一致，
 * 防止 OSS 上文件放错或缓存串了版本。
 */
export function parseExtensionRelease(value, extensionVersion) {
  const expected = String(extensionVersion || '')
  const actual = String(value?.extensionVersion || '')
  if (!versionPattern.test(expected)) throw new Error('扩展版本号不合法')
  if (!versionPattern.test(actual)) throw new Error('扩展配套清单里读不到前端版本号')
  if (actual !== expected) throw new Error('扩展配套清单对应的不是当前扩展版本')
  return { extensionVersion: actual, desktop: parseDesktopRelease(value?.desktop) }
}

export async function fetchDesktopRelease(extensionVersion) {
  const url = extensionReleaseUrl(extensionVersion)
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error('无法读取当前扩展版本的配套清单')
  // 验签覆盖的是服务器返回的**原始文本字节**；先验签再 JSON.parse，
  // 不能先解析再重新序列化（字段顺序、空白变了签名就对不上）。
  const text = await response.text()
  let sigResponse
  try {
    sigResponse = await fetch(signatureUrlFor(url), {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
  } catch { throw new Error('无法读取当前扩展版本的配套清单签名') }
  if (!sigResponse.ok) throw new Error('无法读取当前扩展版本的配套清单签名')
  const signature = await sigResponse.text()
  if (!(await verifyReleaseSignature(text, signature))) {
    throw new Error('配套清单签名校验失败，已拒绝这份更新信息')
  }
  let value
  try { value = JSON.parse(text) } catch { throw new Error('配套清单不是合法 JSON') }
  return parseExtensionRelease(value, extensionVersion).desktop
}
