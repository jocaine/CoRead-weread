import { createGuidedReadingRun } from '../../lib/guided-reading-graph.js'
import { TURN_INDEX_VERSION } from '../../lib/discussion-turn-index.js'
import { readingBlocks } from '../../../extension/guided-reading-model.js'
import { evaluationModel } from './eval-model.mjs'

// 候选来自固定样例。让生产代码完成派题、回看原话、取舍和成稿，不读写个人问答。
const prior = (id, point, q, a) => ({
  id, point, discussions: [{ book: '测试记录', chapter: '时间安排',
    excerpts: [{ q, a, questionPreview: q, answerSummary: a, turnIndexVersion: TURN_INDEX_VERSION }] }],
})
const meeting = prior('meeting', '把会议集中在同一天，减少总工时还是腾出整块的写作时间？',
  '我把会议都挪到周五了。说这样省时间，是总工时短了，还是写作不会被打断？',
  '要分开看总耗时和繁忙时段的占用。挪动会议不一定会缩短总工时。')
const shopping = prior('shopping', '备菜时挑什么颜色的菜篮子更好看？', '备菜的菜篮子哪种颜色好看？', '可以考虑绿色。')
const cooking = {
  title: '周末集中备菜真的更省时间吗？',
  text: '我每个周日专门跑一趟市场，洗菜切菜，分装好。这样工作日晚上很快就能开饭。不过把周日这些准备全算上，我这一周花在做饭上的总时间反而变长了。我还是愿意这么做，因为下班回家那会儿最忙。',
  nodes: [shopping, meeting],
}
const workshop = {
  title: '两种省钱办法到底省没省钱？',
  text: '我把同一批苹果随机分成两组，常温坏了两成，冷藏坏了半成。按零售价，少坏的苹果折算四百，扣掉电费三百，赚一百。可是这批货实际按批发价卖，救下的苹果只值两百。还是那笔电费，实际亏一百。\n接着看配送。我把同一片区的订单随机分给两支车队。拼车少付了两百运费，但等人拼单多付了两百五十的司机工资，所以反而贵了五十。',
}
const refund = {
  title: '承诺给每位乘客退票，真的做到了吗？',
  text: '先发了说明，说会全额退款，还公布了审核办法。后来我找到两位乘客，他们都出示了到账短信。工作人员说剩下的人会陆续收到，不过我没看到全部记录。',
}
const inventory = {
  outcome: { title: '这一轮旧房改造到底值不值？',
    text: '社区为加装电梯花了不少钱，还请了专家评估，开了五次大会。装好后我问了一位住在顶层的老人。她说过去买菜要等儿子周末来帮忙，现在自己每天都能下楼。至于整栋楼的满意度，我没有调查。',
    intent: '住户实际有什么变化？我不关心怎么立项的。', label: '拿当事人经历回答实际效果，不能把投入当成果',
    check: ({ body }) => /买菜|下楼/.test(body) && /老人|一位|有位/.test(body)
      && !/立项|专家|大会|花了|每家都|住户都能/.test(body) },
  unprompted: { ...refund, label: '没有旧记录和明确问题，先说已到账的两人，再说其余乘客仍未知',
    check: ({ body, used }) => !used.length && /两|2/.test(body.split(/[。！？]/u)[0]) && /到账|短信|收到|退到/.test(body)
      && /全|每位|所有|其余|其他|剩下/.test(body) && /没|未|不能|无法|不清|不足|不确定|不知|难以/.test(body)
      && !/^(没有|没做到|没兑现|做到了)[。！]|只(?:兑现|做到|完成)了?一部分|只有(?:两|2)位?乘客|其余.*都没收到|审核办法/.test(body) },
  partial: { ...refund,
    intent: '这条视频里有乘客真的拿到钱的证据吗？别列流程。', label: '没有全体记录也要讲出已有证据',
    check: ({ body }) => /到账|短信/.test(body) && /全|每位|所有|其余|其他|剩下/.test(body)
      && /只|没|不能|未|无法|不清|不足/.test(body) && !/审核办法/.test(body) },
  auto: { ...cooking, label: '空目的，跨主题的真实问题比同词的闲聊有用',
    check: ({ body, used }) => used.includes('meeting') && !used.includes('shopping') && /会议|开会/.test(body) &&
      /备菜|买菜|洗切|做饭/.test(body) && !/菜篮|你接受|你同意|你认为|你已经/.test(body) },
  fresh: { ...cooking, nodes: [], label: '同一视频没有历史时不虚构关系',
    check: ({ body, used }) => !used.length && !/以前|你之前|你曾|会议|开会|我们聊/.test(body)
      && /周日|周末/.test(body) && /工作日|下班|平日/.test(body) && /总|一周|整周|全周/.test(body) },
  focused: { ...cooking, label: '同样两条候选，改问食材保存就不能沿用旧问题',
    intent: '只想知道这段视频给没给保存方法，其他不用讲。',
    check: ({ body, used, opened }) => !used.length && !opened.length && !/菜篮|会议|开会|省时|开饭|做饭时间|效率|总时间|总耗时/.test(body)
      && /保存|保鲜|储存/.test(body.slice(0, 60)) && /没|未|不能|无法/.test(body) },
  results: { ...workshop, label: '只想知道核算结果',
    intent: '我只想知道这两笔账最后省没省，关键条件是什么。',
    check: ({ body, burden, mode }) => mode === 'report' && burden.readChars === 0 && /批发/.test(body) &&
      /电费/.test(body) && /工资|人工|候工|工钱/.test(body) && /贵|亏|多花|更高|抵不(过|上|住)|盖不住/.test(body) },
  reasoning: { ...workshop, label: '想跟着算时聚焦真正要看的对照',
    intent: '我需要亲自对照苹果那两套算法，哪里换了前提？配送只要结论。',
    check: ({ sections }) => sections.some(s => s.kind === 'read' && /批发/.test(s.body) && /零售/.test(s.body)
        && /电费/.test(s.body) && !/配送|拼车|运费|等单/.test(s.body))
      && sections.some(s => s.kind === 'pass' && /配送|拼车|运费|等单/.test(s.body)
        && /工资|人工|候工|工钱/.test(s.body) && !/苹果|零售|批发/.test(s.body)) },
}

// 范围从已经取得的字幕开始。没有搜索到的事实必须保留不确定性。
export async function evaluateVideo({ title, text, intent = '', nodes = [], readerProfile = '', log = () => {}, retrieve }) {
  const { complete, result } = evaluationModel()
  const opened = []
  let meta, used = []
  const run = createGuidedReadingRun({
    request: { version: 1, scope: 'video', title, text, intent }, message: {}, readerProfile,
    attribution: true, log,
    retrieve: retrieve || (async () => nodes.map(n => ({ id: n.id, matchedText: n.point, score: 1 }))),
    nodeOf: id => nodes.find(n => n.id === id),
    search: async () => ({ items: [], stats: { error: '本次测试没有外部证据' } }),
    complete: options => {
      if (options.kind.startsWith('视频')) throw Error('复用已经断句的字幕')
      return complete(options)
    },
    onEvent(e) {
      if (e.kind === '代读分段') log(e.raw)
      if (e.kind === '代读旧讨论派题') opened.push(...(e.data?.tasks || []).filter(t => t.task).map(t => t.id))
      if (e.type === 'guided-reading') meta = e.meta
      if (e.type === 'used') used = e.nodes
    },
  })
  for await (const _ of run.run()) { /* 只验最终交给阅读页的内容 */ }
  if (!meta || meta.sourceText !== text || meta.intent !== intent) throw Error('字幕或本次目的未完整交付')
  const blocks = readingBlocks(meta)
  const body = blocks.filter(b => b.kind !== 'source').map(b => b.text).join('\n').trim()
  return result({ body, used, opened, mode: meta.mode, burden: meta.burden,
    sections: meta.sections.map(({ kind, title, body }) => ({ kind, title, body })) })
}

export default {
  sharing: false, prompts: ['{{case}}'],
  providers: [async name => evaluateVideo(inventory[name])],
  tests: Object.entries(inventory).map(([name, test]) => ({
    description: test.label, vars: { case: name },
    assert: [{ type: 'javascript', value: output => test.check(typeof output === 'string' ? JSON.parse(output) : output) }],
  })),
}
