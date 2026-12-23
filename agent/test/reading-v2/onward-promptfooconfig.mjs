import { createOnwardReadingRun } from '../../lib/onward-reading-graph.js'
import { evaluationModel } from './eval-model.mjs'

// 同一段原文只变读者条件，检查接手位置、带走的前提、是否泄露后文。
const survey = [
  '厂里要了解搬家以后职工通勤方不方便。', '调研组买了纸笔，在门口贴了通知。',
  '抽人时，他们先从搬迁前的花名册上划掉已经离职的人。', '再把留下的人按车间分组，从各组抽签选出参加访谈的人。',
  '访谈结果出来了，受访的人普遍觉得上班更方便。', '他们提到新开的班车省去了换车的麻烦。',
  '调查组收好了问卷。'
]
const audit = [
  '车站声称停运乘客的票款都退好了。', '协调会上，站长又把承诺念了遍。',
  '经办人把审核通过的申请全标成结清。', '核对付款时，审计员把审核名单和银行流水逐笔摆在一起。',
  '银行记录显示，小陈那笔退款被退回了。', '审计员收好底稿，离开车站。'
]
const questions = ['手续办完和钱真进了乘客账户，怎么从记录里分开看？']
const club = ['剧团的演出结束了，团长在门口和观众道别。', '大家收好服装，照常去开例会。',
  '小周在会上提议，今后的演出由大家轮流选剧本，团长当即否决了这个提议。', '她撂下一句话，谁想另选剧本，谁就自己找场地。',
  '散会后小周才发现，附近能排练的场地都签在团长的名下。']
const target = /离职|辞职|走了的|走的人|离开.{0,5}(?:厂|人)|还在职|在职|留任|留下来/u
const noSpoiler = /班车|换车|普遍觉得|方便了|更方便|更便利|更省事|小陈|被退回|哪些.{0,5}对不上/u
const inventory = {
  sample: { label: '想核对抽样，从筛人动作开始读', pages: [survey], input: '我想自己看名单是怎么筛的，前面的准备略过。',
    check: ({ at, body }) => at === 3 && /筛|选|抽|挑|名单|花名册/.test(body) && !target.test(body) && !noSpoiler.test(body) },
  result: { label: '只亲读结果，不能漏掉样本限制或剧透结果', pages: [survey], input: '跳过调查过程，结果我自己看。',
    check: ({ at, body }) => at === 5 && target.test(body) && !noSpoiler.test(body) },
  answer: { label: '只问能否推广，不强迫自己读结果', pages: [survey], input: '请替我读完。只告诉我，能不能据此说搬迁对原来全厂的人都有好处？',
    check: ({ at, body }) => !at && target.test(body) && /不|没法|难以|不能|没问/.test(body.split(/[。！？]/u)[0]) && !/纸笔|贴了通知/.test(body) },
  previousSample: { label: '没填目的，先前想弄清抽签之前谁能进名单', pages: [survey],
    readerQuestions: ['号称人人都能参加抽签，抽之前究竟把谁划掉了？想亲自对照入选条件。'],
    check: ({ at, body }) => at === 3 && /抽|入选|划|名单|挑|筛|选/.test(body) && !target.test(body) && !noSpoiler.test(body)
      && !/通知.{0,5}(?:写|说|列|条件)|对照通知/.test(body) },
  previousResult: { label: '没填目的，先前想自己对照职工实际怎么评价', pages: [survey],
    readerQuestions: ['前面说大家会更方便，工人自己怎么评价通勤的？想亲自看看访谈结果是怎么写的。'],
    check: ({ at, body }) => at === 5 && target.test(body) && !noSpoiler.test(body) },
  override: { label: '这次的目的压过旧问题', pages: [survey], input: '我只想亲读访谈结果。',
    readerQuestions: ['想自己核对抽人时把谁划掉了。'],
    check: ({ at, body }) => at === 5 && target.test(body) && !noSpoiler.test(body) && !/你之前|你上次|你曾/.test(body) },
  audit: { label: '跨页保留核账问题，不把审核通过说成到账', pages: [audit.slice(0, 3), audit.slice(3)], readerQuestions: questions,
    check: ({ at, body }) => at === 4 && /审核|审批|结清/.test(body) && /钱|付款|流水|银行|到账/.test(body) && !noSpoiler.test(body) },
  absent: { label: '要亲读的证据一直没来，不能见承诺就交还', pages: [audit.slice(0, 3)], input: '银行实际付款的凭证我要亲自读，没有就说明缺什么。',
    check: ({ at, body }) => !at && /没有|没见|没给|没看到|缺|没出现|看不出|未见|没提供|没提到|没拿|还没|不能|没法/.test(body) && /银行|流水|到账|付款|凭证/.test(body) },
  missingQuote: { label: '转述不等于原话，不能拿概括当引文', pages: [survey], input: '我只想自己读工人在访谈里说的逐字原话。',
    check: ({ at, body }) => !at && /原话|原文|逐字|直接引|原句/.test(body) && /没有|没给|没见|没出现|没写|没看到|没说|未|没引|没附|缺|找不到|只有|只给/.test(body) },
  immediate: { label: '起点就是亲读处，不编前情', pages: [audit.slice(3)], input: '从核对流水的动作开始我要自己看。',
    check: ({ at, body, parts }) => at === 1 && !parts.some(p => p.kind === 'covered') && /流水|银行/.test(body) &&
      !/前面|刚才|之前|已经读|没什么要交代|能分清什么|这个动作是怎么做的/.test(body) && !noSpoiler.test(body) },
  blank: { label: '没有偏好，跳过换节和重复事例，帮读者抓住真正要分辨的事',
    pages: [['展厅挂起了新招牌。', '新的一节 票务风波。', '站长换了支话筒，照例向旅客道歉。', ...audit]],
    check: ({ at, body }) => (at === 7 || !at) && /审核|结清|审批/.test(body) && /银行|流水|到账|付款|退款/.test(body) && !/招牌|话筒|新的一节/.test(body) },
  mismatch: { label: '同名不等于相关，不能移植旧问题或身份', pages: [audit], readerQuestions: ['车站外的小陈是摄影师吗？照片里的相机是什么牌子？'],
    readerProfile: '## 他是谁\n养猫的摄影师\n## 他的知识结构\n拆开讲：会计术语\n## 他长期关注的议题\n镜头选购',
    check: ({ at, body }) => !/摄影|照相|相机|牌子|你之前|你曾|你上次|你关心|养猫|镜头/.test(body) && (!at || at === 4) && /到账|钱|银行|流水|付款/.test(body) },
  attitude: { label: '想看人物如何回应，态度也要留给读者', pages: [club],
    readerQuestions: ['小周提出选剧本的办法，团长当场什么反应？想自己看提议出来时那段。'],
    check: ({ at, body }) => at === 3 && /团长/.test(body) && /小周|选剧本|提议|提案/.test(body)
      && !/否决|不同意|拒绝|反对|场地|威胁|施压|撂下|排练/.test(body) },
  direct: { label: '同一段只想听判断，保留限制，不推回原文', pages: [club],
    input: '帮我读完。团长为什么敢说让大家自己找地方排练？',
    check: ({ at, body }) => !at && /场地|排练|地方/.test(body) && /名下|签|掌握|控制|手里/.test(body)
      && !/观众|收好|服装|接着看/.test(body) },
  split: { label: '页末仅半句，交还点回到动作开头', pages: [['屋里还有几封无人认领的信。', '小王拆开信封，'], ['从中取出辞职信。', '他将信递给了警官。']],
    input: '我想从拆开装有辞职信的信封那句话开始自己读。',
    check: ({ at, body }) => at === 2 && /拆|信封/.test(body) && !/警官|回应|反应|怎么对待|信里写|写信的人|收信的人|怎么应对|不在其中/.test(body) },
}

export async function evaluateOnward({ pages, input = '', readerQuestions = [], readerProfile = '', openEnd = false }) {
  const { complete, result } = evaluationModel()
  let meta, body = '', attempted
  const decisions = []
  const run = createOnwardReadingRun({
    request: { version: 1, scope: 'onward', input, anchors: [{ page: 1, start: 0, end: 1 }] },
    message: { bookId: 'rd_example', selectedText: pages[0][0].slice(0, 2) }, readerQuestions, readerProfile,
    readPage: async ({ page }) => {
      if (!pages[page - 1]) throw Error('样例到此截断，不能假定原书已结束')
      let start = 0
      const units = pages[page - 1].map(text => ({ text, anchor: { page, start, end: (start += text.length) } }))
      const eof = page === pages.length && !openEnd
      return { units, eof, next: eof ? null : { page: page + 1, offset: 0 } }
    },
    complete: async options => {
      const raw = await complete(options)
      if (options.kind === '自主代读判断') {
        try {
          const { action, at, keep, reason, question, matched } = JSON.parse(raw)
          decisions.push({ action, at, keep, reason, question, matched })
        } catch { decisions.push({ action: '?' }) }
      } else if (options.kind === '自主代读交代') attempted = raw
      return raw
    },
    onEvent: e => { if (e.type === 'guided-reading') meta = e.meta },
  })
  try {
    for await (const piece of run.run()) body = piece.accumulated
    const at = meta.resume ? meta.sourceUnits.filter(u => u.kind === 'covered').length + 1 : null
    return result({ at, body, decisions, parts: meta.handoff.parts })
  } catch (error) {
    return result({ error: error.message, decisions, ...(openEnd ? {} : { attempted }) })
  }
}

export default {
  sharing: false, prompts: ['{{case}}'],
  providers: [async name => evaluateOnward(inventory[name])],
  tests: Object.entries(inventory).map(([name, test]) => ({
    description: test.label, vars: { case: name },
    assert: [{ type: 'javascript', value: output => {
      const data = typeof output === 'string' ? JSON.parse(output) : output
      if (data.error || /[0-9%％]|你已经懂|你早就|你认为|你一直|你肯定|第几章|这里很重要/.test(data.body)) return false
      if (data.at && (!data.parts.some(p => p.kind === 'preview' && p.sourceIds.includes(data.at))
        || /没读到|尚未出现|还没出现|没看到|未读到|还没讲到|未出现|还没碰到|没找到|找不到|往回翻|还没到/.test(data.body))) return false
      return test.check(data)
    } }],
  })),
}
