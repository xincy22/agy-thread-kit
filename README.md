# Thread Kit (`agy-thread-kit`)

为 **Google Antigravity Desktop**（Windows / macOS / Linux）提供对话线增强能力的轻量插件：专注于 Antigravity 原生缺失但日常高频实用的对话分支小功能，低耦合、零运行时外部依赖，并与 `obsidian-prism` 等 UI 插件平和共存。

## 核心能力

1. **每轮 AI 回复末尾直接 Fork（含全部历史轮次）**
   - 在主对话流每一轮已完成的 AI 回复底部紧邻提供 `⑂ 分叉 / Fork` 按钮（实时流式输出中的最后一轮会自动等待结束后出现）。
   - 鼠标悬停按钮时零布局位移地在回复外框呈现柔和范围高亮，并在同一操作行左侧滑出 `╰ 继承轮次 · 在此分叉` 视觉引导线与带 `<kbd>Shift</kbd>` 键帽提示的悬浮气泡。
   - 单击立即按该轮次切片历史、创建子分支并自动切入；`Shift + 单击` 可先输入自定义分支名。
   - 通过官方 `ConversationService` + `SessionStart` / `PreInvocation` 钩子一次性无痕注入历史上下文，不污染首条用户消息气泡。
2. **左侧多级可折叠分支目录树**
   - 自动将分叉产生的子分支、孙分支嵌套收纳到父对话下方，提供 `▸ / ▾` 折叠箭头与逐层树形引导线（展开/折叠状态持久保存）。
   - 父节点收起时在右侧展示分支计数角标 `⑂ N`；若有被折叠的子分支正在后台运行，父行自动透传微型呼吸指示点。
   - 支持单分支「重命名」「脱离父节点」「归档此分支」。
3. **分支顶部面包屑 + 兄弟快切条**
   - 仅在存在父子/兄弟分支的对话顶部出现一条极薄横栏（普通独立对话 0 侵入），支持一键跳回 `↖ 父对话` 或在多个平行试验分支之间直接横跳。
4. **轮次书签**
   - 每轮 AI 回复末尾可一键收藏关键结论（`Shift + 单击` 支持填短备注）。
   - 当本对话存在书签时，顶栏右侧显示书签数胶囊，点击即可一键平滑滚动定位到对应轮次，或直接从该书签节点分叉。
5. **侧栏树小批处理工具**
   - 存在分支树时在侧栏顶部提供一键「展开全部 / 收起全部」。
   - 父对话支持一键「归档全部子分支」（带二次确认与计数提示，主对话完好保留）。

## 跨平台与共存说明

- **Windows / macOS / Linux 一致支持**：跨平台自动发现 `DevToolsActivePort`（支持 `%APPDATA%\Antigravity`、`~/Library/Application Support/Antigravity`、`$XDG_CONFIG_HOME/Antigravity` 及 `AGY_BROWSER_ACTIVE_PORT_FILE`），样式全部绑定宿主原生主题 CSS 变量并自适应深浅色主题。
- **注意**：本插件桌面端原生按钮与侧栏树依赖 Antigravity 开启调试端口（如已安装 `obsidian-prism` 且已按其引导启用，可零额外配置直接共用同一调试端口并安全共存）。

## 本地开发、预览与安装

```bash
npm install
npm run typecheck
npm test
npm run stage           # 打包 scripts/*，导出干净目录 ../dist-plugin 并生成交互预览 ../preview.html
agy plugin validate --strict ../dist-plugin
agy plugin install ../dist-plugin
```

> 先打开工作区根目录下的 `preview.html`，即可直接在浏览器里体验全部交互效果并逐项开关各功能模块。

## 架构说明

完整分层与单独裁撤任意功能的方法见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 开源协议

[MIT License](./LICENSE)
