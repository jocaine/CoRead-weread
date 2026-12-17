/**
 * 模型 API 配置（lib/api-config.js）单测：
 *   1. 校验：地址/Key/模型 空值与非法 URL 的报错；规范化去掉尾斜杠
 *   2. 落盘 → 读回（临时文件，绝不碰真实的 agent/api-config.json）
 *   3. 生效优先级：插件文件 > 进程环境变量 > agent/.env 文件
 *
 * 注意：resolveApiConfig 的 .env 回退读的是固定路径（agent/.env），因此断言只覆盖
 * "进程环境变量已提供" 的路径；文件优先级用显式 configFile 覆盖。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  validateApiConfigInput,
  writeApiConfig,
  readApiConfigFile,
  resolveApiConfig,
  resolveEmbedConfig,
  validateVisionConfigInput,
  writeVisionConfig,
  resolveVisionConfig,
  isConfigured,
} from '../lib/api-config.js'

function tmpConfigFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-api-config-'))
  return path.join(dir, 'api-config.json')
}

test('validateApiConfigInput 拒绝空值与非法地址', () => {
  assert.equal(validateApiConfigInput({}).ok, false)
  assert.match(validateApiConfigInput({}).error, /API 地址/)
  assert.match(validateApiConfigInput({ apiBase: 'https://x/v1' }).error, /API Key/)
  assert.match(validateApiConfigInput({ apiBase: 'https://x/v1', apiKey: 'k' }).error, /模型/)
  assert.match(validateApiConfigInput({ apiBase: '不是地址', apiKey: 'k', model: 'm' }).error, /URL/)
  assert.match(validateApiConfigInput({ apiBase: 'ftp://x/v1', apiKey: 'k', model: 'm' }).error, /http/)
})

test('validateApiConfigInput 去空格与尾斜杠', () => {
  const r = validateApiConfigInput({ apiBase: ' https://api.deepseek.com/v1/ ', apiKey: ' sk-1 ', model: ' deepseek-chat ' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.value, { apiBase: 'https://api.deepseek.com/v1', apiKey: 'sk-1', model: 'deepseek-chat' })
})

test('writeApiConfig / readApiConfigFile 往返（临时文件）', () => {
  const file = tmpConfigFile()
  assert.deepEqual(readApiConfigFile(file), {})
  writeApiConfig({ apiBase: 'https://api.deepseek.com/v1/', apiKey: 'sk-abc', model: 'deepseek-chat' }, file)
  assert.deepEqual(readApiConfigFile(file), {
    apiBase: 'https://api.deepseek.com/v1', apiKey: 'sk-abc', model: 'deepseek-chat',
  })
  fs.writeFileSync(file, '{ 坏 JSON')
  assert.deepEqual(readApiConfigFile(file), {})
})

test('resolveApiConfig：插件文件优先于进程环境变量', () => {
  const file = tmpConfigFile()
  writeApiConfig({ apiBase: 'https://plugin.example/v1', apiKey: 'plugin-key', model: 'plugin-model' }, file)
  const cfg = resolveApiConfig(
    { COREAD_API_BASE: 'https://env.example/v1', COREAD_API_KEY: 'env-key', COREAD_MODEL: 'env-model' },
    file, path.join(path.dirname(file), 'no-such.env'))
  assert.deepEqual(cfg, {
    apiBase: 'https://plugin.example/v1', apiKey: 'plugin-key', model: 'plugin-model', source: 'plugin',
  })
})

test('resolveApiConfig：文件里显式空值不再回退 .env（避免界面显示与实际取值不一致）', () => {
  const file = tmpConfigFile()
  writeApiConfig({ apiBase: '', apiKey: '', model: '' }, file)
  const cfg = resolveApiConfig(
    { COREAD_API_BASE: 'https://env.example/v1', COREAD_API_KEY: 'env-key' },
    file, path.join(path.dirname(file), 'no-such.env'))
  assert.equal(cfg.apiKey, '')
  assert.equal(cfg.apiBase, '')
  assert.equal(cfg.source, 'plugin')
  assert.equal(isConfigured(cfg), false)
})

test('resolveApiConfig：无插件文件时用进程环境变量，model 缺省回退 deepseek-flash', () => {
  const file = tmpConfigFile()
  const cfg = resolveApiConfig(
    { COREAD_API_BASE: 'https://env.example/v1/', COREAD_API_KEY: 'env-key' },
    file, path.join(path.dirname(file), 'no-such.env'))
  assert.deepEqual(cfg, {
    apiBase: 'https://env.example/v1', apiKey: 'env-key', model: 'deepseek-flash', source: 'env',
  })
  assert.equal(isConfigured(cfg), true)
})

test('resolveApiConfig：进程环境变量缺失时回退 agent/.env 文件（receiver 不带 --env-file 的场景）', () => {
  const file = tmpConfigFile()
  const envFile = path.join(path.dirname(file), '.env')
  fs.writeFileSync(envFile, [
    '# 注释行不参与解析',
    'COREAD_API_KEY=from-env-file',
    'export COREAD_API_BASE="https://dotenv.example/v1/"',
    'COREAD_MODEL=dotenv-model',
    '',
  ].join('\n'))
  const cfg = resolveApiConfig({}, file, envFile)
  assert.deepEqual(cfg, {
    apiBase: 'https://dotenv.example/v1', apiKey: 'from-env-file', model: 'dotenv-model', source: 'env',
  })
})

test('resolveApiConfig：什么都没有 → 未配置且 model 仍是默认值', () => {
  const file = tmpConfigFile()
  const cfg = resolveApiConfig({}, file, path.join(path.dirname(file), 'no-such.env'))
  assert.equal(cfg.source, 'none')
  assert.equal(isConfigured(cfg), false)
  assert.equal(cfg.model, 'deepseek-flash')
})

test('isConfigured：地址或 key 缺一即为未配置（model 有默认值）', () => {
  assert.equal(isConfigured({ apiBase: 'https://x/v1', apiKey: 'k' }), true)
  assert.equal(isConfigured({ apiBase: '', apiKey: 'k' }), false)
  assert.equal(isConfigured({ apiBase: 'https://x/v1', apiKey: '' }), false)
  assert.equal(isConfigured(null), false)
})

// ── 向量配置（2026-10-30）：与聊天配置同一份文件、不同三个字段 ────────────────

test('writeApiConfig：不认识的字段（embedding 配置）原样保留——侧栏保存一次不能把它们抹掉', () => {
  const file = tmpConfigFile()
  fs.writeFileSync(file, JSON.stringify({
    apiBase: 'https://old/v1', apiKey: 'old', model: 'old',
    embedBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    embedKey: 'sk-embed', embedModel: 'text-embedding-v4',
  }, null, 2))
  writeApiConfig({ apiBase: 'https://new/v1', apiKey: 'new', model: 'new' }, file)
  const back = readApiConfigFile(file)
  assert.equal(back.apiBase, 'https://new/v1', '三个聊天字段照旧被覆盖')
  assert.equal(back.embedKey, 'sk-embed', 'embedKey 不被抹掉（这正是这个测试要守住的东西）')
  assert.equal(back.embedModel, 'text-embedding-v4')
})

test('resolveEmbedConfig：三个字段齐了才算已配置；文件优先于环境变量；没有默认地址', () => {
  const file = tmpConfigFile()
  fs.writeFileSync(file, JSON.stringify({
    embedBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
    embedKey: 'sk-embed', embedModel: 'text-embedding-v4',
  }, null, 2))
  const cfg = resolveEmbedConfig(
    { COREAD_EMBED_API_BASE: 'https://env.example/v1', COREAD_EMBED_API_KEY: 'env', COREAD_EMBED_MODEL: 'env-m' },
    file, path.join(path.dirname(file), 'no-such.env'))
  assert.deepEqual(cfg, {
    embedBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    embedKey: 'sk-embed', embedModel: 'text-embedding-v4', configured: true,
  })
  // 什么都没有 → 未配置，且**不给默认地址**（给默认值会让人以为配好了却调不通）
  const empty = resolveEmbedConfig({}, tmpConfigFile(), path.join(path.dirname(file), 'no-such.env'))
  assert.deepEqual(empty, { embedBase: '', embedKey: '', embedModel: '', configured: false })
})

// ── 翻译 / 识图配置（2026-12）：从工具箱搬进模型 API 配置 ──────────────────────

test('validateVisionConfigInput 允许三项全空（沿用对话模型），非法地址仍拒绝', () => {
  assert.deepEqual(validateVisionConfigInput({}), {
    ok: true, value: { visionBase: '', visionKey: '', visionModel: '' },
  })
  const bad = validateVisionConfigInput({ visionBase: '不是地址' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /URL/)
  const ftp = validateVisionConfigInput({ visionBase: 'ftp://x/v1' })
  assert.equal(ftp.ok, false)
  assert.match(ftp.error, /http/)
  const ok = validateVisionConfigInput({
    visionBase: ' https://api.example.com/v1/ ', visionKey: ' sk-v ', visionModel: ' vision-m ',
  })
  assert.deepEqual(ok.value, {
    visionBase: 'https://api.example.com/v1', visionKey: 'sk-v', visionModel: 'vision-m',
  })
})

test('writeVisionConfig 只改三个 vision 字段，同一文件里的对话 / 向量配置原样保留', () => {
  const file = tmpConfigFile()
  fs.writeFileSync(file, JSON.stringify({
    apiBase: 'https://chat/v1', apiKey: 'chat-key', model: 'chat-m',
    embedBase: 'https://embed/v1', embedKey: 'embed-key', embedModel: 'embed-m',
  }, null, 2))
  writeVisionConfig({ visionBase: ' https://vision/v1/ ', visionKey: 'vk', visionModel: 'vm' }, file)
  const back = readApiConfigFile(file)
  assert.equal(back.apiBase, 'https://chat/v1')
  assert.equal(back.apiKey, 'chat-key')
  assert.equal(back.embedKey, 'embed-key')
  assert.equal(back.visionBase, 'https://vision/v1')
  assert.equal(back.visionKey, 'vk')
  assert.equal(back.visionModel, 'vm')
})

test('resolveVisionConfig：空项沿用对话模型，自己填的项优先；文件里的空值不再回退环境变量', () => {
  const file = tmpConfigFile()
  const noEnv = path.join(path.dirname(file), 'no-such.env')
  writeApiConfig({ apiBase: 'https://chat/v1', apiKey: 'chat-key', model: 'chat-m' }, file)
  const inherited = resolveVisionConfig({}, file, noEnv)
  assert.deepEqual(inherited, {
    visionBase: '', visionKey: '', visionModel: '',
    effective: { apiBase: 'https://chat/v1', apiKey: 'chat-key', model: 'chat-m' },
    configured: true,
  })

  writeVisionConfig({ visionBase: 'https://vision/v1/', visionKey: '', visionModel: 'vision-m' }, file)
  const overridden = resolveVisionConfig({}, file, noEnv)
  assert.equal(overridden.effective.apiBase, 'https://vision/v1')
  assert.equal(overridden.effective.apiKey, 'chat-key', '空着的 Key 仍然沿用对话模型')
  assert.equal(overridden.effective.model, 'vision-m')

  // 文件里显式写空值（用户清空过）时，即使环境里有 COREAD_VISION_* 也不该「复活」
  writeVisionConfig({}, file)
  const cleared = resolveVisionConfig(
    { COREAD_VISION_API_BASE: 'https://env-vision/v1', COREAD_VISION_MODEL: 'env-vision-m' },
    file, noEnv,
  )
  assert.equal(cleared.effective.apiBase, 'https://chat/v1')
  assert.equal(cleared.effective.model, 'chat-m')
})
