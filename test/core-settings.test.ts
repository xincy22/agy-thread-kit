import { describe, expect, it } from 'vitest'
import { DEFAULT_FEATURE_FLAGS, DEFAULT_SETTINGS, mergeSettings, normalizeSettings } from '../src/core/settings.ts'

describe('core/settings', () => {
  it('returns default settings when input is missing or malformed', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings('bad')).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings([])).toEqual(DEFAULT_SETTINGS)
  })

  it('normalizes partial feature flags and language aliases safely', () => {
    const s = normalizeSettings({
      features: { breadcrumbBar: false, turnBookmarks: 'invalid' },
      navigateAfterFork: false,
      language: 'zh_TW',
    })
    expect(s.features).toEqual({
      ...DEFAULT_FEATURE_FLAGS,
      breadcrumbBar: false,
      turnBookmarks: true,
    })
    expect(s.navigateAfterFork).toBe(false)
    expect(s.showHoverCutLine).toBe(true)
    expect(s.language).toBe('zh-CN')
  })

  it('merges incremental patches without clobbering sibling feature flags', () => {
    const initial = normalizeSettings({
      features: { breadcrumbBar: false },
      navigateAfterFork: true,
    })
    const next = mergeSettings(initial, {
      features: { turnBookmarks: false },
      showHoverCutLine: false,
    })
    expect(next.features.breadcrumbBar).toBe(false)
    expect(next.features.turnBookmarks).toBe(false)
    expect(next.features.turnFork).toBe(true)
    expect(next.navigateAfterFork).toBe(true)
    expect(next.showHoverCutLine).toBe(false)
  })
})
