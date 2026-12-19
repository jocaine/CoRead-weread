// 自动代读设置页的最小运行测试：在 vm 里给 favorite-settings.js 一套假 DOM / chrome，
// 走一遍“改间隔 → 改定时 → 等待提示 → 暂停提示”，防止只做静态断言漏掉运行期错误。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function makeEl(id = '', init = {}) {
  const listeners = {}
  const el = {
    id, value: '', checked: false, disabled: false, hidden: false,
    textContent: '', placeholder: '', title: '', dataset: {}, style: {},
    children: [],
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn) },
    dispatch(type, event = {}) { for (const fn of listeners[type] || []) fn({ preventDefault() {}, ...event }) },
    append(...nodes) { this.children.push(...nodes) },
    setAttribute() {},
    focus() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    ...init,
  }
  return el
}

function boot() {
  const selected = { site: 'bilibili' }
  const elements = new Map()
  const get = id => {
    if (!elements.has(id)) elements.set(id, makeEl(id))
    return elements.get(id)
  }
  const site = get('nb-favorite-site')
  site.querySelector = selector => selector === 'input:checked' ? { value: selected.site } : null
  for (const id of ['nb-favorite-schedule-fields', 'nb-favorite-auto-error']) get(id).hidden = true
  get('nb-favorite-poll-minutes').value = '30'
  const document = {
    getElementById: id => get(id),
    querySelector: () => null,
    createElement: () => makeEl(),
  }
  const store = {}
  const changeListeners = [], messageListeners = []
  const chrome = {
    storage: {
      local: {
        get: async key => ({ [key]: store[key] }),
        set: async value => {
          const changes = {}
          for (const [key, next] of Object.entries(value)) {
            changes[key] = { oldValue: store[key], newValue: next }
            store[key] = next
          }
          for (const fn of changeListeners) fn(changes, 'local')
        },
      },
      onChanged: { addListener: fn => changeListeners.push(fn) },
    },
    runtime: { id: 'test', sendMessage: async () => ({ ok: true, state: null }),
      onMessage: { addListener: fn => messageListeners.push(fn) } },
  }
  const ctx = vm.createContext({ document, chrome, window: {}, console })
  vm.runInContext(fs.readFileSync(new URL('../auto-read-settings.js', import.meta.url), 'utf8'), ctx, { filename: 'auto-read-settings.js' })
  vm.runInContext(fs.readFileSync(new URL('../favorite-settings.js', import.meta.url), 'utf8'), ctx, { filename: 'favorite-settings.js' })
  return {
    store, chrome, document, get, queue: ctx.window.coreadFavoriteQueue,
    message(msg) { for (const fn of messageListeners) fn(msg, { id: 'test' }) },
    set(value) { return chrome.storage.local.set(value) },
  }
}

test('设置页：默认推荐 30 分钟、定时关闭、两条都收起；摘要值正确', async () => {
  const env = boot()
  await tick(); await tick()
  assert.equal(env.get('nb-favorite-poll-minutes').value, '30')
  assert.equal(env.get('nb-favorite-poll-value').textContent, '30 分钟')
  assert.equal(env.get('nb-favorite-schedule-enabled').checked, false)
  assert.equal(env.get('nb-favorite-schedule-fields').hidden, true)
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '未开启')
  assert.match(env.get('nb-favorite-poll-hint').textContent, /推荐 30 分钟/)
})

test('设置页：间隔可改；超出 15–1440 报错且不保存；低于 30 会标风险', async () => {
  const env = boot()
  await tick(); await tick()
  const poll = env.get('nb-favorite-poll-minutes')
  const hint = env.get('nb-favorite-poll-hint')
  poll.value = '60'
  poll.dispatch('change')
  await tick()
  assert.equal(env.store.coreadAutoReadSettings.pollMinutes, 60)
  assert.equal(env.get('nb-favorite-poll-value').textContent, '60 分钟')
  poll.value = '5'
  poll.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-auto-error').hidden, false)
  assert.match(env.get('nb-favorite-auto-error').textContent, /15–1440/)
  assert.equal(env.store.coreadAutoReadSettings.pollMinutes, 60, '非法值不能写进存储')
  assert.equal(env.get('nb-favorite-poll-value').textContent, '—')
  poll.value = '20'
  poll.dispatch('input')
  assert.equal(hint.dataset.warn, 'true')
  assert.match(hint.textContent, /低于 30 分钟/)
  poll.dispatch('change')
  await tick()
  assert.equal(env.store.coreadAutoReadSettings.pollMinutes, 20)
  poll.value = '30'
  poll.dispatch('change')
  await tick()
  assert.equal(poll.value, '30')
  assert.equal(env.store.coreadAutoReadSettings.pollMinutes, 30)
  assert.equal(env.get('nb-favorite-poll-value').textContent, '30 分钟')
})

test('设置页：定时任务起止时间完全手填；缺时间/相同/跨零点/关闭重开都按预期处理', async () => {
  const env = boot()
  await tick(); await tick()
  const enabled = env.get('nb-favorite-schedule-enabled')
  const start = env.get('nb-favorite-schedule-start'), end = env.get('nb-favorite-schedule-end')
  enabled.checked = true
  enabled.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-schedule-fields').hidden, false)
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '请选择时段')
  assert.match(env.get('nb-favorite-auto-error').textContent, /请选择开始和结束时间/)
  assert.equal(env.store.coreadAutoReadSettings, undefined, '没填完时间不能保存成开启')
  start.value = '20:00'
  start.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '请选择时段')
  assert.equal(env.store.coreadAutoReadSettings, undefined, '只有开始时间也不能保存成开启')
  end.value = '07:00'
  end.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '每天 20:00–次日 07:00')
  assert.equal(env.store.coreadAutoReadSettings.schedule.start, '20:00')
  assert.equal(env.store.coreadAutoReadSettings.schedule.end, '07:00')
  assert.equal(env.store.coreadAutoReadSettings.schedule.enabled, true)
  assert.equal(env.get('nb-favorite-auto-error').hidden, true)
  // 开始=结束不允许
  end.value = '20:00'
  end.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-auto-error').hidden, false)
  assert.match(env.get('nb-favorite-auto-error').textContent, /开始和结束不能相同/)
  assert.equal(env.store.coreadAutoReadSettings.schedule.end, '07:00', '非法时段不能写进存储')
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '请选择时段')
  end.value = '09:00'
  end.dispatch('change')
  await tick()
  assert.equal(env.store.coreadAutoReadSettings.schedule.end, '09:00')
  assert.equal(env.get('nb-favorite-auto-error').hidden, true)
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '每天 20:00–次日 09:00')
  // 关掉保留时间；再开时直接恢复
  enabled.checked = false
  enabled.dispatch('change')
  await tick()
  assert.equal(env.get('nb-favorite-schedule-fields').hidden, true)
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '未开启')
  assert.equal(env.store.coreadAutoReadSettings.schedule.enabled, false)
  enabled.checked = true
  enabled.dispatch('change')
  await tick()
  assert.equal(env.store.coreadAutoReadSettings.schedule.enabled, true)
  assert.equal(env.get('nb-favorite-schedule-value').textContent, '每天 20:00–次日 09:00')
})

test('设置页：等待定时时段时显示等待提示；暂停后显示暂停原因', async () => {
  const env = boot()
  await tick(); await tick()
  const now = new Date()
  const toClock = minutes => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  const nowMin = now.getHours() * 60 + now.getMinutes()
  await env.set({
    coreadAutoReadSettings: {
      pollMinutes: 30,
      schedule: { enabled: true, start: toClock((nowMin + 180) % 1440), end: toClock((nowMin + 240) % 1440) },
    },
  })
  await tick()
  assert.equal(env.get('nb-favorite-schedule-enabled').checked, true)
  await env.set({
    coreadFavoriteBinding: {
      id: '123', title: '待读收藏夹', checkedAt: Date.now() - 60_000, lastAttemptAt: Date.now() - 60_000, error: '',
      jobs: { BV1: { bvid: 'BV1', title: '一条视频', status: 'waiting' } },
    },
  })
  await tick()
  assert.match(env.get('nb-favorite-preview').textContent, /等待定时/)
  assert.match(env.get('nb-favorite-status').textContent, /1 支视频待处理/)
  assert.match(env.get('nb-favorite-status').textContent, /起$/)
  assert.match(env.queue()[0].favoritePhase, /等待定时/)
  env.message({ action: 'coreadFavoritePreparing', site: 'bilibili', id: 'BV1' })
  assert.match(env.get('nb-favorite-status').textContent, /正在读取「一条视频」/)
  assert.equal(env.queue()[0].favoritePhase, '正在读取内容…')
  assert.equal(env.queue([{ key: 'video_BV1', pending: true }]).length, 0)
  env.message({ action: 'coreadFavoritePreparing', site: 'bilibili', id: '' })
  const reason = '小红书安全限制（error_code=300013）：检测到异常访问'
  await env.set({
    coreadFavoriteBinding: {
      id: '123', title: '待读收藏夹', checkedAt: Date.now() - 60_000, lastAttemptAt: Date.now() - 60_000,
      error: reason, paused: { at: Date.now(), reason }, jobs: { BV1: { bvid: 'BV1', title: '一条视频', status: 'waiting' } },
    },
  })
  await tick()
  assert.match(env.get('nb-favorite-preview').textContent, /已暂停/)
  assert.match(env.get('nb-favorite-status').textContent, /上次尝试/)
  assert.match(env.get('nb-favorite-error').textContent, /先别连续重试/)
  assert.equal(env.get('nb-favorite-error').hidden, false)
})

test('视频列表：重新加入的笔记在原来的结果行显示排队状态', async () => {
  const env = boot()
  await tick()
  const id = 'a'.repeat(24)
  await env.set({
    coreadXhsFavoriteBinding: {
      jobs: { [id]: { id, title: '重新加入的笔记', status: 'waiting', readdedAt: Date.now() } },
    },
  })
  const history = { key: 'video_xhs_' + id, latestId: 42 }
  const queue = env.queue([history])
  assert.equal(queue.length, 1)
  assert.equal(queue[0].key, history.key)
  assert.equal(queue[0].latestId, 42)
  assert.equal(queue[0].favoritePhase, '排队待代读')
  assert.equal(env.queue([{ ...history, pending: true }]).length, 0)
})
