/** 将已准备的便携训练运行时正式归位；只接受固定的通用基础权重，不接受个人检查点。 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { LOCAL_TRAINING_DIR } from '../lib/paths.js'
import { bootstrapLocalTraining } from './bootstrap-local-training.mjs'

const args = process.argv.slice(2)
const sourceFlag = args.indexOf('--source')
const stageFlag = args.indexOf('--stage')
const source = sourceFlag >= 0 ? path.resolve(args[sourceFlag + 1]) : LOCAL_TRAINING_DIR
const dest = stageFlag >= 0 ? path.resolve(args[stageFlag + 1]) : LOCAL_TRAINING_DIR
const expected = '354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026'
const weights = path.join(source, 'model', 'model.safetensors')
if (sourceFlag < 0 && !fs.existsSync(weights)) await bootstrapLocalTraining(source)
if (!fs.existsSync(weights) || createHash('sha256').update(fs.readFileSync(weights)).digest('hex') !== expected) {
  throw Error('缺少固定的通用 BGE 基础权重，或权重不匹配。请用 --source 指定已准备的便携 CPU 训练组件目录；不能使用个人训练模型。')
}
if (!fs.existsSync(path.join(source, 'python', 'python.exe'))) throw Error('缺少便携 CPU Python 运行时')
if (source !== dest) {
  if (fs.existsSync(dest)) throw Error('训练组件目标目录已存在，请使用新的目标目录')
  fs.mkdirSync(dest, { recursive: true })
  fs.cpSync(path.join(source, 'python'), path.join(dest, 'python'), {
    recursive: true, filter: file => path.basename(file) !== '__pycache__',
  })
  fs.mkdirSync(path.join(dest, 'model'))
  for (const name of ['config.json', 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'vocab.txt']) {
    fs.copyFileSync(path.join(source, 'model', name), path.join(dest, 'model', name))
  }
  for (const name of ['model-revision.txt', 'requirements-lock.txt']) {
    if (fs.existsSync(path.join(source, name))) fs.copyFileSync(path.join(source, name), path.join(dest, name))
  }
}
const check = spawnSync(path.join(dest, 'python', 'python.exe'), ['-I', '-B', '-c',
  'import torch, transformers, onnx, onnxruntime; assert torch.__version__ == "2.9.1+cpu"; assert transformers.__version__ == "4.57.3"; assert onnx.__version__ == "1.19.1"; assert onnxruntime.__version__ == "1.23.2"; print(torch.__version__, transformers.__version__)'],
{ windowsHide: true, encoding: 'utf8', env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } })
if (check.status !== 0) throw Error(`便携 CPU 训练组件不可用：${check.stderr || check.error || check.status}`)
console.log(`本地训练组件就绪：${dest}\n${check.stdout.trim()}`)
