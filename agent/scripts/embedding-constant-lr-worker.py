"""仅开发实验：分离 Adam 状态与学习率调度重启，不修改随包训练程序。"""
import gc
import hashlib
import importlib.util
import json
import math
import pathlib
import random
import sys
import time

started = time.perf_counter()
spec = importlib.util.spec_from_file_location('core', pathlib.Path(__file__).parents[1] / 'lib/embedding-train.py')
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
torch = core.torch
job_file = pathlib.Path(sys.argv[1])
job = json.loads(job_file.read_text(encoding='utf-8'))
torch.set_num_threads(job['threads'])
output = pathlib.Path(job['output'])
output.mkdir(parents=True, exist_ok=True)
records = job['records']
segments = [records[i:i+64] for i in range(0, len(records), 64)]
total_steps = sum(math.ceil(len(r) / job['questionBatchSize']) for r in segments)
assert len(records) == 512 and len(segments) == 8
assert job['schedulePolicy'] == 'constant' and job['optimizerPolicy'] == 'reset'


def sha(file):
    return hashlib.sha256(pathlib.Path(file).read_bytes()).hexdigest()


def train_segment(rows, parent, state, done_steps, number):
    torch.manual_seed(job['seed'])
    random.seed(job['seed'])
    model = core.AutoModel.from_pretrained(parent, local_files_only=True, attn_implementation='eager')
    tokenizer = core.AutoTokenizer.from_pretrained(parent, local_files_only=True)
    optimizer = torch.optim.AdamW(model.parameters(), lr=job['learningRate'], betas=tuple(job['adamBetas']),
                                 eps=job['adamEpsilon'], weight_decay=job['weightDecay'])
    if state is not None:
        optimizer.load_state_dict(state)
    ordered = list(rows)
    random.shuffle(ordered)
    ordered = list(ordered)
    random.shuffle(ordered)  # 与正式 worker 的 records shuffle 和 epoch shuffle 一致。
    batches = [ordered[i:i+job['questionBatchSize']] for i in range(0, len(ordered), job['questionBatchSize'])]
    schedule_steps = len(batches) if job['schedulePolicy'] == 'restart' else total_steps
    warmup = math.ceil(schedule_steps * job['warmupRatio'])

    def lr_scale(step):
        if job['schedulePolicy'] == 'constant':
            return 1.0
        if step < warmup:
            return step / max(1, warmup)
        return max(0.0, (schedule_steps-step) / max(1, schedule_steps-warmup))

    def encode(texts):
        tokens = tokenizer(texts, padding=True, truncation=True, max_length=job['maxTokens'], return_tensors='pt')
        return torch.nn.functional.normalize(model(**tokens).last_hidden_state[:, 0], p=2, dim=1)

    model.train()
    losses, rates, norms = [], [], []
    train_started = time.perf_counter()
    for i, batch in enumerate(batches):
        rate = job['learningRate'] * lr_scale(i if job['schedulePolicy'] == 'restart' else done_steps+i)
        for group in optimizer.param_groups:
            group['lr'] = rate
        optimizer.zero_grad(set_to_none=True)
        queries = encode([r.get('trainingQuery') or r.get('retrievalQuery') or r['question'] for r in batch])
        points = [p for r in batch for p in r['points']]
        descriptions = encode([p['matchedText'] for p in points])
        owners = [i for i, r in enumerate(batch) for _ in r['points']]
        targets = torch.tensor([1 if p['related'] else 0 for p in points])
        if job['loss'] == 'contrastive':
            per_pair = core.loss_module.contrastive_pair_loss(queries[torch.tensor(owners)], descriptions, targets, job['negativeMargin'])
        else:
            per_pair = torch.nn.functional.cosine_embedding_loss(queries[torch.tensor(owners)], descriptions, targets*2-1,
                                                                margin=job['negativeMargin'], reduction='none')
        cursor, question_losses = 0, []
        for row in batch:
            size = len(row['points'])
            question_losses.append(per_pair[cursor:cursor+size].mean())
            cursor += size
        loss = torch.stack(question_losses).mean()
        if not torch.isfinite(loss):
            raise RuntimeError('Non-finite training loss')
        loss.backward()
        norm = torch.nn.utils.clip_grad_norm_(model.parameters(), job['maxGradNorm'], error_if_nonfinite=True)
        optimizer.step()
        losses.append(loss.item())
        rates.append(rate)
        norms.append(norm.item())
    train_seconds = time.perf_counter()-train_started
    model.eval()
    model.save_pretrained(output)
    tokenizer.save_pretrained(output)
    digest = sha(output / 'model.safetensors')
    expected = job.get('parityHashes', {}).get(str(number))
    if expected and digest != expected:
        raise RuntimeError(f'Baseline parity failed at segment {number}: {digest} != {expected}')
    result = {'segment': number, 'questions': len(rows), 'updates': len(batches), 'trainedQuestions': min(number*64, len(records)),
              'trainSeconds': train_seconds, 'meanLoss': sum(losses)/len(losses), 'maxGradientNormBeforeClip': max(norms),
              'clippedUpdates': sum(n > job['maxGradNorm'] for n in norms), 'usedLearningRates': rates,
              'floatSHA256': digest, 'parityVerified': bool(expected), 'parent': str(parent)}
    print(json.dumps(result), flush=True)
    return optimizer.state_dict() if job['optimizerPolicy'] == 'carry' else None, result


state, parent, done, results = None, pathlib.Path(job['parent']), 0, []
for number, rows in enumerate(segments, 1):
    state, result = train_segment(rows, parent, state, done, number)
    done += result['updates']
    results.append(result)
    parent = output
    gc.collect()
    progress = {'name': job['name'], 'segments': results, 'updates': done, 'peakMemoryBytes': core.peak_memory_bytes()}
    (job_file.parent / 'progress.json').write_text(json.dumps(progress, indent=2), encoding='utf-8')

del state
gc.collect()
model = core.AutoModel.from_pretrained(output, local_files_only=True, attn_implementation='eager').eval()
tokenizer = core.AutoTokenizer.from_pretrained(output, local_files_only=True)


class Export(torch.nn.Module):
    def __init__(self, base):
        super().__init__()
        self.base = base

    def forward(self, input_ids, attention_mask, token_type_ids):
        return self.base(input_ids=input_ids, attention_mask=attention_mask, token_type_ids=token_type_ids).last_hidden_state


onnx = output / 'onnx'
onnx.mkdir(exist_ok=True)
sample = tokenizer(['模型转换检查'], return_tensors='pt')
torch.onnx.export(Export(model), (sample['input_ids'], sample['attention_mask'], sample['token_type_ids']),
                 str(onnx/'model.onnx'), input_names=['input_ids','attention_mask','token_type_ids'], output_names=['last_hidden_state'],
                 dynamic_axes={k:{0:'batch',1:'sequence'} for k in ['input_ids','attention_mask','token_type_ids','last_hidden_state']},
                 opset_version=17, dynamo=False)
core.quantize_dynamic(str(onnx/'model.onnx'), str(onnx/'model_quantized.onnx'), weight_type=core.QuantType.QInt8)
(onnx/'model.onnx').unlink()
result = {'name':job['name'], 'questions':len(records), 'candidateLabels':sum(len(r['points']) for r in records), 'updates':done,
          'seconds':time.perf_counter()-started, 'peakMemoryBytes':core.peak_memory_bytes(), 'segments':results,
          'floatSHA256':sha(output/'model.safetensors'), 'onnxSHA256':sha(onnx/'model_quantized.onnx')}
if job.get('parityOnnxHash') and result['onnxSHA256'] != job['parityOnnxHash']:
    raise RuntimeError('Baseline ONNX parity failed')
(job_file.parent/'result.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
print(json.dumps({'complete':job['name'],'updates':done,'seconds':result['seconds']}),flush=True)
