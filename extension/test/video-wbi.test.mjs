import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const source = fs.readFileSync(new URL('../video-source.js', import.meta.url), 'utf8')
const start = source.indexOf('  // ── 小工具 / WBI 签名')
const end = source.indexOf('  // ── 当前视频')
assert.ok(start > 0 && end > start, 'video-source.js 里找不到 WBI 那一段')

/** 把 WBI 那一段抠出来，注入假的 fetch / console（不联外网）。 */
function load(fetchImpl) {
  const factory = new Function('fetch', 'console', 'API', `
    ${source.slice(start, end)}
    return { md5, mixinFromKeys, wbiQuery }
  `)
  return factory(fetchImpl, { warn() {} }, 'https://api.bilibili.com')
}

const navOk = (img, sub) => async () => ({
  ok: true,
  status: 200,
  json: async () => ({ code: 0, data: { wbi_img: { img_url: img, sub_url: sub } } }),
})

const IMG = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png'
const SUB = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
const MIXIN = 'ea1db124af3c7062474693fa704f4ff8'

test('md5 与 node:crypto 一致（含空串与长串）', () => {
  const { md5 } = load(navOk(IMG, SUB))
  const cases = ['', 'abc', 'The quick brown fox jumps over the lazy dog',
    'bvid=BV1qXknz1ExJ&cid=44153375767&isGaiaAvoided=false&wts=1796802768',
    'abc123&'.repeat(300)]
  for (const s of cases) assert.equal(md5(s), createHash('md5').update(s).digest('hex'))
})

test('mixinKey：两张 32 位口令按置换表取前 32 位（用 B 站公开示例的固定口令）', () => {
  const { mixinFromKeys } = load(navOk(IMG, SUB))
  assert.equal(mixinFromKeys('7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45'), MIXIN)
  assert.equal(mixinFromKeys('short', 'short'), '')
})

test('wbiQuery：参数排序、wts 参与 w_rid、w_rid 用 mixinKey 计算', async () => {
  const { wbiQuery } = load(navOk(IMG, SUB))
  const q = await wbiQuery({ bvid: 'BV1qXknz1ExJ', cid: 44153375767, isGaiaAvoided: 'false' })
  const params = Object.fromEntries(new URLSearchParams(q))
  assert.equal(params.bvid, 'BV1qXknz1ExJ')
  assert.equal(params.cid, '44153375767')
  assert.equal(params.isGaiaAvoided, 'false')
  assert.match(params.wts, /^\d{10}$/)
  // 排序：bvid < cid < isGaiaAvoided < wts
  assert.ok(q.indexOf('bvid=') < q.indexOf('cid='))
  assert.ok(q.indexOf('cid=') < q.indexOf('isGaiaAvoided='))
  assert.ok(q.indexOf('isGaiaAvoided=') < q.indexOf('wts='))
  // 关键：wts 必须进 md5，只在最后拼上的写法服务端不认（实测 HTTP 412）
  const base = q.slice(0, q.indexOf('&w_rid='))
  assert.ok(base.includes('wts='))
  assert.equal(params.w_rid, createHash('md5').update(base + MIXIN).digest('hex'))
})

test('取不到 WBI 密钥时退回无签名（不把整次代读卡死）', async () => {
  const { wbiQuery } = load(async () => { throw new Error('offline') })
  const q = await wbiQuery({ bvid: 'BV1qXknz1ExJ', cid: 44153375767, isGaiaAvoided: 'false' })
  assert.ok(!q.includes('w_rid='))
  assert.ok(q.includes('bvid=BV1qXknz1ExJ'))
})
