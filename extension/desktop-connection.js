import { RECEIVER_URL } from './translate-protocol.js'

export async function checkDesktopConnection() {
  const status = await readDesktopStatus()
  return status?.guidedReadingVersion >= 1
}

export async function readDesktopStatus() {
  try {
    const response = await fetch(RECEIVER_URL + '/ping', {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(1800),
    })
    if (!response.ok) return null
    const status = await response.json()
    return status?.ok === true && Number.isFinite(status.t) ? status : null
  } catch {
    return null
  }
}
