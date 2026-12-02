# 01 — decorate(): split mermaid blocks out of the plain code frame

Status: ready-for-agent

## Scope

- `webview-ui/Markdown.tsx`: in `decorate()`, a fenced block whose language is
  `mermaid` (case-insensitive) renders as an `.md-mermaid` frame instead of
  `.md-code`: header (language label + a toggle button) + empty diagram
  container + the existing escaped source `<pre><code>`.
- New `pendingMermaid?: boolean` prop on `Markdown`: when true, mermaid blocks
  fall back to the plain `.md-code` frame (streaming shows source).
- `webview-ui/MessageList.tsx`: the assistant text part passes
  `pendingMermaid={isLast && streaming}` (reuse the `:489` streaming
  computation and `:205` isLast logic); ThinkingRow mirrors it; user messages
  never pass it.
- Tests in `test/chat-render.test.ts` (renderToStaticMarkup, same pattern as
  `:136-146`): mermaid block → `.md-mermaid` frame with source preserved;
  `pendingMermaid` → `.md-code` fallback; non-mermaid languages unchanged.

## Comments

**2026-12-03 实施（GLM）**：

- 红绿：4 用例先红（md-mermaid 缺失、流式行多余）→ decorate 分流 + `pendingMermaid` prop → 绿。MERMAID 大小写不敏感走 `language?.toLowerCase()`。
- 偏差记录：头部除 toggle 外加了标准 `.md-code-copy`（复制图表源码）——Scope 原文只列 toggle。保留理由：其它代码框均有复制键、源码视图一键之隔；复制委托 `closest(".md-code, .md-mermaid")` 一行泛化即复用。spec.md Implementation shape 已同步记载。
- code-review（Spec 轴）发现 3 修复：ThinkingRow 初版 `completed === undefined` 会让历史重载里中断回合的 reasoning part（无 completed）永远停在源码视图。先加红测（流式中 doesNotMatch / 重载后 match）复现，再改 `pendingMermaid={streaming && completed === undefined}`（`streaming` 为 :489 同源的消息级判定，传入 ThinkingRow）。
- Standards 轴判断题处置：decorate 两分支头部形状重复——不提取，两分支差异（归一化标签/toggle/data 属性/图容器）大于共享量，强行抽象反而加间接层；DOM 契约裸字符串三处拼写——沿用仓库既有事件委托模式（`.md-code-copy` 先例），成文惯例覆盖基线。
