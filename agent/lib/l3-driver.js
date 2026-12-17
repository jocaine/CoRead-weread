/** 内部记忆整理请求的消息装配；用户回答统一走 l3-tasks。 */
export function assembleCallHist({ hist = [], persona = '', anchored = '' }) {
  return [...hist, { role: 'user', content: persona }, { role: 'user', content: anchored }]
}
