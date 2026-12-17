// Windows 桌面程序（后台）的下载源与版本清单。
//
// 为什么不再用 GitHub：国内直连 github.com / api.github.com 经常不通。发版时由
// .github/workflows/release.yml 把便携包和 latest.json 传到阿里云 OSS；扩展只认
// 下面这个域名。换域名或换存储时改这里，并同步 manifest.json 的 host_permissions。
const releaseBase = 'https://coread.oss-cn-beijing.aliyuncs.com/releases/'
const releaseManifestUrl = releaseBase + 'latest.json'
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
 * 校验 latest.json 并顺手算出下载地址。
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

export async function fetchDesktopRelease() {
  const response = await fetch(releaseManifestUrl, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error('无法读取发布清单')
  return parseDesktopRelease(await response.json())
}
