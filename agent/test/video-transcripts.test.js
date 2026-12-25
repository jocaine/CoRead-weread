import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readVideoTranscript, saveVideoTranscript } from '../lib/video-transcripts.js'

test('字幕缓存保存时间轴、剔除音频地址，重启读取并拒绝无效数据', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-transcript-'))
  const key = 'video_dy_7710926072979721482'
  try {
    assert.equal(readVideoTranscript(key, directory), null)
    saveVideoTranscript(key, { text: '测试字幕', title: '视频', address: 'https://media.test/audio',
      segments: [{ start: 0, end: 2.5, text: '测试字幕' }] }, directory)
    const value = readVideoTranscript(key, directory)
    assert.equal(value.text, '测试字幕')
    assert.deepEqual(value.segments, [{ start: 0, end: 2.5, text: '测试字幕' }])
    assert.equal(value.address, undefined)
    assert.deepEqual(fs.readdirSync(directory), [key + '.json'])
    assert.throws(() => saveVideoTranscript(key, { text: '' }, directory))
    assert.throws(() => saveVideoTranscript(key, { text: '坏数据', segments: [{ start: 5, end: 1, text: '坏' }] }, directory))
    assert.equal(readVideoTranscript(key, directory).text, '测试字幕')
    assert.throws(() => readVideoTranscript('../other', directory))
    const tail = { start: 7190, end: 7200.25, text: '两小时后的结尾' }
    saveVideoTranscript(key, { text: tail.text, segments: [tail] }, directory)
    assert.deepEqual(readVideoTranscript(key, directory).segments, [tail])
    fs.writeFileSync(path.join(directory, key + '.json'), '{')
    assert.equal(readVideoTranscript(key, directory), null)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('B 站视频的字幕缓存按 BV 号和分 P 保存，拒绝奇怪编号', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-transcript-bili-'))
  try {
    for (const key of ['video_BV1qXknz1ExJ', 'video_BV1qXknz1ExJ_p2']) {
      saveVideoTranscript(key, { text: 'B 站语音转写', segments: [{ start: 0, end: 2, text: 'B 站语音转写' }] }, directory)
      assert.equal(readVideoTranscript(key, directory).text, 'B 站语音转写')
    }
    for (const key of ['video_BV', 'video_BV1qXknz1ExJ_p0', 'video_BV1qXknz1ExJ_p', 'video_BV1qXknz1ExJ_x']) {
      assert.throws(() => readVideoTranscript(key, directory), /视频字幕编号无效/)
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})
