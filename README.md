# Thread Kit (`agy-thread-kit`)

为 **Google Antigravity Desktop**（Windows / macOS / Linux）提供对话线分支与整理能力的轻量插件：严格复用 Antigravity 官方 `ConversationService`、`SessionStart` / `PreInvocation` Hook 与原生对话能力，零外部运行时依赖，并与 `obsidian-prism` 等 UI 插件平和共存。

## 核心能力

1. **任意轮次直接 Fork（含懒加载长对话精准对齐）**
   - 在主对话流每一轮已完成的 AI 回复底部紧邻提供 `⑂ 分叉 / Fork` 按钮（流式输出中的最后一轮自动等待结束后出现）。
   - 鼠标悬停时在同一操作行左侧零布局位移滑出分叉引导线；单击立即创建子分支并自动切入，`Shift + 单击` 可自定义分支名称。
   - 自动读取完整无截断的 `transcript_full.jsonl` 对齐真实轮次（即使父对话懒加载只渲染了末尾 2 轮，也不会截断丢失更早上下文），并透传父会话当前使用的 `model`。
   - **关于上下文与缓存机制**：桌面端 `ConversationService` 当前未开放服务端底层 trajectory/KV-cache 克隆接口，本插件通过官方 `SessionStart` / `PreInvocation` Hook 在新分支首条消息前一次性注入整理后的继承上下文（保留首轮目标 + 尽量多近期完整轮次），并带文件锁与轨迹落盘确认幂等保护；空分支内仅展示极简来源引导卡（一键跳回原对话查看 100% 原生历史），发消息后自动隐去，完全交还宿主原生渲染与懒加载。
2. **左侧多级可折叠分支目录树**
   - 自动将分叉产生的子分支、孙分支嵌套收纳到父对话下方，提供逐个对话独立的 `▸ / ▾` 折叠箭头与逐层树形引导线（支持从官方 `ConversationService` `tags` 自动同步自愈血缘）。
   - 父节点收起时展示分支计数角标 `⑂ N` 与运行态微型呼吸点，悬停可一键归档该对话下全部子分支（归档保留血缘元数据，可在宿主历史中恢复）；子分支提供独立右键/操作菜单（重命名、脱离父节点、归档、安全永久删除且不影响父对话）。
3. **轮次书签**
   - 每轮 AI 回复末尾可一键收藏关键结论（`Shift + 单击` 填短备注），存在书签时顶栏出现轻量胶囊支持定位（未懒加载轮次自动复用宿主原生 `conversation-navigator` 跳转）、从书签分叉与移除。

## 运行前提（CDP 本地调试桥接）

Thread Kit 的前端界面能力（每轮分叉按钮、左侧多级折叠分支树、轮次书签）由后台 Sidecar 守护进程通过 Electron CDP（读取 `DevToolsActivePort`）注入桌面端渲染进程。自 **Antigravity v2.33.0+** 起，默认直接启动客户端不会开启远程调试端口，因此需满足以下任一前提：

1. **推荐：搭配 [`obsidian-prism`](https://github.com/RMvdesi/obsidian-prism) 使用**
   - `obsidian-prism` 会在 Windows / macOS / Linux 上自动维护带 `--remote-debugging-port=0` 的启动入口（如 Windows 快捷方式、macOS `Antigravity Prism.app`、Linux `.desktop`）；安装并通过其入口启动 Antigravity 后，Thread Kit 会自动发现 `DevToolsActivePort` 并无感生效，两者 DOM 隔离、平和共存。
2. **独立使用：手动带参启动 Antigravity**
   - 若未安装 `obsidian-prism`，需在启动 Antigravity 时显式开启 `--remote-debugging-port=0`（也可指定固定端口或通过环境变量 `AGY_BROWSER_ACTIVE_PORT_FILE` 指定端口文件）：
     - **macOS**：`open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0`
     - **Windows**：在 `Antigravity.exe` 快捷方式的「目标」末尾追加 `--remote-debugging-port=0`
     - **Linux**：启动命令追加 `--remote-debugging-port=0`

> 如插件已启用但界面未出现分叉按钮，可检查 Sidecar 日志（`~/.gemini/antigravity/sidecar_data/thread-kit/daemon/logs/sidecar.log`）；若停留在 `[thread-kit] waiting for Antigravity DevToolsActivePort...`，说明当前 Antigravity 实例未开启上述 CDP 启动参数。

## 本地开发、预览与安装

```bash
npm install
npm run typecheck
npm test
npm run stage           # 打包 scripts/*，导出干净目录 ../dist-plugin 并生成交互预览 ../preview.html
agy plugin validate --strict ../dist-plugin
agy plugin install ../dist-plugin
```

## 架构说明

完整分层与单独裁撤任意功能的方法见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 开源协议

[MIT License](./LICENSE)
