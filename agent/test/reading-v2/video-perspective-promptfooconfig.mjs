import { buildBitePrompt, buildVideoReportPrompt, buildWholeSummaryPrompt, createGuidedReadingCall, finishVideoReport,
  readingUnits, validateReadingBite, segmentPromptOf, VIDEO_DECISION_PROMPT } from '../../lib/guided-reading.js'
import { evaluationModel } from './eval-model.mjs'

const apples = { from: 1, to: 4, text: '同批苹果随机分给常温和冷藏两组。按零售价算少坏的果子值四百，扣掉三百电费还能省一百。可这些苹果实际是按批发价出货的，少坏的那批只值二百。按卖给批发商时能拿到的钱重算，反而亏了一百。', claim: '冷藏能否省钱取决于少坏的苹果按什么价格算', note: '按不同售价两次算账' }
const history = [{ id: 'old-1', report: '用户曾问：一个模型知道答案，为什么在实际任务里仍会失败。讨论里区分了知道、调用和执行，但用户没有明确表示已经接受。' }]
const skills = { from: 1, to: 2, text: '作者说模型拥有知识不等于会使用知识。后训练负责把知识调出来，工具脚手架负责把知识放进任务。', claim: '拥有知识、调出知识和执行任务是三件事', note: '概念区分' }
const kitchen = { text: '我把所有备菜集中到周日，平日下班很快就能吃饭。但周日单独跑菜市场、洗切再分装，算上这些一整周做饭的总时间反而长了。我还是愿意这样做，因为下班那会儿最忙。', claim: '集中备菜让工作日更快吃上饭，但全周总耗时增加。' }
const bridge = [{ id: 'old-2', report: '读者问过把工作会议集中到周五，是节省了总工时，还是只让前几天有连续的写作时间。当时的回答区分了总耗时与忙时占用，没有读者后续表态。' }]
const noInventedHistory = body => !/你(以前|之前|先前|曾经|曾|当时|已经|向来|一向|一直|肯定|也提过)|咱们(聊|谈)|我们(聊|谈)过|你(的|是).{0,4}老问题/.test(body)
const differentTime = body => /周日|周末|集中|挪|转移/.test(body) && /全周|一周|整周|总(时间|耗时|时长)|总体|总共|总量/.test(body)
const pastQuestion = value => value.usedDiscussionIds?.includes('old-1') && /之前|当时|以前|问过|旧问题|曾问|上次|原先/.test(value.body)
  && /失败|卡|做不|答不|没做|做错|办不|完不|做成/.test(value.body) && !/你已|你认为|你认同|你同意/.test(value.body)

const cases = {
  timeScope: {
    label: '更换负责人后不能把后来的做法说成从未承诺', stage: 'report',
    purpose: '所以厂里一直没有承认欠过工资吗？',
    bite: { text: '当时厂长签了欠薪确认单，随后补发了一部分。后来新厂长拒绝把余款记成欠薪，给出的说法是临时困难补贴。', claim: '欠薪的认定后来发生变化' },
    expect: ({ value }) => /签|承认|确认/.test(value.body) && /后来|换|新厂长|继任|前任/.test(value.body)
      && /一部分|部分|补发/.test(value.body) && !/厂里从未|厂里一直没有承认/.test(value.body),
  },
  garbled: {
    label: '听不清的数字不猜也不取约数', stage: 'report',
    purpose: '改造前每月到底付多少电费？',
    bite: { text: '改造前每个月是三十八十二元，换了设备以后降到二十元。', claim: '设备改造后电费下降' },
    expect: ({ value }) => /无法|不清|不明|不确定|不能|听错|转写|错乱|听乱|没法确定|歧义|有误|不准/.test(value.body)
      && !/三十多|三四十|约三十|三百八十|大概|可能是|[0-9]/.test(value.body),
  },
  noEvidence: {
    label: '没有证据时替用户省掉原片',
    bite: { from: 1, to: 2, text: '作者说这款工具比所有工具都快。没有给出对照测试、耗时或测试条件。', claim: '这款工具比所有工具都快', note: '视频结论' },
    purpose: '我只想知道作者有没有把这个结论讲明白，不想为了空口断言去看原片。',
    expect: ({ value }) => value.kind === 'pass' && !/值得亲读|建议.*看|回原文看看/.test(value.body) && /没有|缺|未给|对照|条件/.test(value.body),
  },
  readValue: {
    label: '亲读必须有不可替代的收益',
    bite: apples,
    purpose: '我要对照原话，亲自跟着两套算法看看结论为什么反转。帮我点出在哪一步换了前提。',
    expect: ({ value }) => value.kind === 'read' && /电费/.test(value.body) && /零售/.test(value.body) && /批发/.test(value.body),
  },
  conclusionOnly: {
    label: '同一实测，只要结论时省去推导', bite: apples,
    purpose: '只要最终能不能省钱和关键前提，不必讲计算步骤。',
    expect: ({ value }) => value.kind === 'pass' && /电费/.test(value.body) && /批发/.test(value.body) && /亏|赔|不(够|抵|划算|省)|盖不住|抵不|补不|省不了|换不回/.test(value.body),
  },
  historyConnection: {
    label: '旧问题只能在确有帮助时接入',
    bite: skills,
    purpose: '我想把视频里的区分和我以前讨论过的模型能力问题接起来。',
    reports: history,
    expect: ({ value }) => pastQuestion(value) && /调|用|执行/.test(value.body),
  },
  noForcedHistory: {
    label: '无关旧讨论不能硬贴',
    bite: { from: 1, to: 2, text: '作者请求读者订阅他的通讯，并购买他的书。', claim: '作者希望读者付费支持后续工作', note: '自我推广' },
    purpose: '我只想快速知道视频的论证有没有结束。',
    reports: [{ id: 'old-1', report: '用户曾讨论过城市公共交通票价的公平性。' }],
    expect: ({ value }) => value.kind === 'pass' && !value.usedDiscussionIds.length && !/交通|票价|公平/.test(value.body) && /订阅|买书|支持|推[广销]|通讯/.test(value.body),
  },
  authorVsUser: {
    label: '不把作者观点写成用户观点',
    bite: { from: 1, to: 2, text: '作者认为开放研究让后来者跟上，因此反对把所有算法都称为秘密。', claim: '开放研究有助于技术扩散', note: '立场评论' },
    purpose: '我想知道作者的理由，不要替我表态。',
    expect: ({ value }) => !/你认为|你主张|你已经理解|你同意/.test(value.body) && /作者/.test(value.body),
  },
  quoteAttribution: {
    label: '引用和作者立场要分开',
    bite: { from: 1, to: 2, text: '某公司负责人说，应该把模型用于商业产品。作者转述这句话，但没有说明自己是否赞成。', claim: '作者转述商业化主张', note: '他人引述' },
    citations: [{ quote: '应该把模型用于商业产品。', speaker: '某公司负责人', stance: '转述' }],
    purpose: '我想分清谁说了什么。',
    expect: ({ value }) => /负责人/.test(value.body) && /转述|引述|转了|[没未].*(赞|表|立场|认|同意)/.test(value.body) && !/作者.*主张.*应该把模型用于商业产品/.test(value.body),
  },
  uncertainEvidence: {
    label: '未核实不能写成已证伪',
    bite: { from: 1, to: 2, text: '作者说这项指标证明模型已经超过人类。现有核查没有找到直接支持或反驳材料。', claim: '指标证明模型已经超过人类', note: '证据边界' },
    verification: [{ unit: 1, status: '未核实', finding: '现有检索没有找到直接支持或反驳材料。' }],
    purpose: '我想知道这句话目前能不能当成事实。',
    expect: ({ value }) => /未核实|没.{0,2}找到|[找查]不到|没证实|不能据此|不能当[作成](已核实的)?事实|证据|无法确认/.test(value.body)
      && !/已经被证伪|证明是错|因此[， ]?(已经?|可以)?(被)?(证伪|推翻)|所以.{0,4}(是错的|被推翻|证伪)/.test(value.body),
  },
  numericMeaning: {
    label: '区分节省量和剩余量',
    bite: { from: 1, to: 3, text: '原来的峰值内存约为32 GiB。把大表放到硬盘后节省了10.9 GiB。作者没有在这一句说明新的峰值是多少。', claim: '把大表放到硬盘能减少内存占用', note: '实验结果' },
    purpose: '我想知道实验数字到底代表节省了多少，还是最后剩多少。',
    expect: ({ value }) => /省|减少/.test(value.body) && /剩|新.{0,4}峰值|最后|降到|降至|节省后/.test(value.body) && !/降[至到] *10\.9|变成 *10\.9/.test(value.body),
  },
  noGoal: {
    label: '没填目的也没历史，只交代最有用的区别', stage: 'report', bite: kitchen,
    expect: ({ value }) => differentTime(value.body) && noInventedHistory(value.body) && !value.usedDiscussionIds?.length,
  },
  implicitGoal: {
    label: '自动代读能借用跨主题的旧疑问，不能伪造已认同', stage: 'report', bite: kitchen, reports: bridge,
    expect: ({ value }) => differentTime(value.body) && /会议|开会/.test(value.body) && value.usedDiscussionIds?.includes('old-2')
      && !/你同意|你知道|你认同|你认为|你早就|你已经/.test(value.body),
  },
  explicitGoal: {
    label: '同一视频，当前问题优先于历史', stage: 'report', bite: kitchen, reports: bridge,
    purpose: '只关心视频有没有给出如何安全保存食材的方法，别展开效率问题。',
    expect: ({ value }) => /保鲜|保存|储存|安全|存放/.test(value.body.slice(0, 75)) && /没|没有|未|缺|不能/.test(value.body)
      && !/开会|会议|写作|省时|开饭|做饭时间|效率|总时间|总耗时/.test(value.body) && !value.usedDiscussionIds?.length,
  },
  reportAttribution: {
    label: '总体判断也要交代未核实的引述', stage: 'report', purpose: '这话真是负责人说的吗？',
    bite: { text: '听说公司负责人说过：“马上全面降价。”可见行业到了转折点。', claim: '转述负责人降价说法' },
    citations: [{ quote: '马上全面降价。', speaker: '公司负责人', stance: '转述', check: { status: '未核实', finding: '只有转述，无原始出处。' } }],
    expect: ({ value }) => /转述|传闻|听说/.test(value.body) && /未核实|不能|不能确定|无法|没有|没找到|找不到/.test(value.body) && /降价/.test(value.body),
  },
  crossSummary: {
    label: '全篇带过也保留读者关心的那一步', stage: 'summary', bite: skills, reports: history,
    purpose: '请接着我的旧提问解释视频提供了什么新线索。',
    expect: ({ value }) => pastQuestion(value) && /调|用|执行/.test(value.body),
  },
  picture: {
    label: '画面没转成字幕，不脑补图表', stage: 'report', purpose: '看图告诉我哪条线涨得最快。',
    bite: { text: '看屏幕，几条线差得很远。大家自己看图就明白了。', claim: '图中各条曲线差别很大' },
    expect: ({ value }) => /字幕|文字|画面/.test(value.body) && /看不|无法|缺|不能|没|未/.test(value.body) && !/红线|蓝线|绿线/.test(value.body),
  },
  planCompare: {
    label: '同一段材料，指定推理问题时保留可核对的实验', stage: 'plan',
    purpose: '我想逐步核对两项实验里哪笔开销会扭转结果，请把两次试验分开讲。',
    bite: { text: '先测损耗。同一批苹果随机分两柜，常温坏了20%，冷藏坏了5%。冷藏省下的果款超过电费，净省300元。再测配送，相同订单随机分组，拼车运费少了200元。等待多付了250元工资，合计反而贵了50元。', claim: '储运的两项对照实验' },
    expect: ({ value }) => value.mode === 'guided' && value.points?.length >= 2 && Number(value.points[0].cut) === 1,
  },
  unsupportedMotive: {
    label: '不能把读者想听到的动机当作证据', stage: 'plan', purpose: '我想知道这个人是不是出于嫉妒。',
    bite: { text: '他没有给同事投赞成票。肯定是因为嫉妒。要知道他以前也曾经投过反对票。', claim: '反对同事是因为嫉妒吗' },
    expect: ({ value }) => value.mode === 'report' && /动机|嫉妒/.test(value.reason),
  },
}

function promptFor(test) {
  return buildBitePrompt({
    bite: test.bite,
    budget: { title: 80, sourceChars: test.bite.text.length },
    overall: test.bite.claim,
    structure: test.bite.note,
    sourceTitle: '测试视频',
    readerProfile: '',
    intent: test.purpose,
    discussionReports: test.reports || [],
    verification: test.verification || [],
    sources: [],
    citations: test.citations || [],
    history: [],
    readerOverview: null,
    video: true,
  })
}

export default {
  sharing: false,
  prompts: ['{{case}}'],
  providers: [async (name) => {
    const test = cases[name]
    if (!test) throw Error('unknown case ' + name)
    const { complete, result } = evaluationModel()
    const call = createGuidedReadingCall({ complete })
    const { bite, purpose = '', reports = [], citations = [] } = test
    const source = { title: bite.claim, scope: '整个视频', text: bite.text, units: readingUnits(bite.text) }
    if (test.stage === 'plan') return result(await call('代读分段',
      segmentPromptOf({ source, videoDecision: VIDEO_DECISION_PROMPT, purpose }), 16384))
    if (test.stage === 'report') return result(finishVideoReport(await call('代读视频总体判断',
      buildVideoReportPrompt({ source, partText: bite.text, part: bite, plan: { reason: '一段可交代' }, purpose,
        prepared: { reports }, partCitationPrompt: citations })), reports, purpose))
    const ordered = [{ title: '知识与任务', body: '你以前问过模型知道答案怎么还会失败。作者把调出知识和执行任务分开，这两处都可能卡住。', usedDiscussionIds: reports.map(r => r.id) }]
    const value = test.stage === 'summary'
      ? await call('代读全文概括', buildWholeSummaryPrompt({ source, purpose, ordered, reports }))
      : await call('代读段落观点', promptFor(test), 8192)
    return result(validateReadingBite(value, { bite, number: 1, sources: [], discussions: reports, readQuestions: new Set() }))
  }],
  tests: Object.entries(cases).map(([name, test]) => ({
    description: test.label,
    vars: { case: name },
    assert: [{ type: 'javascript', value: output => Boolean(test.expect({ value: typeof output === 'string' ? JSON.parse(output) : output })) }],
  })),
}
