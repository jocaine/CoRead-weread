"""下载开发对照用的固定版本量化模型；不写入发行模型目录。"""
import hashlib
import json
import pathlib
import sys
import urllib.request

root = pathlib.Path(sys.argv[1]).resolve()
revisions = {
    'bge-base-zh-v1.5': '71e50dc531959f9e04ebf190ea25b00261a0a186',
    'bge-large-zh-v1.5': 'a48549b3259a6165364f226599cd91f39923d5d5',
}
files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
for name, revision in revisions.items():
    with urllib.request.urlopen(f'https://huggingface.co/api/models/Xenova/{name}/revision/{revision}?blobs=true', timeout=60) as response:
        metadata = json.load(response)
    manifest = {'repository': 'Xenova/' + name, 'revision': revision, 'files': {}}
    for filename in files:
        item = next(x for x in metadata['siblings'] if x['rfilename'] == filename)
        expected = item.get('lfs', {}).get('sha256')
        target = root / name / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            partial = target.with_suffix(target.suffix + '.download')
            with urllib.request.urlopen(f'https://huggingface.co/Xenova/{name}/resolve/{revision}/{filename}', timeout=120) as response, partial.open('wb') as output:
                while block := response.read(4 * 1024 * 1024):
                    output.write(block)
            partial.replace(target)
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if expected and digest != expected:
            raise ValueError('SHA256 mismatch: ' + str(target))
        if target.stat().st_size != item['size']:
            raise ValueError('Size mismatch: ' + str(target))
        manifest['files'][filename] = {'bytes': target.stat().st_size, 'sha256': digest, 'publisherSHA256': expected}
        print(json.dumps({'model': name, 'file': filename, 'bytes': target.stat().st_size, 'verified': True}), flush=True)
    (root / name / 'download-manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
