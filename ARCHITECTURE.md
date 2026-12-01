# Architecture Guide (`agy-thread-kit`)

本插件采用 **严格单向分层 + 功能模块零横向耦合 + 最大限度复用宿主原语** 架构，任何开发者可在 5 分钟内理清全貌，并随时单独开关或裁撤任意功能模块。

## 分层依赖规则（严格单向，禁止回流）

```text
L0  src/core/          纯 TypeScript 领域逻辑（零 DOM、零文件系统、零网络）
      ▲
      │
L1  src/hook/          Antigravity SessionStart / PreInvocation 一次性上下文注入（原子锁 + 轨迹确认幂等）
L1  src/daemon/        跨平台 Sidecar 守护进程（Windows / macOS / Linux）
      ▲
      │  (仅通过顶层主 frame Fail-Closed 校验的 __agyThreadKitCall JSON-RPC 通信)
L2  src/ui/            注入到桌面端渲染进程的轻量前端 UI
```

## 目录速览

| 目录 / 文件 | 职责 |
| :--- | :--- |
| `src/core/types.ts` | 跨层唯一类型契约与会话 ID 安全校验 `isSafeConversationId` |
| `src/core/settings.ts` | 特性开关与配置默认值校验 |
| `src/core/lineage-tree.ts` | 纯内存森林构建、防环、缺失父节点兜底、折叠/运行态透传、面包屑祖先/兄弟查询 |
| `src/core/transcript.ts` | 单遍解析 `transcript_full.jsonl`/`transcript.jsonl`、轮次指纹对齐、模型提取与 32K 预算上下文打包 |
| `src/hook/main.ts` | 消费 `pending-hydration/<id>.json`（纯 `systemMessage`、原子文件锁、`transcriptPath` 落盘确认防静默丢失与重复注入） |
| `src/daemon/platform.ts` | 动态推导 `PLUGIN_ROOT` 安装目录名、`DevToolsActivePort` 发现、跨平台数据目录与安全覆盖写入 |
| `src/daemon/store.ts` | 原子读写 `${PLUGIN_DATA}/state.json` 与 `pending-hydration/`，支持官方 `tags` 血缘合并自愈 |
| `src/daemon/conversation-api.ts` | 官方 `product.v1.ConversationService` HTTP+JSON 客户端（含 `tags` 过滤分页与 `model` 透传） |
| `src/daemon/fork-service.ts` | 分叉、轮次指纹查询、重命名、脱离、归档/删除、官方标签同步与并发 404 清理编排 |
| `src/daemon/cdp-client.ts` | 零依赖 Node 原生 WebSocket CDP 客户端、严格目标页过滤与关闭期在途调用清理 |
| `src/daemon/rpc-router.ts` | 渲染层 RPC 强校验分发器（统一防路径穿越） |
| `src/daemon/main.ts` | 守护进程主循环（Fail-Closed 主 frame 校验、串行化热更新、`ui-bundle.js` 自动热重载与非阻塞后台同步） |
| `src/ui/selectors.ts` | **集中式弹性宿主选择器表**（宿主 DOM 改版只需改这一处） |
| `src/ui/host-bridge.ts` | 只读适配 React Fiber Store / Router（带失败探测冷却）与 `markOwned` 共存隔离标记 |
| `src/ui/turn-resolver.ts` | 懒加载长对话权威轮次对齐器（按会话去重节流、跳过流式帧、单 tick 共享缓存） |
| `src/ui/components/` | `slots.ts`（共享插槽）、`toast.ts`、`popover.ts` |
| `src/ui/features/` | **独立功能模块（彼此零横向导入）** |

## 功能模块与开关清单

所有 UI 功能均实现统一接口 `FeatureModule` (`{ id, mount?, sync, unmount }`)，且**彼此之间无横向 import**：

| 功能 | 开关 ID (`settings.features`) | 模块文件 |
| :--- | :--- | :--- |
| 每轮 AI 回复末尾 Fork 按钮 + 零位移悬停引导线 | `turnFork` | `src/ui/features/turn-fork.ts` |
| 左侧多级可折叠分支目录树 | `sidebarTree` | `src/ui/features/sidebar-tree.ts` |
| 树批量展开/收起 & 归档全部子分支 | `treeBulkActions` | 嵌入 `src/ui/features/sidebar-tree.ts` 内受控判断 |
| 分支顶部面包屑 + 兄弟分支快切条 | `breadcrumbBar` | `src/ui/features/breadcrumb-bar.ts` |
| 空分支来源引导卡（发消息后自动隐去，零手搓聊天流） | `branchHistory` | `src/ui/features/branch-history.ts` |
| 轮次书签 + 原生导航条复用跳转 | `turnBookmarks` | `src/ui/features/turn-bookmarks.ts` |
