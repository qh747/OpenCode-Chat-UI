# Spec: 输入框附件文件可悬浮看路径、单击在编辑器打开

日期：2026-12-13。来源：用户报告——用 `@` 选中文件后，输入框上方的附件 chip 悬浮只显示操作提示、看不到完整路径；单击只是面板内预览，想在编辑器里看文件得按 Ctrl+单击。

## 现状（差距）

- 附件 chip（`webview-ui/Composer.tsx`）：`title` 只有 `chipHintFile`（“Ctrl+单击 在编辑器中打开 · 单击 预览”），**不含路径**；单击走 `previewAttachment` 面板内预览，Ctrl/Cmd+单击才 `openFile`。
- 已发送消息的附件行（`webview-ui/MessageList.tsx`）：已经是悬浮显示路径（`detail`）、单击在编辑器打开。两个界面的交互不一致。
- `@` 下拉（`webview-ui/Composer.tsx`）：「文件」分组（服务端搜索）的描述已是绝对路径；「当前编辑器·已选中」「已打开·无选区」两个分组只有状态说明，没有路径。
- host `openFile`（`src/webview/panel.ts`）：`openTextDocument` + `showTextDocument(..., { preview: true })`，未显式处理“文件已在别的编辑器分组打开”的情况，不保证切过去而不是多开一个标签。

## 决策

1. **作用面**：只改输入框里的附件 chip 与 `@` 下拉行；已发送消息的附件行保持现状（本来就符合目标）。
2. **单击语义**：文件 / selection chip 单击 = 在编辑器打开（selection 定位到行区间）；文件类 chip 的面板内预览入口删除。图片单击仍预览，URL 行为不变（单击看链接说明、Ctrl/Cmd+单击开浏览器）。
3. **悬浮提示**：原生 `title`，第一行完整绝对路径，第二行动作提示（“单击在编辑器中打开”，selection 附带 `Lx-Ly`）。与 `ContextBar` 的完整路径提示、已发送附件行的绝对路径详情一致。
4. **已打开就切换**：打开前遍历 `vscode.window.tabGroups`，命中同一文件的文本标签（`TabInputText`，路径比较用 `samePath()`，优先当前分组）就用它的 `viewColumn` 调 `showTextDocument`，焦点切到该分组并激活标签，同时沿用该标签的 `isPreview` 状态；未命中才按 `preview: true` 新开。新开保持预览标签，与行内代码打开的既有行为一致。
5. **下拉路径**：`@` 下拉行在文件名后显示**相对工作区路径**（正斜杠；工作区外回退绝对路径），三组统一；行按钮加完整绝对路径 `title` 兜底省略号截断。输入框 chip 的悬浮提示仍用绝对路径。

## 实施

- `webview-ui/Composer.tsx`：新增 `workspacePath` prop（App 直传，不依赖 ContextBar 是否显示）；`mentionDisplayPath()`；下拉三组描述补路径 + 行 `title`；chip `title` 加路径；文件/selection 单击改 `openChip`。
- `webview-ui/app.tsx`：给 Composer 传 `workspacePath={state.workspacePath}`。
- `src/webview/panel.ts`：`openFile` 先 `findOpenTab()`，命中则带 `viewColumn`/`isPreview` 显示，否则 `preview: true`。
- `src/util/i18n.ts`：`chipHintFile` 文案改为“单击在编辑器中打开{range}”（中英同步）；`mentionSelectedHint` 保留（已选中行的描述仍以它的状态前缀开头）。

## 验证

- `test/composer-file-links.test.tsx`（jsdom）：文件 chip 的 `title` 含完整绝对路径；单击发 `openFile`（selection 带区间）且不发 `previewAttachment`；图片 chip 单击仍发 `previewAttachment`；URL chip 单击不发 `openUrl`、Ctrl/Cmd+单击发 `openUrl`；`@` 下拉的 selected/open 行描述含相对路径，行 `title` 含绝对路径。
- `test/open-file-tab.test.ts`：已打开（含另一分组、后台、预览标签）→ 用原分组 `viewColumn` 显示并沿用 `isPreview`；未打开 → `preview: true` 且不带 `viewColumn`；同名文件在多个分组时优先当前分组；自定义编辑器标签不算文本标签。
- 全量 typecheck/lint/测试；真机复测悬浮与点击切换。
