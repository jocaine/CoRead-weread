import { beijingDay, day, dayLabel, features } from '../summary.mjs'

export const schema = 'coread.analysis.v1'
export const modes = ['all', 'newcomer', ...features.map(([mode]) => mode)]
export const validVersion = v => typeof v === 'string' && /^(?:unknown|\d{1,6}(?:\.\d{1,6}){1,3})$/.test(v)
export const flags = {
  days: 'string', from: 'string', to: 'string', 'include-today': 'boolean',
  version: 'string', mode: 'string', compare: 'string', by: 'string', catalog: 'boolean',
}
export class QueryError extends Error {}
function requireOption(valid, message) {
  if (!valid) throw new QueryError(message)
}
function parseDay(s) {
  const time = Date.parse(s + 'T00:00:00Z')
  requireOption(/^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(time) && dayLabel(time / day) === s,
    '日期须为真实存在的年月日，例如 2026-12-01。')
  return time / day
}

// 两端各检查一次。日期按服务器的北京时间确定，昨天及以前才是完整的自然日。
export function plan(input, now = Date.now()) {
  requireOption(input && typeof input === 'object' && !Array.isArray(input), '查询格式有误。')
  for (const [key, value] of Object.entries(input)) {
    requireOption(Object.hasOwn(flags, key) && typeof value === flags[key] &&
      (typeof value !== 'string' || (value.length > 0 && value.length <= 32)), '参数不支持，请用 --help 查看。')
  }
  if (input.catalog) {
    requireOption(Object.keys(input).length === 1, '--catalog 用于查全部记录范围，不能附加筛选条件。')
    return { catalog: true }
  }
  const { mode = 'all', version = 'all', compare, by } = input
  requireOption(modes.includes(mode), '功能名无效，请用 --help 查看。')
  requireOption(version === 'all' || validVersion(version), '用扩展版本号，例如 2.0.8。版本未记录时用 unknown。')
  requireOption(!by || ['day', 'version'].includes(by), '--by 可选 day（按日期）或 version（按扩展版本）。')
  const today = beijingDay(now)
  let start, end
  if (input.from || input.to) {
    requireOption(input.from && input.to && !input.days && !input['include-today'],
      '--from 和 --to 要成对使用，不能和 --days 或 --include-today 混用。')
    start = parseDay(input.from)
    end = parseDay(input.to)
  } else {
    requireOption(/^[1-9]\d{0,2}$/.test(input.days ?? '7'), '--days 需要 1 至 366 的整数。')
    end = today - (input['include-today'] ? 0 : 1)
    start = end - Number(input.days ?? '7') + 1
  }
  const days = end - start + 1
  requireOption(days >= 1 && days <= 366, '结束日期须不早于开始日期，每次最多查询 366 天。')
  requireOption(end <= today, '不能查询未来日期，日期按北京时间计算。')
  const current = { start, end, version }
  let baseline
  if (compare === 'previous') {
    baseline = { start: start - days, end: start - 1, version }
  } else if (compare) {
    requireOption(validVersion(compare) && version !== 'all' && compare !== version,
      '比较版本时指定两个不同的扩展版本，例如 --version 2.0.8 --compare 2.0.7。')
    baseline = { start, end, version: compare }
  }
  return { current, baseline, mode, by, today }
}
