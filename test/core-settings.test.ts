import { describe, expect, it } from 'vitest'
import { DEFAULT_FEATURE_FLAGS, DEFAULT_SETTINGS, mergeSettings, normalizeSettings } from '../src/core/settings.ts'

describe('core/settings', () => {
  it('returns default settings when input is missing or malformed', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings('bad')).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings([])).toEqual(DEFAULT_SETTINGS)
  })

  it('normalizes partial feature flags, ignores removed legacy keys, and maps language aliases safely', () => {
    const s = normalizeSettings({
      features: { branchHistory: false, turnBookmarks: 'invalid', breadcrumbBar: false },
      navigateAfterFork: false,
      language: 'zh_TW',
    })
    expect(s.features).toEqual({
      ...DEFAULT_FEATURE_FLAGS,
      branchHistory: false,
      turnBookmarks: true,
    })
    expect('breadcrumbBar' in s.features).toBe(false)
    expect(s.navigateAfterFork).toBe(false)
    expect(s.showHoverCutLine).toBe(true)
    expect(s.language).toBe('zh-CN')
  })

  it('merges incremental patches without clobbering sibling feature flags', () => {
    const initial = normalizeSettings({
      features: { branchHistory: false },
      navigateAfterFork: true,
    })
    const next = mergeSettings(initial, {
      features: { turnBookmarks: false },
      showHoverCutLine: false,
    })
    expect(next.features.branchHistory).toBe(false)
    expect(next.features.turnBookmarks).toBe(false)
    expect(next.features.turnFork).toBe(true)
    expect(next.navigateAfterFork).toBe(true)
    expect(next.showHoverCutLine).toBe(false)
  })
})
