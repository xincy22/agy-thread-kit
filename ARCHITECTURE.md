# Architecture Guide (`agy-thread-kit`)

本插件采用 **严格单向分层 + 功能模块零横向耦合** 架构，任何新开发者可在 5 分钟内看懂全局、并随时单独开关或彻底删除任意小功能。

## 分层依赖规则（严格单向，禁止回流）

```text
L0  src/core/          纯 TypeScript 领域逻辑（零 DOM、零文件系统、零网络）
      ▲
      │
L1  src/hook/          Antigravity SessionStart / PreInvocation 一次性上下文注入
L1  src/daemon/        跨平台 Sidecar 守护进程（Windows / macOS / Linux）
      ▲
      │  (仅通过 __agyThreadKitCall JSON-RPC 通信)
L2  src/ui/            注入到桌面端渲染进程的前端 UI
```

## 目录速览

| 目录 / 文件 | 职责 |
| :--- | :--- |
| `src/core/types.ts` | 跨层唯一类型契约（`FeatureFlags`、`LineageEdge`、`TurnBookmark`、`TreeNode`、`RpcRequest`） |
| `src/core/settings.ts` | 特性开关与配置默认值校验 |
| `src/core/lineage-tree.ts` | 纯内存森林构建、防环、缺失父节点兜底、折叠/运行态透传、面包屑祖先/兄弟查询 |
| `src/core/transcript.ts` | 解析 `transcript.jsonl` 为逻辑轮次、去噪并构造分叉上下文注入文本 |
| `src/hook/main.ts` | 消费 `pending-hydration/<id>.json`（幂等 `.done` 保护，只注入一次不破坏缓存） |
| `src/daemon/platform.ts` | Windows / macOS / Linux `DevToolsActivePort`、数据目录定位、原子写入 |
| `src/daemon/store.ts` | 原子读写 `${PLUGIN_DATA}/state.json` |
| `src/daemon/conversation-api.ts` | 官方 `product.v1.ConversationService` HTTP+JSON 客户端 |
| `src/daemon/fork-service.ts` | 分叉、重命名、脱离父节点、批量归档子分支业务编排 |
| `src/daemon/cdp-client.ts` | 零依赖 Node 原生 WebSocket CDP 传输层与页面目标安全过滤 |
| `src/daemon/rpc-router.ts` | 渲染层 RPC 分发器 |
| `src/daemon/main.ts` | 守护进程主循环（端口发现、主 frame 校验绑定、禁用自动卸载） |
| `src/ui/selectors.ts` | **集中式弹性宿主选择器表**（宿主 DOM 改版只需改这一处） |
| `src/ui/host-bridge.ts` | 只读适配 React Fiber Store / Router 与 `markOwned` 共存隔离标记 |
| `src/ui/components/` | `slots.ts`（共享插槽）、`toast.ts`、`tooltip.ts`、`popover.ts` |
| `src/ui/features/` | **独立功能模块（彼此零导入）** |

## 如何随时开关或删掉某个功能

所有 UI 功能均实现统一接口 `FeatureModule` (`{ id, mount?, sync, unmount }`)，且**彼此之间没有任何直接 import**：

| 功能 | 开关 ID (`settings.features`) | 模块文件 |
| :--- | :--- | :--- |
| 每轮 AI 回复末尾 Fork 按钮 + 悬停分割线 | `turnFork` | `src/ui/features/turn-fork.ts` |
| 左侧多级可折叠分支目录树 | `sidebarTree` | `src/ui/features/sidebar-tree.ts` |
| 树批量展开/收起 & 归档全部子分支 | `treeBulkActions` | 嵌入 `src/ui/features/sidebar-tree.ts` 内受控判断 |
| 分支顶部面包屑 + 兄弟分支快切条 | `breadcrumbBar` | `src/ui/features/breadcrumb-bar.ts` |
| 轮次书签 + 顶栏快跳/分叉菜单 | `turnBookmarks` | `src/ui/features/turn-bookmarks.ts` |

- **软关闭**：在 `state.json` 的 `settings.features` 中将对应布尔值改为 `false` 即可实时 `unmount` 并清理该功能 DOM。
- **物理删除**：删掉 `src/ui/features/<name>.ts`，并从 `src/ui/entry.ts` 的 `FEATURES` 数组移除该条目即可，不影响其余任何功能编译与运行。
