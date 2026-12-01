import type { FeatureFlags, FeatureId, LanguageSetting, ThreadKitSettings } from './types.ts'

export const FEATURE_IDS: readonly FeatureId[] = Object.freeze([
  'turnFork',
  'sidebarTree',
  'breadcrumbBar',
  'turnBookmarks',
  'treeBulkActions',
  'branchHistory',
])

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = Object.freeze({
  turnFork: true,
  sidebarTree: true,
  breadcrumbBar: true,
  turnBookmarks: true,
  treeBulkActions: true,
  branchHistory: true,
})

export const DEFAULT_SETTINGS: ThreadKitSettings = Object.freeze({
  features: DEFAULT_FEATURE_FLAGS,
  navigateAfterFork: true,
  showHoverCutLine: true,
  language: 'auto',
})

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function normalizeLanguage(raw: unknown): LanguageSetting {
  if (raw === 'zh-CN' || raw === 'en' || raw === 'auto') return raw
  if (typeof raw === 'string' && raw.trim().toLowerCase().startsWith('zh')) return 'zh-CN'
  if (typeof raw === 'string' && raw.trim().toLowerCase().startsWith('en')) return 'en'
  return DEFAULT_SETTINGS.language
}

/**
 * 规范化未知输入为严格合法的 `ThreadKitSettings`（缺失或非法字段回退默认值）。
 */
export function normalizeSettings(input: unknown): ThreadKitSettings {
  if (!isPlainRecord(input)) {
    return {
      ...DEFAULT_SETTINGS,
      features: { ...DEFAULT_FEATURE_FLAGS },
    }
  }

  const rawFeatures = isPlainRecord(input.features) ? input.features : {}
  const features: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS }
  for (const id of FEATURE_IDS) {
    if (typeof rawFeatures[id] === 'boolean') {
      features[id] = rawFeatures[id]
    }
  }

  return {
    features,
    navigateAfterFork:
      typeof input.navigateAfterFork === 'boolean'
        ? input.navigateAfterFork
        : DEFAULT_SETTINGS.navigateAfterFork,
    showHoverCutLine:
      typeof input.showHoverCutLine === 'boolean'
        ? input.showHoverCutLine
        : DEFAULT_SETTINGS.showHoverCutLine,
    language: normalizeLanguage(input.language),
  }
}

/**
 * 将部分补丁合并到当前设置中（支持按单个功能开关做增量热修改）。
 */
export function mergeSettings(current: ThreadKitSettings, patch: unknown): ThreadKitSettings {
  if (!isPlainRecord(patch)) return normalizeSettings(current)
  const nextFeatures = isPlainRecord(patch.features)
    ? { ...current.features, ...patch.features }
    : { ...current.features }

  return normalizeSettings({
    ...current,
    ...patch,
    features: nextFeatures,
  })
}
