import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, mergeSettings, normalizeSettings } from '../core/settings.ts'
import type {
  ClientStateSnapshot,
  LineageEdge,
  PendingHydration,
  PersistedState,
  ThreadKitSettings,
  TurnBookmark,
} from '../core/types.ts'
import { writeJsonAtomicSync } from './platform.ts'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 160 && !FORBIDDEN_KEYS.has(id)
}

function normalizeStringArray(raw: unknown, maxItems = 2000): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (!isSafeId(item)) continue
    const clean = item.trim()
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeLineage(raw: unknown): Record<string, LineageEdge> {
  const out: Record<string, LineageEdge> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, val] of Object.entries(raw)) {
    if (!isSafeId(key) || !val || typeof val !== 'object') continue
    const edge = val as Partial<LineageEdge>
    if (!isSafeId(edge.parentId)) continue
    const childId = key.trim()
    const parentId = edge.parentId.trim()
    if (childId === parentId) continue
    out[childId] = {
      childId,
      parentId,
      forkTurnIndex:
        typeof edge.forkTurnIndex === 'number' && edge.forkTurnIndex > 0
          ? Math.floor(edge.forkTurnIndex)
          : 1,
      ...(typeof edge.forkStepIndex === 'number' && edge.forkStepIndex >= 0
        ? { forkStepIndex: Math.floor(edge.forkStepIndex) }
        : {}),
      createdAt:
        typeof edge.createdAt === 'number' && Number.isFinite(edge.createdAt)
          ? edge.createdAt
          : 0,
    }
  }
  return out
}

function normalizeBookmarks(raw: unknown): Record<string, TurnBookmark[]> {
  const out: Record<string, TurnBookmark[]> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [cid, list] of Object.entries(raw)) {
    if (!isSafeId(cid) || !Array.isArray(list)) continue
    const cleanList: TurnBookmark[] = []
    const seenTurns = new Set<number>()
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const b = item as Partial<TurnBookmark>
      const turnIndex = typeof b.turnIndex === 'number' ? Math.floor(b.turnIndex) : 0
      if (turnIndex < 1 || seenTurns.has(turnIndex)) continue
      seenTurns.add(turnIndex)
      cleanList.push({
        id: isSafeId(b.id) ? b.id.trim() : `${cid}:${turnIndex}`,
        conversationId: cid.trim(),
        turnIndex,
        label: typeof b.label === 'string' ? b.label.trim().slice(0, 80) : `Turn #${turnIndex}`,
        excerpt: typeof b.excerpt === 'string' ? b.excerpt.trim().slice(0, 140) : '',
        createdAt: typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : 0,
      })
    }
    if (cleanList.length > 0) {
      cleanList.sort((a, b) => a.turnIndex - b.turnIndex)
      out[cid.trim()] = cleanList
    }
  }
  return out
}

function createEmptyState(): PersistedState {
  return {
    version: 1,
    lineage: {},
    detachedIds: [],
    collapsedIds: [],
    bookmarks: {},
    settings: normalizeSettings(DEFAULT_SETTINGS),
  }
}

function normalizePersistedState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyState()
  }
  const obj = raw as Record<string, unknown>
  return {
    version: 1,
    lineage: normalizeLineage(obj.lineage),
    detachedIds: normalizeStringArray(obj.detachedIds),
    collapsedIds: normalizeStringArray(obj.collapsedIds),
    bookmarks: normalizeBookmarks(obj.bookmarks),
    settings: normalizeSettings(obj.settings),
  }
}

/**
 * 持久化状态管理器（`${dataDir}/state.json` + `${dataDir}/pending-hydration/*.json`）。
 */
export class ThreadKitStore {
  public readonly dataDir: string
  public readonly stateFile: string
  private state: PersistedState

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir)
    this.stateFile = path.join(this.dataDir, 'state.json')
    this.state = this.loadFromDisk()
  }

  private loadFromDisk(): PersistedState {
    try {
      if (!fs.existsSync(this.stateFile)) return createEmptyState()
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      return normalizePersistedState(parsed)
    } catch {
      return createEmptyState()
    }
  }

  private saveToDisk(): void {
    writeJsonAtomicSync(this.stateFile, this.state)
  }

  public getState(): PersistedState {
    return this.state
  }

  public getClientState(): ClientStateSnapshot {
    return {
      lineage: this.state.lineage,
      detachedIds: this.state.detachedIds,
      collapsedIds: this.state.collapsedIds,
      bookmarks: this.state.bookmarks,
      settings: this.state.settings,
    }
  }

  public getSettings(): ThreadKitSettings {
    return this.state.settings
  }

  public updateSettings(patch: unknown): ThreadKitSettings {
    const nextSettings = mergeSettings(this.state.settings, patch)
    this.state = {
      ...this.state,
      settings: nextSettings,
    }
    this.saveToDisk()
    return nextSettings
  }

  public countDirectChildren(parentId: string): number {
    let count = 0
    for (const edge of Object.values(this.state.lineage)) {
      if (edge.parentId === parentId) count += 1
    }
    return count
  }

  public recordLineage(edge: LineageEdge): void {
    if (!isSafeId(edge.childId) || !isSafeId(edge.parentId) || edge.childId === edge.parentId) return
    const nextLineage = { ...this.state.lineage, [edge.childId]: edge }
    const nextDetached = this.state.detachedIds.filter((id) => id !== edge.childId)
    // 创建新分支时自动展开父节点，保证新分支立刻可见
    const nextCollapsed = this.state.collapsedIds.filter((id) => id !== edge.parentId)
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: nextDetached,
      collapsedIds: nextCollapsed,
    }
    this.saveToDisk()
  }

  public detachConversation(conversationId: string): void {
    if (!isSafeId(conversationId)) return
    const nextLineage = { ...this.state.lineage }
    delete nextLineage[conversationId]
    const detachedSet = new Set(this.state.detachedIds)
    detachedSet.add(conversationId)
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: [...detachedSet],
    }
    this.saveToDisk()
  }

  public removeConversations(conversationIds: readonly string[]): void {
    const removed = new Set(conversationIds.filter((id) => isSafeId(id)))
    if (removed.size === 0) return
    const nextLineage: Record<string, LineageEdge> = {}
    for (const [cid, edge] of Object.entries(this.state.lineage)) {
      if (removed.has(cid) || removed.has(edge.parentId)) continue
      nextLineage[cid] = edge
    }
    const nextBookmarks: Record<string, readonly TurnBookmark[]> = {}
    for (const [cid, list] of Object.entries(this.state.bookmarks)) {
      if (!removed.has(cid)) nextBookmarks[cid] = list
    }
    this.state = {
      ...this.state,
      lineage: nextLineage,
      detachedIds: this.state.detachedIds.filter((id) => !removed.has(id)),
      collapsedIds: this.state.collapsedIds.filter((id) => !removed.has(id)),
      bookmarks: nextBookmarks,
    }
    this.saveToDisk()
  }

  public toggleCollapsed(conversationId: string, explicitCollapsed?: boolean): boolean {
    if (!isSafeId(conversationId)) return false
    const set = new Set(this.state.collapsedIds)
    const nextCollapsed =
      typeof explicitCollapsed === 'boolean' ? explicitCollapsed : !set.has(conversationId)
    if (nextCollapsed) set.add(conversationId)
    else set.delete(conversationId)
    this.state = {
      ...this.state,
      collapsedIds: [...set],
    }
    this.saveToDisk()
    return nextCollapsed
  }

  public setCollapseAll(parentIds: readonly string[], collapsed: boolean): void {
    const set = new Set(this.state.collapsedIds)
    for (const id of parentIds) {
      if (!isSafeId(id)) continue
      if (collapsed) set.add(id)
      else set.delete(id)
    }
    this.state = {
      ...this.state,
      collapsedIds: [...set],
    }
    this.saveToDisk()
  }

  public toggleBookmark(input: {
    conversationId: string
    turnIndex: number
    label?: string
    excerpt?: string
    now?: number
  }): { added: boolean; bookmark?: TurnBookmark } {
    if (!isSafeId(input.conversationId) || input.turnIndex < 1) {
      return { added: false }
    }
    const cid = input.conversationId.trim()
    const turnIndex = Math.floor(input.turnIndex)
    const current = [...(this.state.bookmarks[cid] ?? [])]
    const existingIdx = current.findIndex((b) => b.turnIndex === turnIndex)

    // 若已存在且未传新自定义标签，则切换为移除；若传入自定义标签则更新标签
    if (existingIdx >= 0 && (!input.label || !input.label.trim())) {
      current.splice(existingIdx, 1)
      const nextBookmarks = { ...this.state.bookmarks }
      if (current.length > 0) nextBookmarks[cid] = current
      else delete nextBookmarks[cid]
      this.state = { ...this.state, bookmarks: nextBookmarks }
      this.saveToDisk()
      return { added: false }
    }

    const cleanLabel =
      typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().slice(0, 80)
        : `Turn #${turnIndex}`
    const cleanExcerpt =
      typeof input.excerpt === 'string' ? input.excerpt.replace(/\s+/g, ' ').trim().slice(0, 140) : ''

    const bookmark: TurnBookmark = {
      id: existingIdx >= 0 ? current[existingIdx].id : crypto.randomUUID(),
      conversationId: cid,
      turnIndex,
      label: cleanLabel,
      excerpt: cleanExcerpt,
      createdAt: input.now ?? Date.now(),
    }

    if (existingIdx >= 0) current[existingIdx] = bookmark
    else current.push(bookmark)
    current.sort((a, b) => a.turnIndex - b.turnIndex)

    this.state = {
      ...this.state,
      bookmarks: {
        ...this.state.bookmarks,
        [cid]: current,
      },
    }
    this.saveToDisk()
    return { added: true, bookmark }
  }

  public writePendingHydration(payload: PendingHydration): string {
    const filePath = path.join(this.dataDir, 'pending-hydration', `${payload.conversationId}.json`)
    writeJsonAtomicSync(filePath, payload)
    return filePath
  }
}
