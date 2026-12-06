"""随便携包运行的 CPU 训练工作进程；无远程下载，无新旧模型效果比较。"""
import json
import os
import pathlib
import random
import sys
import time
import math
import importlib.util

PROCESS_STARTED = time.perf_counter()

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

import torch
from transformers import AutoModel, AutoTokenizer
from onnxruntime.quantization import quantize_dynamic, QuantType

IMPORT_SECONDS = time.perf_counter() - PROCESS_STARTED

spec = importlib.util.spec_from_file_location('training_loss', pathlib.Path(__file__).with_name('embedding-train-loss.py'))
loss_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(loss_module)


def peak_memory_bytes():
    if sys.platform != 'win32':
        return None
    import ctypes
    from ctypes import wintypes
    class Counters(ctypes.Structure):
        _fields_ = [('cb', wintypes.DWORD), ('faults', wintypes.DWORD)] + [
            (name, ctypes.c_size_t) for name in ['peak', 'working', 'peakPaged', 'paged',
                                              'peakNonPaged', 'nonPaged', 'pagefile', 'peakPagefile']]
    counters = Counters()
    counters.cb = ctypes.sizeof(counters)
    kernel = ctypes.WinDLL('kernel32')
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    psapi = ctypes.WinDLL('psapi')
    psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD]
    if not psapi.GetProcessMemoryInfo(kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
        raise ctypes.WinError()
    return counters.peak


def main():
    job_file = pathlib.Path(sys.argv[1])
    job = json.loads(job_file.read_text(encoding='utf-8'))
    torch.set_num_threads(job['threads'])
    torch.manual_seed(job.get('seed', 42))
    random.seed(job.get('seed', 42))
    load_started = time.perf_counter()
    model = AutoModel.from_pretrained(job['parent'], local_files_only=True, attn_implementation='eager')
    tokenizer = AutoTokenizer.from_pretrained(job['parent'], local_files_only=True)
    if not 0 < job['maxTokens'] <= model.config.max_position_embeddings:
        raise ValueError('训练长度超过模型位置编码上限')
    optimizer = torch.optim.AdamW(model.parameters(), lr=job['learningRate'],
                                 betas=tuple(job.get('adamBetas', [0.9, 0.999])),
                                 eps=job.get('adamEpsilon', 1e-8), weight_decay=job.get('weightDecay', 0.01))
    load_seconds = time.perf_counter() - load_started
    records = list(job['records'])
    random.shuffle(records)
    model.train()
    started = time.perf_counter()
    updates = 0
    epochs = job.get('epochs', 1)
    total_steps = math.ceil(len(records) / job['questionBatchSize']) * epochs
    warmup_steps = math.ceil(total_steps * job.get('warmupRatio', 0))
    def scale(step):
        if step < warmup_steps:
            return step / max(1, warmup_steps)
        return max(0.0, (total_steps - step) / max(1, total_steps - warmup_steps))
    scheduler = torch.optim.lr_scheduler.LambdaLR(optimizer, scale) if job.get('scheduler') == 'linear' else None

    def encode(texts):
        tokens = tokenizer(texts, padding=True, truncation=True, max_length=job['maxTokens'], return_tensors='pt')
        return torch.nn.functional.normalize(model(**tokens).last_hidden_state[:, 0], p=2, dim=1)

    batches = []
    for epoch in range(epochs):
        ordered = list(records)
        random.shuffle(ordered)
        batches.extend(ordered[offset:offset + job['questionBatchSize']]
                       for offset in range(0, len(ordered), job['questionBatchSize']))
    for batch in batches:
        optimizer.zero_grad(set_to_none=True)
        queries = encode([r.get('trainingQuery') or r.get('retrievalQuery') or r['question'] for r in batch])
        points = [p for r in batch for p in r['points']]
        descriptions = encode([p['matchedText'] for p in points])
        owners = [i for i, r in enumerate(batch) for _ in r['points']]
        targets = torch.tensor([1 if p['related'] else 0 for p in points])
        if job.get('loss') == 'contrastive':
            pair_loss = loss_module.contrastive_pair_loss(
                queries[torch.tensor(owners)], descriptions, targets, job['negativeMargin'])
        else:  # 开发对照允许复现旧版；正式任务显式指定标准损失。
            pair_loss = torch.nn.functional.cosine_embedding_loss(
                queries[torch.tensor(owners)], descriptions, targets * 2 - 1,
                margin=job['negativeMargin'], reduction='none')
        question_losses = []
        cursor = 0
        for record in batch:
            size = len(record['points'])
            question_losses.append(pair_loss[cursor:cursor + size].mean())
            cursor += size
        loss = torch.stack(question_losses).mean()
        if not torch.isfinite(loss):
            raise RuntimeError('训练损失不是有限数值')
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), job.get('maxGradNorm', 1.0), error_if_nonfinite=True)
        optimizer.step()
        if scheduler:
            scheduler.step()
        updates += 1
        print(json.dumps({'stage': 'training', 'update': updates, 'loss': loss.item()}), flush=True)

    train_seconds = time.perf_counter() - started
    if job.get('profileOnly'):
        result = {'updates': updates, 'questions': len(records), 'trainSeconds': train_seconds,
                  'questionsPerSecond': len(records) * epochs / train_seconds, 'peakMemoryBytes': peak_memory_bytes()}
        (job_file.parent / 'result.json').write_text(json.dumps(result), encoding='utf-8')
        print(json.dumps(result), flush=True)
        return
    save_started = time.perf_counter()
    output = pathlib.Path(job['output'])
    output.mkdir(parents=True, exist_ok=False)
    model.eval()
    model.save_pretrained(output)
    tokenizer.save_pretrained(output)
    save_seconds = time.perf_counter() - save_started

    class Export(torch.nn.Module):
        def __init__(self, base):
            super().__init__()
            self.base = base

        def forward(self, input_ids, attention_mask, token_type_ids):
            return self.base(input_ids=input_ids, attention_mask=attention_mask,
                             token_type_ids=token_type_ids).last_hidden_state

    onnx = output / 'onnx'
    onnx.mkdir()
    sample = tokenizer(['模型转换检查'], return_tensors='pt')
    export_started = time.perf_counter()
    torch.onnx.export(Export(model), (sample['input_ids'], sample['attention_mask'], sample['token_type_ids']),
                      str(onnx / 'model.onnx'), input_names=['input_ids', 'attention_mask', 'token_type_ids'],
                      output_names=['last_hidden_state'], dynamic_axes={
                          k: {0: 'batch', 1: 'sequence'} for k in
                          ['input_ids', 'attention_mask', 'token_type_ids', 'last_hidden_state']},
                      opset_version=17, dynamo=False)
    quantize_dynamic(str(onnx / 'model.onnx'), str(onnx / 'model_quantized.onnx'), weight_type=QuantType.QInt8)
    (onnx / 'model.onnx').unlink()  # 推理只用 q8；下一次训练从 safetensors 继续。
    result = {'updates': updates, 'questions': len(records), 'candidateLabels': sum(len(r['points']) for r in records),
              'trainedThrough': job['trainedThrough'], 'seconds': time.perf_counter() - started,
              'recipeId': job.get('id', 'legacy'), 'peakMemoryBytes': peak_memory_bytes(),
              'timings': {'imports': IMPORT_SECONDS, 'load': load_seconds, 'train': train_seconds,
                          'save': save_seconds, 'export': time.perf_counter() - export_started,
                          'process': time.perf_counter() - PROCESS_STARTED}}
    (job_file.parent / 'result.json').write_text(json.dumps(result), encoding='utf-8')
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    main()
