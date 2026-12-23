import path from 'node:path'

// 生产统计服务与服务器上的只读查询共用这一个记录位置。与读者电脑上的数据目录无关。
export const eventsFile = path.resolve(process.env.COREAD_ANALYTICS_DATA || path.resolve(import.meta.dirname, 'data'), 'events.ndjson')
