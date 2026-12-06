import recipe from './embedding-training-recipe.json' with { type: 'json' }

export function validateTrainingRecipe(value) {
  const fields = new Set(['id', 'status', 'loss', 'learningRate', 'questionBatchSize', 'epochs', 'scheduler',
    'warmupRatio', 'weightDecay', 'adamBetas', 'adamEpsilon', 'maxGradNorm', 'negativeMargin', 'maxTokens', 'threads', 'seed'])
  const positive = x => Number.isFinite(x) && x > 0
  if (!value || Object.keys(value).some(key => !fields.has(key))
    || typeof value.id !== 'string' || !value.id || typeof value.status !== 'string'
    || value.loss !== 'contrastive' || !positive(value.learningRate)
    || !Number.isSafeInteger(value.questionBatchSize) || value.questionBatchSize < 1
    || !Number.isSafeInteger(value.epochs) || value.epochs < 1
    || !['constant', 'linear'].includes(value.scheduler)
    || !Number.isFinite(value.warmupRatio) || !(value.warmupRatio >= 0 && value.warmupRatio < 1)
    || !Number.isFinite(value.weightDecay) || !(value.weightDecay >= 0) || !positive(value.adamEpsilon)
    || !Array.isArray(value.adamBetas) || value.adamBetas.length !== 2 || value.adamBetas.some(x => !Number.isFinite(x) || !(x >= 0 && x < 1))
    || !positive(value.maxGradNorm) || !positive(value.negativeMargin) || value.negativeMargin > 2
    || !Number.isSafeInteger(value.maxTokens) || value.maxTokens < 1
    || !Number.isSafeInteger(value.threads) || value.threads < 1
    || !Number.isSafeInteger(value.seed) || value.seed < 0) throw Error('向量训练配方无效')
  return Object.freeze({ ...value, adamBetas: Object.freeze([...value.adamBetas]) })
}

export const EMBEDDING_TRAINING_RECIPE = validateTrainingRecipe(recipe)

/** 与真实检索保持相同的模型输入；原始问题另行保留，不用草稿替代。 */
export function trainingQueryOf(record) {
  const query = record.trainingQuery || record.retrievalQuery || record.question
  if (typeof query !== 'string' || !query.trim()) throw Error('训练反馈缺少实际检索输入')
  return query.trim()
}
