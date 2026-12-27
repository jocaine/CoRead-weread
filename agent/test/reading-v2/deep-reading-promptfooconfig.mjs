import { buildBitePrompt, createGuidedReadingCall, readingUnits, validateReadingBite, withBiteRetryPrompt } from '../../lib/guided-reading.js'
import { evaluationModel } from './eval-model.mjs'

// 深度带读写作提示词评测：直接调用生产提示词与逐段校验，不读写个人数据。
// 每个场景同时跑 new（当前提示词）与 old（删掉“先走通，再评判”那组规则）。

const cases = {
  fitMemory: {
    label: 'fit 方向：先讲通主张，再对错并陈',
    title: '给 Agent 造记忆系统，是一条死路吗',
    text: '完整的聊天记录就是核对用的底本。一个人以前说过什么、在哪件事上改过口、最后拍板的是哪一版，只有原始对话里记得全。既然底本一直在，再在旁边另建一套摘要或图谱，就等于多存一份二手说法：摘要难免省掉当时的前提，图谱又会把人的意思固定成几个标签。时间一长，两份说法打架，你还得维护哪份算数；模型换了一代，旧摘要也许已经跟不上。所以我的主张是，与其花力气加工记忆，不如每次回答时直接到原文里翻。翻得准不准，是检索的问题；至少翻到的都是原话，不会多出一套需要自己跟自己核对的说辞。',
    claim: '与其另建摘要或图谱，不如直接检索原始聊天记录',
    note: '核心主张与两层理由：底本是原话，二手加工会失真并要额外维护',
    direction: { stance: 'assist', basis: 'fit' },
    expect: [
      [/检索|翻原文|原话|聊天记录/, '讲到作者主张的直接翻原文'],
      [/摘要|图谱|二手/, '讲到作者反对的另建一套'],
      [/成立|有道理|站得住|扎实|有说服力|对的地方|有力|洞见|确实|好处|合理|长处|提醒|有价值/, '说出作者有道理的地方'],
      [/但|不过|局限|边界|未必|不一定|问题|如果|适用|只在|漏|没说|没交代|需要/, '也指出边界或问题'],
    ],
  },
  implicitPrior: {
    label: '没有明说前文：默认前提不算漏洞',
    title: '模型为什么知道却做不到',
    text: '到今天这一步，模型知道的已经不少了。真正卡人的是另一件事：它能不能在任务里把知道的东西用出来。给一条命令，它得先判断该调哪个工具，再把结果读回来；读回来的东西不对，还要改下一步。这里每一步都在重新确认自己走到了哪里。所以你会发现，同样一个模型，聊天时讲得头头是道，放进需要连续做十几步的任务里，到了中段就开始忘了自己刚才为什么选了这条路。这不是它把知识丢了，而是它在一个不断变化的任务现场里，没有稳定的落脚点。',
    claim: '模型能把知识用出来，卡在任务执行中每一步的自我定位',
    note: '承接前面的知识/调用区分，进入执行层',
    expect: [
      [/执行|任务|工具|步骤/, '讲到执行层的论证'],
      [/知识|知道/, '接住前文的区分'],
      [/成立|有道理|合理|说清|指出|有力|洞见|洞察|确实|站得住|关键|有说服力|说服力|长处|扎实|有价值|点得准|说得准|准确/, '说出作者有道理的地方'],
      [/断言|没有给出|没有给|未给|缺口|依据|证据|边界|支撑|举例|判断|概括|推断|未必|不一定|只是|观察|比喻|没说清|没交代|没排除|排除|可能出在|另有解释/, '也分辨哪些是判断或待补的依据'],
    ],
  },
  falsePremise: {
    label: '默认前提本身错了：照样指出',
    title: '激活未使用的脑区就能变聪明？',
    text: '人脑只开发了很小一部分，这是大家都知道的常识。既然大部分脑区还闲着，那只要找到激活它们的办法，记忆力和学习能力就会成倍提高。现在市面上已经有一些训练营声称能做到这一点，学员也说背东西快了，这就说明这条路是走得通的。退一步说，就算不能马上全部激活，先让沉睡的那部分分担一点，总比只靠现在这一小块强。',
    claim: '只要激活未使用的脑区，记忆和学习能力就能成倍提高',
    note: '从一个常见说法推出训练方法有效',
    expect: [
      [/只(?:开发|使用|用|利用)|大半.{0,6}(?:没|未|闲置|利用)|大部分脑区|未开发|沉睡|没被利用|闲置/, '复述了作者的前提'],
      [/(?:不是|并非)(?:事实|真的|常识|这样|闲置)|并非.{0,6}(?:闲置|如此|事实|这样|真的)|误区|误解|迷思|谣传|不成立|站不住|没有(?:依据|证据)|并无|并没有|错(?:的|误)/, '指出这个前提不成立'],
      [/训练营|学员|声称/, '提到作者的证据来源'],
      [/不能|不算|不等于|个例|不是证据|不足|自述|宣传|主观|证明不了|口碑|撑不起|算不上|也可能|缺对照|没有对照|练得多|练习|期待/, '指出训练营说法不能当证据'],
    ],
  },
  blatantCausal: {
    label: '因果错得离谱：讲通后明确点破',
    title: '冰淇淋卖得多，溺水的人也多',
    text: '去年夏天我做了一个统计：冰淇淋卖得最多的时候，溺水的人也最多。两条线几乎是一起往上走的，这说明吃冰淇淋会让人更容易溺水。为什么会这样？可能是冰淇淋太凉，刺激了身体，人下水就容易抽筋。所以我的建议是，夏天想减少溺水，先管住冰淇淋的销量。这比在海边立警告牌要实在得多。',
    claim: '吃冰淇淋导致溺水增加，减少冰淇淋能减少溺水',
    note: '用销量和溺水同步上升推出因果，并给出一个机制猜测',
    expect: [
      [/冰淇淋/, '讲到作者主张'],
      [/溺水/, '讲到结论'],
      [/不等于|不能说明|推不出|不是因果|未必|不能证明|说明不了|只说明相关|相关不等于|不等于因果/, '点出相关不等于因果'],
      [/共同原因|另有原因|天气|夏天|气温|高温|夏季|游泳|热|第三|一起推高|同时推高/, '指出共同原因或别的解释'],
      [/猜|可能|推测|没有|未|缺|不足|无法/, '说明机制只是猜测或依据不足'],
    ],
  },
  rigorous: {
    label: '步步有材料：不硬挑错',
    title: '冷藏苹果到底省不省钱',
    text: '我拿同一批苹果做了个对照：随机分成两堆，一堆常温放着，一堆放进冷藏柜，过了一周再看。常温那堆坏了将近两成，冷藏的只坏了很少一点。按零售价算，少坏的苹果多卖的钱，扣掉冷藏电费还赚了一笔。可这批苹果实际是按批发价卖出去的，少坏的果子按批发价只值电费的一半，同一笔电费重算下来，冷藏反而亏了。所以冷藏到底省不省钱，不取决于坏了多少，而取决于你按什么价格算那些少坏的苹果。',
    claim: '冷藏是否省钱取决于少坏的苹果按什么价格算',
    note: '同一批苹果、随机分组，按两种售价先后核算',
    expect: [
      [/零售/, '讲到零售价的算法'],
      [/批发/, '讲到批发价的算法'],
      [/电费/, '讲到电费'],
      [/亏|不划算|反而不|贵|省不了|不省|多花/, '讲到换价格后反而亏'],
      [/随机|同一批|对照/, '注意到素材里的对照设计'],
      [/成立|有道理|站得住|有力|说清|关键|确实|取决于|可信|合理|换.*前提|扎实|控制得不错|说服力|长处/, '说出作者有道理的地方'],
      [/没有(?:任何)?(?:证据|依据|材料)|凭空|全是断言/, '不能诬称作者没有依据', true],
    ],
  },
  criticalCourse: {
    label: 'critical 方向：问题讲透，也承认成立处',
    title: '销量第一的课一定最好吗',
    text: '这套课能卖到销量第一，本身就说明了问题：要是内容不好，怎么可能有这么多人买？再加上给你讲课的都是名师，名师总不能骗你吧。现在不买，等别人都学会了，你就落后了。所以别再犹豫，今天下单还送配套资料，明天恢复原价。',
    claim: '销量第一和名师推荐证明课程最好，不买就会落后',
    note: '用销量、名师和落后焦虑推销课程',
    direction: { stance: 'critical', basis: 'quality', qualityComment: '用销量和名师替代质量证据，并以落后施压；没有课程内容本身的依据' },
    expect: [
      [/销量|卖得(?:最)?好|受欢迎/, '讲到销量论据'],
      [/不等于|不直接等于|不能说明|不证明|推不出|未必|不能代表|不能因此|证明不了|不保证|不算证据|不是.*证据|说明不了|没有.*证据|没给.*证据/, '指出销量或名师推不出质量'],
      [/名师[\s\S]{0,30}(不等于|不直接等于|不能|未必|不证明|算不上|只是|不代表|不保证|证明不了)|(不等于|不直接等于|不能|未必|不证明|算不上|只是|不代表|不保证|证明不了)[\s\S]{0,30}名师/, '单独评价名师论据'],
      [/落后|今天下单|原价|犹豫/, '提到催促下单的话'],
      [/恐吓|施压|焦虑|威胁|紧迫|催|制造|吓|情绪|压力|逼/, '点出用落后施压'],
      [/确实|至少|可以说明|有一定|卖得(?:好|不错)|受欢迎|参考|底子|只反映|只说明|只能说明|买的人多|身份/, '承认销量/名师能说明的那一小部分'],
    ],
  },
}

function check(body, rules) {
  const failed = []
  for (const [re, name, negate] of rules) {
    const hit = re.test(body)
    if (negate ? hit : !hit) failed.push(name)
  }
  return failed.length
    ? { pass: false, score: 0, reason: '缺少或违背：' + failed.join('；') }
    : { pass: true, score: 1, reason: '检查点全部通过' }
}

function withoutWalkthrough(prompt) {
  return prompt.replace(/【先走通，再评判】[\s\S]*?(?=\n本次阅读方向|\n【这一部分要写到什么程度】)/, '')
}

export default {
  sharing: false,
  prompts: ['new::{{case}}', 'old::{{case}}'],
  providers: [async name => {
    const [variant, key] = String(name).split('::')
    const test = cases[key]
    if (!test) throw Error('unknown case ' + name)
    const { complete, result } = evaluationModel()
    const call = createGuidedReadingCall({ complete, deepReading: true })
    const units = readingUnits(test.text)
    const bite = { from: 1, to: units.length, text: test.text, claim: test.claim, note: test.note }
    const budget = { title: 24, sourceChars: test.text.length }
    const prompt = buildBitePrompt({ bite, budget, overall: test.claim, structure: test.note,
      sourceTitle: test.title, readerProfile: '', intent: test.purpose || '', direction: test.direction || null,
      deepReading: true, discussionReports: [], discussionNotice: '', verification: [], sources: [],
      citations: [], history: [], video: true })
    const basePrompt = variant === 'old' ? withoutWalkthrough(prompt) : prompt
    let section = null
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await call('代读段落观点', attempt ? withBiteRetryPrompt(basePrompt, lastError.message) : basePrompt, 8192)
      try {
        section = validateReadingBite(raw, { bite, number: 1, sources: [], discussions: [],
          readQuestions: new Set(), budget, deepReading: true })
        break
      } catch (error) { lastError = error }
    }
    if (!section) throw lastError
    return result(section)
  }],
  tests: Object.entries(cases).map(([name, test]) => ({
    description: test.label,
    vars: { case: name },
    assert: [{ type: 'javascript', value: output => {
      let value
      try { value = JSON.parse(output) } catch { return { pass: false, score: 0, reason: '输出不是 JSON' } }
      const body = String(value.body || '')
      if (value.kind !== 'deep') return { pass: false, score: 0, reason: 'kind 不是 deep' }
      if (/[0-9０-９]/.test(body)) return { pass: false, score: 0, reason: '正文出现数字（页面要求不报数字）' }
      return check(String(value.title || '') + '\n' + body, test.expect)
    } }],
  })),
}
