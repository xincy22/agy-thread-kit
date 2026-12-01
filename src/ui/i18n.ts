export type UiLocale = 'zh-CN' | 'en'

export interface UiStrings {
  readonly forkBtn: string
  readonly forkTip: (turn: number) => string
  readonly forkTipSub: string
  readonly forkTrackHint: (turn: number) => string
  readonly forking: string
  readonly forkSuccess: (title: string, turn: number) => string
  readonly forkFailed: (err: string) => string
  readonly customForkTitle: string
  readonly customForkPlaceholder: string
  readonly confirm: string
  readonly cancel: string
  readonly bookmarkAdd: string
  readonly bookmarkRemove: string
  readonly bookmarkTooltip: string
  readonly bookmarkTipSub: string
  readonly bookmarkCustomTitle: string
  readonly bookmarkCustomPlaceholder: string
  readonly bookmarkPill: (count: number) => string
  readonly bookmarkJump: string
  readonly bookmarkFork: string
  readonly bookmarkRemoveBtn: string
  readonly bookmarkEmpty: string
  readonly breadcrumbRoot: string
  readonly breadcrumbParentPrefix: string
  readonly branchCountTitle: (count: number) => string
  readonly runningDescendantTitle: string
  readonly rename: string
  readonly moreActions: string
  readonly renameTitle: string
  readonly renamePlaceholder: string
  readonly renameFailed: (err: string) => string
  readonly detach: string
  readonly detachedToast: string
  readonly archiveBranch: string
  readonly archiveChildren: string
  readonly archiveConfirmTitle: string
  readonly archiveConfirmBody: (count: number) => string
  readonly archivedToast: (count: number) => string
  readonly archiveFailed: (err: string) => string
  readonly deleteBranch: string
  readonly deleteConfirmTitle: string
  readonly deleteConfirmBody: (title: string, childCount: number) => string
  readonly deletedToast: (title: string) => string
  readonly deleteFailed: (err: string) => string
  readonly expandAll: string
  readonly collapseAll: string
  readonly historyBanner: (parentTitle: string, count: number) => string
  readonly historyPendingHint: string
  readonly historyOpenSource: string
  readonly historyCollapse: string
  readonly historyExpand: string
  readonly historyDivider: (parentTitle: string, turn: number) => string
  readonly historySegmentFrom: (title: string) => string
  readonly historyToolsUsed: (count: number, preview: string) => string
  readonly historyEmptyNotice: string
  readonly copyCode: string
  readonly copiedCode: string
  readonly copiedPathToast: string
  readonly untitled: string
}

const ZH_STRINGS: UiStrings = {
  forkBtn: '分叉',
  forkTip: (turn) => `从第 ${turn} 轮创建分支`,
  forkTipSub: '+ 点击自定义名称',
  forkTrackHint: (turn) => (turn <= 1 ? '继承第 1 轮 · 在此分叉' : `继承 1–${turn} 轮 · 在此分叉`),
  forking: '正在分叉...',
  forkSuccess: (title, turn) => `已从第 ${turn} 轮分叉出「${title}」`,
  forkFailed: (err) => `分叉失败：${err}`,
  customForkTitle: '创建分支（自定义名称）',
  customForkPlaceholder: '输入新分支名称...',
  confirm: '确定',
  cancel: '取消',
  bookmarkAdd: '收藏本轮',
  bookmarkRemove: '取消收藏',
  bookmarkTooltip: '收藏此回复',
  bookmarkTipSub: '+ 点击添加备注',
  bookmarkCustomTitle: '编辑轮次书签备注',
  bookmarkCustomPlaceholder: '例如：方案定稿 / 性能基准...',
  bookmarkPill: (count) => `${count} 处书签`,
  bookmarkJump: '定位',
  bookmarkFork: '分叉',
  bookmarkRemoveBtn: '移除',
  bookmarkEmpty: '暂无书签',
  breadcrumbRoot: '主线',
  breadcrumbParentPrefix: '父对话',
  branchCountTitle: (count) => `包含 ${count} 个分支`,
  runningDescendantTitle: '折叠的子分支正在运行',
  rename: '重命名',
  moreActions: '分支操作',
  renameTitle: '重命名分支',
  renamePlaceholder: '输入新的会话标题...',
  renameFailed: (err) => `重命名失败：${err}`,
  detach: '脱离父节点',
  detachedToast: '已脱离父节点成为独立对话',
  archiveBranch: '归档此分支',
  archiveChildren: '归档全部子分支',
  archiveConfirmTitle: '确认归档分支',
  archiveConfirmBody: (count) => `将归档这 ${count} 个子分支会话（可在历史中恢复），主对话保持不变。`,
  archivedToast: (count) => `已归档 ${count} 个分支`,
  archiveFailed: (err) => `归档分支失败：${err}`,
  deleteBranch: '删除此分支',
  deleteConfirmTitle: '确认永久删除分支',
  deleteConfirmBody: (title, childCount) =>
    childCount > 0
      ? `将永久删除分支「${title}」（不可恢复）。其下 ${childCount} 个子分支将自动保留并上移，父对话不受影响。`
      : `将永久删除分支「${title}」（不可恢复），父对话保持不变。`,
  deletedToast: (title) => `已删除分支「${title}」`,
  deleteFailed: (err) => `删除分支失败：${err}`,
  expandAll: '展开全部分支',
  collapseAll: '收起全部分支',
  historyBanner: (parentTitle, count) => `继承自「${parentTitle}」· ${count} 轮历史对话`,
  historyPendingHint: '首条消息自动注入上下文',
  historyOpenSource: '原对话',
  historyCollapse: '收起历史',
  historyExpand: '展开历史',
  historyDivider: (parentTitle, turn) => `从「${parentTitle}」第 ${turn} 轮分叉 · 以下为本分支新对话`,
  historySegmentFrom: (title) => `继承自「${title}」`,
  historyToolsUsed: (count, preview) => `调用了 ${count} 个工具：${preview}`,
  historyEmptyNotice: '暂无可回放的历史轮次，发送消息即可在本分支继续对话。',
  copyCode: '复制',
  copiedCode: '已复制',
  copiedPathToast: '已复制路径到剪贴板',
  untitled: '未命名会话',
}

const EN_STRINGS: UiStrings = {
  forkBtn: 'Fork',
  forkTip: (turn) => `Fork from Turn #${turn}`,
  forkTipSub: '+ Click to name branch',
  forkTrackHint: (turn) => (turn <= 1 ? 'Keep #1 · Split here' : `Keep #1–${turn} · Split here`),
  forking: 'Forking...',
  forkSuccess: (title, turn) => `Forked "${title}" from Turn #${turn}`,
  forkFailed: (err) => `Fork failed: ${err}`,
  customForkTitle: 'Fork Branch (Custom Title)',
  customForkPlaceholder: 'Enter branch title...',
  confirm: 'Confirm',
  cancel: 'Cancel',
  bookmarkAdd: 'Bookmark',
  bookmarkRemove: 'Remove bookmark',
  bookmarkTooltip: 'Bookmark reply',
  bookmarkTipSub: '+ Click to label',
  bookmarkCustomTitle: 'Bookmark Label',
  bookmarkCustomPlaceholder: 'e.g., Final design / Benchmark...',
  bookmarkPill: (count) => `${count} bookmark${count > 1 ? 's' : ''}`,
  bookmarkJump: 'Jump',
  bookmarkFork: 'Fork',
  bookmarkRemoveBtn: 'Remove',
  bookmarkEmpty: 'No bookmarks yet',
  breadcrumbRoot: 'Root',
  breadcrumbParentPrefix: 'Parent',
  branchCountTitle: (count) => `${count} nested branch(es)`,
  runningDescendantTitle: 'A collapsed child branch is running',
  rename: 'Rename',
  moreActions: 'Branch actions',
  renameTitle: 'Rename Branch',
  renamePlaceholder: 'Enter conversation title...',
  renameFailed: (err) => `Rename failed: ${err}`,
  detach: 'Detach from parent',
  detachedToast: 'Detached into standalone conversation',
  archiveBranch: 'Archive branch',
  archiveChildren: 'Archive all child branches',
  archiveConfirmTitle: 'Archive Child Branches',
  archiveConfirmBody: (count) => `Archive ${count} descendant branch(es)? Parent thread stays untouched.`,
  archivedToast: (count) => `Archived ${count} branch(es)`,
  archiveFailed: (err) => `Failed to archive branch: ${err}`,
  deleteBranch: 'Delete branch',
  deleteConfirmTitle: 'Delete Branch Permanently',
  deleteConfirmBody: (title, childCount) =>
    childCount > 0
      ? `Permanently delete branch "${title}"? This cannot be undone. Its ${childCount} child branch(es) will be preserved and re-parented; the parent thread stays untouched.`
      : `Permanently delete branch "${title}"? This cannot be undone. Parent thread stays untouched.`,
  deletedToast: (title) => `Deleted branch "${title}"`,
  deleteFailed: (err) => `Failed to delete branch: ${err}`,
  expandAll: 'Expand all branches',
  collapseAll: 'Collapse all branches',
  historyBanner: (parentTitle, count) => `Inherited from "${parentTitle}" · ${count} prior turn${count > 1 ? 's' : ''}`,
  historyPendingHint: 'Context injects on first message',
  historyOpenSource: 'Source',
  historyCollapse: 'Collapse',
  historyExpand: 'Expand',
  historyDivider: (parentTitle, turn) => `Forked from "${parentTitle}" Turn #${turn} · New branch messages below`,
  historySegmentFrom: (title) => `From "${title}"`,
  historyToolsUsed: (count, preview) => `Used ${count} tool${count > 1 ? 's' : ''}: ${preview}`,
  historyEmptyNotice: 'No prior transcript turns available to preview; send a message to continue in this branch.',
  copyCode: 'Copy',
  copiedCode: 'Copied',
  copiedPathToast: 'Path copied to clipboard',
  untitled: 'Untitled',
}

export function resolveUiLocale(settingLang: string | undefined, doc: Document): UiLocale {
  if (settingLang === 'zh-CN') return 'zh-CN'
  if (settingLang === 'en') return 'en'
  const prismLang = (doc.documentElement.getAttribute('data-ag-cs-lang') || '').trim()
  const raw =
    (prismLang && prismLang.toLowerCase() !== 'auto' ? prismLang : '') ||
    doc.documentElement.lang ||
    (typeof navigator !== 'undefined' ? navigator.language : '') ||
    'en'
  return raw.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

export function getStrings(locale: UiLocale): UiStrings {
  return locale === 'zh-CN' ? ZH_STRINGS : EN_STRINGS
}
