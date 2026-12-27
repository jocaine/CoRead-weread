/**
 * 给 CoRead 代管的 NapCat/QQ 准备隔离的运行环境。
 *
 * QQNT（新版 QQ 的底层程序）找用户数据时，先读全机共用的
 * %PUBLIC%\Documents\Tencent\QQ\UserDataInfo.ini，而不是只看当前用户的 APPDATA。
 * 这台机器上它指向 D:\Documents，所以 CoRead 的机器人 QQ 和用户日常用的桌面 QQ
 * 会把登录凭据写进同一份 D:\Documents\nt_qq\global\nt_db\login.db。
 * 任何一方登录、退出或刷新凭据，都可能让另一方的“快速登录”失效（QQ 返回
 * “登录态已失效，请重新登录”），于是每次启动都要重新扫码。
 *
 * 把 PUBLIC、USERPROFILE、APPDATA、TEMP 指向 data\qq\runtime\qq-profile 后，
 * 机器人 QQ 读不到那份共享 ini，数据根目录退回当前 Windows 用户的默认“文档”目录
 * （这台机器是 D:\BBDocuments\Tencent Files，桌面 QQ 仍用共享 ini 的 D:\Documents），
 * 登录库与桌面 QQ 分开；第一次换到隔离目录时需要重新扫码一次。
 */
import fs from 'node:fs'
import path from 'node:path'

export function qqHostProfileDir(runtimeDir) {
  return path.join(runtimeDir, 'qq-profile')
}

export function buildQqHostEnv({ runtimeDir, napcatDir, baseEnv = process.env }) {
  const profile = qqHostProfileDir(runtimeDir)
  const publicDir = path.join(profile, 'Public')
  const appData = path.join(profile, 'AppData', 'Roaming')
  const localAppData = path.join(profile, 'AppData', 'Local')
  const temp = path.join(profile, 'Temp')
  for (const dir of [profile, publicDir, appData, localAppData, temp]) fs.mkdirSync(dir, { recursive: true })
  return {
    ...baseEnv,
    USERPROFILE: profile,
    HOME: profile,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: temp,
    TMP: temp,
    PUBLIC: publicDir,
    // 与 NapCat 自带 launcher.bat 相同的环境变量：BootMain 靠它们找注入脚本和入口，缺一个都只会拉起 QQ 然后退出。
    NAPCAT_PATCH_PACKAGE: path.join(napcatDir, 'qqnt.json'),
    NAPCAT_LOAD_PATH: path.join(napcatDir, 'loadNapCat.js'),
    NAPCAT_INJECT_PATH: path.join(napcatDir, 'NapCatWinBootHook.dll'),
    NAPCAT_LAUNCHER_PATH: path.join(napcatDir, 'NapCatWinBootMain.exe'),
    NAPCAT_MAIN_PATH: path.join(napcatDir, 'napcat.mjs'),
  }
}
