param(
    [string]$Study = 'test/scratch/model-size-comparison',
    [string]$Package = 'test/scratch/automatic-training-out/CoRead-1.2.0-portable.zip'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$studyDir = (Resolve-Path -LiteralPath $Study).Path
$packageFile = Get-Item -LiteralPath $Package
$packageZip = [System.IO.Compression.ZipFile]::OpenRead($packageFile.FullName)
try {
    $trainingBytes = 0L
    $smallBytes = 0L
    foreach ($entry in $packageZip.Entries) {
        $entryName = $entry.FullName.Replace('\','/')
        if ($entryName -match 'models/local-training/') { $trainingBytes += $entry.CompressedLength }
        if ($entryName -match 'models/local-embedding/bge-small-zh-v1.5/') { $smallBytes += $entry.CompressedLength }
    }
} finally { $packageZip.Dispose() }
if ($trainingBytes -eq 0 -or $smallBytes -eq 0) { throw '源包缺少预期训练组件或 Small 模型' }
$modelDirs = @{
    small = (Resolve-Path -LiteralPath 'agent/models/local-embedding/bge-small-zh-v1.5').Path
    base = Join-Path $studyDir 'models/bge-base-zh-v1.5'
    large = Join-Path $studyDir 'models/bge-large-zh-v1.5'
}
$measurements = @()
foreach ($name in @('small','base','large')) {
    $zipFile = Join-Path $studyDir "$name-model-component.zip"
    if (Test-Path -LiteralPath $zipFile) { throw "目标已存在，避免混用旧测量：$zipFile" }
    $zip = [System.IO.Compression.ZipFile]::Open($zipFile, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($relative in @('config.json','tokenizer.json','tokenizer_config.json','onnx/model_quantized.onnx')) {
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $modelDirs[$name] $relative), $relative, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally { $zip.Dispose() }
    $compressed = (Get-Item -LiteralPath $zipFile).Length
    $measurements += [pscustomobject]@{Name=$name;MeasuredModelZipBytes=$compressed;EstimatedInferenceOnlyPackageBytes=$packageFile.Length-$trainingBytes-$smallBytes+$compressed}
}
$result = [pscustomobject]@{
    SourcePackageBytes=$packageFile.Length
    SourcePackageSHA256=(Get-FileHash -LiteralPath $packageFile.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    RemovedTrainingComponentCompressedBytes=$trainingBytes
    RemovedSmallComponentCompressedBytes=$smallBytes
    Models=$measurements
    Scope='Measured model-component ZIPs; full inference-only packages are arithmetic estimates from current ZIP entries, not built or smoke-tested releases. Other app/runtime files remain in the estimate; packaging and model integration changes may alter the final size.'
}
[System.IO.File]::WriteAllText((Join-Path $studyDir 'package-size-comparison.json'), ($result | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false))
$result | ConvertTo-Json -Depth 5
