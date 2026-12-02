# 05 — 全屏弹窗（镜像现有预览模式）

Status: ready-for-agent

## Scope

- mermaid 帧头部 ⛶ 按钮（`.md-mermaid-full`）→ `Markdown` 本地
  `useState<string | null>` 条件渲染 `MermaidFullscreen`（ImagePreview 先例：
  本地 state + fixed 遮罩，无 portal、无 host 往返）。
- 关闭三入口，与仓库两套现有预览（`MessageList.tsx` ImagePreview、`Composer.tsx`
  附件预览）完全一致：✕ 按钮（title 复用 `t("closePreview")` "关闭 (Esc)"）+
  window 级 keydown ESC（useEffect 随 open 挂卸）+ 遮罩 onClick 关闭（卡片
  stopPropagation）。
- 全屏内同款 +/−/百分比 缩放与拖拽（React state + onMouseDown 直挂 body）。
- 全屏 SVG 由 `renderMermaid(source)` 缓存命中重渲进 `.md-mermaid-canvas`
  包装层（不克隆、避免 SVG id 冲突）；主题沿用现有跟随；失败帧/流式帧
  ⛶ 不出现（CSS + 委托守卫）。
- CSS 复用 `.preview-overlay/.preview-card/.preview-head/.spacer/.preview-close/
  .preview-body`（styles.css:1832-1891），新增 `.md-mermaid-full-body`
  （flex 撑满卡身）。i18n 新键 mermaidZoomIn/Out/Reset/Fullscreen（en+zh-cn）。

## Comments

**2026-12-03 实施（GLM）**：

- 红绿：`chat-render.test.ts` 新 2 用例（帧四控件静态断言 / MermaidFullscreen 静态结构断言 preview-overlay + preview-close + "Close (Esc)" + zoom 控件）先红后绿。
- 关闭三入口逐项镜像 ImagePreview（MessageList.tsx:353-382）：✕ title=`t("closePreview")`、window keydown ESC（[onClose] 挂卸）、遮罩 onClick + 卡片 stopPropagation。审查确认逐行一致。
- 全屏 SVG 走 `renderMermaid` 缓存重渲（非克隆——mermaid 内部 id 重复会断 marker 引用）；`scaleRef` 镜像 React state，注入完成时按当前 scale 复放。
- 超出工单的顺带覆盖：`applyDiagramResult` 保留帧缩放跨主题重渲（见工票 04 Comments）；CSS 按审查合并帧头与 overlay 头的按钮样式为一条选择器列表（统一 `padding: 0 4px`）。
- ⛶ 委托双守卫：失败帧 `setMermaidView(frame,"source")` 令 CSS 隐藏按钮；点击路径再查 `.md-mermaid-diagram svg` 存在才开。
