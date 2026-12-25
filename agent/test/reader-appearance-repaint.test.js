#!/usr/bin/env node
/**
 * 阅读器换肤后，过期的页会不会补画（2026-12 用户实测）。
 *
 * 现象：在 PDF 阅读器里把配色从米白换成夜间，翻到下一页仍是米白，只有那一页没变。
 * 原因：换肤只把 400px 内的过期页立刻入队；400–900px 的页已被
 * IntersectionObserver（900px 观察余量）算作相交，滚过去时不会再有『进入』回调，
 * 而滚动兜底 recoverStaleVisible() 的定时器字段一直没人调用 —— 这一页就永远停在旧配色。
 *
 * 这里盯住三条接线：换肤入队覆盖整个观察余量、滚动时会调兜底、兜底仍只补过期页。
 * 跑法：node --test agent/test/reader-appearance-repaint.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')
const SRC = fs.readFileSync(path.join(ROOT, 'extension', 'reader.js'), 'utf8')

/** 抠出一个函数的函数体（去掉注释，避免注释里的字被当成实现） */
function bodyOf(src, decl) {
  const clean = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const i = clean.indexOf(decl)
  assert.ok(i >= 0, `找不到 ${decl}（改名了就要同步改这里）`)
  const start = clean.indexOf('{', clean.indexOf(')', i))
  let depth = 0
  for (let k = start; k < clean.length; k++) {
    if (clean[k] === '{') depth++
    else if (clean[k] === '}') { depth--; if (depth === 0) return clean.slice(start, k + 1) }
  }
  assert.fail('花括号没配平')
}

test('换肤时重新入队的范围覆盖 IntersectionObserver 的整个观察余量', () => {
  const margin = /const RENDER_MARGIN = '(\d+)px/.exec(SRC)
  assert.ok(margin, '找不到 RENDER_MARGIN（观察余量）')
  const refresh = bodyOf(SRC, 'function refreshAppearancePage(')
  assert.ok(refresh.includes(`isPageNear(p, ${margin[1]})`),
    `换肤入队必须用观察余量 ${margin[1]}px；只用更小的可见余量时，观察器已算相交的那段页面不会再触发进入事件`)
  assert.ok(!/isPageNear\(p, 400\)/.test(refresh), '不能再只排 400px 内：那正是 400–900px 那页永远不换色的原因')
  assert.ok(/coread-appearance-change[\s\S]{0,500}for \(const p of state\.pages\) refreshAppearancePage\(p\)/.test(SRC),
    '换肤事件必须逐页标过期')
})

test('滚动时有兜底：把在观察余量内但仍过期的页补入渲染队列', () => {
  const scroll = bodyOf(SRC, 'function onScroll()')
  assert.ok(/scheduleStaleRecover\(\)/.test(scroll), 'onScroll 没调滚动兜底 → 换肤漏掉的页滚过来也不会补画')
  const schedule = bodyOf(SRC, 'function scheduleStaleRecover()')
  assert.ok(/state\.scrollRecoverTimer/.test(schedule), '兜底定时器要复用 state.scrollRecoverTimer，滚动事件不能每次排一串定时器')
  assert.ok(/recoverStaleVisible\(\)/.test(schedule), '定时器到点要真的扫过期页')
  const recover = bodyOf(SRC, 'function recoverStaleVisible()')
  assert.ok(/p\.rendered && !p\.needsRender/.test(recover), '只补没画过或已过期的页，不能每次滚动都重画好页')
  assert.ok(/enqueueRender\(p\.num, true\)/.test(recover), '兜底入队要绕过沉降期的开闸')
})
