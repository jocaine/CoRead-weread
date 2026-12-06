"""开发诊断：冻结浮点编码器的分数分布及负例惩罚覆盖率，可包含训练模式 dropout。"""
import argparse
import json
import os
import pathlib

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
import torch
from transformers import AutoModel, AutoTokenizer

p = argparse.ArgumentParser()
p.add_argument('--dataset', required=True)
p.add_argument('--checkpoint', required=True)
p.add_argument('--out', required=True)
p.add_argument('--mode', choices=['eval', 'train'], default='eval')
p.add_argument('--seed', type=int, default=42)
a = p.parse_args()
torch.set_num_threads(2)
rows = json.loads(pathlib.Path(a.dataset).read_text(encoding='utf-8'))['train']
model = AutoModel.from_pretrained(a.checkpoint, local_files_only=True, attn_implementation='eager').eval()
torch.manual_seed(a.seed)
if a.mode == 'train':
    model.train()
tokenizer = AutoTokenizer.from_pretrained(a.checkpoint, local_files_only=True)
query = lambda r: r.get('trainingQuery') or r.get('retrievalQuery') or r['question']
texts = list(dict.fromkeys(t for r in rows for t in [query(r)] + [d['matchedText'] for d in r['points']]))
def encode(batch):
    tokens = tokenizer(batch, padding=True, truncation=True, max_length=512, return_tensors='pt')
    return torch.nn.functional.normalize(model(**tokens).last_hidden_state[:, 0], p=2, dim=1)


vectors = {}
if a.mode == 'eval':
    with torch.inference_mode():
        for offset in range(0, len(texts), 10):
            batch = texts[offset:offset+10]
            vectors.update(zip(batch, encode(batch).cpu()))
positive, negative = [], []
for row in rows:
    with torch.inference_mode():
        q = vectors[query(row)] if a.mode == 'eval' else encode([query(row)])[0]
        descriptions = None if a.mode == 'eval' else encode([p['matchedText'] for p in row['points']])
    for index, point in enumerate(row['points']):
        d = vectors[point['matchedText']] if a.mode == 'eval' else descriptions[index]
        score = torch.dot(q, d).item()
        (positive if point['related'] else negative).append(score)


def distribution(values):
    if not values:
        return {'count': 0, 'mean': None, 'quantiles': {}}
    ordered = sorted(values)
    return {'count': len(values), 'mean': sum(values)/len(values),
            'quantiles': {str(q): ordered[round((len(ordered)-1)*q)] for q in [0, .1, .25, .5, .75, .9, 1]}}


report = {'checkpoint': str(pathlib.Path(a.checkpoint).resolve()), 'questions': len(rows),
          'mode': a.mode, 'seed': a.seed,
          'scope': 'Frozen FP32 weights; train mode includes dropout with one question and its candidates per forward; no optimizer updates. Active rate is not retrieval quality or a probability boundary.',
          'positive': distribution(positive), 'negative': distribution(negative), 'margins': []}
for margin in [0, .25, .5, .75, 1, 1.5]:
    cutoff = 1-margin
    active = [s for s in negative if s > cutoff]
    report['margins'].append({'margin': margin, 'negativeCosineCutoff': cutoff,
                              'activeNegatives': len(active), 'negativeActiveFraction': len(active)/len(negative) if negative else None,
                              'meanNegativeLoss': sum(.5*max(0, s-cutoff)**2 for s in negative)/len(negative) if negative else None,
                              'meanNegativeDerivativeMagnitude': sum(max(0, s-cutoff) for s in negative)/len(negative) if negative else None})
pathlib.Path(a.out).parent.mkdir(parents=True, exist_ok=True)
pathlib.Path(a.out).write_text(json.dumps(report, indent=2), encoding='utf-8')
print(json.dumps(report), flush=True)
