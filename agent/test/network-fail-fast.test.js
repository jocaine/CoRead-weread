import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { isNetworkError, networkErrorMessage, canRetryError } from '../lib/error-classify.js'

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
test('连接失败：普通和逐字输出两种调用都首次失败即返回，不再内部重试三次', async () => {
  let calls = 0, waits = 0
  const error = new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
  const context = vm.createContext({
    isNetworkError, networkErrorMessage, canRetryError,
    callLLMOnce: async () => { calls++; throw error },
    callLLMStream: async function* () { calls++; throw error },
    sleep: async () => { waits++ }, console,
  })
  const ordinary = source.slice(source.indexOf('async function callLLM('), source.indexOf('function stripCodeBlocks('))
  const streaming = source.slice(source.indexOf('async function* callLLMStreamWithRetry('), source.indexOf('/**', source.indexOf('async function* callLLMStreamWithRetry(')))
  vm.runInContext(ordinary + '\n' + streaming, context)
  await assert.rejects(context.callLLM(), /UND_ERR_CONNECT_TIMEOUT/)
  assert.equal(calls, 1)
  await assert.rejects(context.callLLMStreamWithRetry().next(), /UND_ERR_CONNECT_TIMEOUT/)
  assert.equal(calls, 2)
  assert.equal(waits, 0)
})
