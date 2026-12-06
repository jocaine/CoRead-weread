/** 内部记忆整理请求的消息装配；用户回答统一走 l3-tasks。 */
export function assembleCallHist({ hist = [], persona = '', agreement = '', anchored = '' }) {
  const agree = String(agreement || '').trim()
  return [...hist, { role: 'user', content: persona },
    ...(agree ? [{ role: 'user', content: agree }] : []),
    { role: 'user', content: anchored }]
}
