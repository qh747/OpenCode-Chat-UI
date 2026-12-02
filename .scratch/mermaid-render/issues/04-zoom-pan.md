# 04 — 对话框内缩放与拖拽平移

Status: ready-for-agent

## Scope

- mermaid 帧头部新增 `+`（`.md-mermaid-zoom-in`）/ `−`（`.md-mermaid-zoom-out`）/ 当前百分比
  （`.md-mermaid-reset`，点击回 100%）三个按钮，仅在图视图显示（源码视图与失败帧 CSS 隐藏）。
- 缩放范围 50%–400%，步进 25%。纯函数 `MERMAID_SCALE_MIN/MAX/STEP`、`stepScale`、
  `clampScale` 落在 `webview-ui/mermaid.ts`（jump-bottom.ts 的可测纯函数先例），
  新测试 `test/mermaid-scale.test.ts`（注册进 `test/run.ts`）。
- **transform 陷阱**：`scale()` 不改布局，直接放 `overflow:auto` 不撑滚动区。缩放改为
  直接设 svg 自身 `width/height = viewBox×s`（mermaid SVG 的 viewBox 即自然尺寸），
  布局真实变大、滚动区真实撑开；放大态由容器 `data-scaled` 标记，CSS 以
  `max-width: none !important` 压过 mermaid 的内联 max-width。（实现期偏离本工票
  初稿的「sized wrapper + transform」方案——语义等价且省一层包装，见 Comments。）
- 拖拽平移：`Markdown` 根 div 新增 onMouseDown 委托 `closest(".md-mermaid-diagram")`，
  抓起始 scrollLeft/Top + 指针位，window mousemove/mouseup 调滚；拖拽中 `grabbing` 光标。
  滚轮永远是聊天滚动（不劫持）。

## Comments

**2026-12-03 实施（GLM）**：

- 红绿：`test/mermaid-scale.test.ts` 4 用例（网格步进/钳制/浮点吸收）先编译红（导出不存在）→ `mermaid.ts` 加 `MERMAID_SCALE_*` + `stepScale`/`clampScale` → 绿。
- **机制偏离记录**：本工单初稿写 sized wrapper + transform + getBoundingClientRect 测量；实现改为直接设 svg `width/height = viewBox×s`——同样是"布局撑开滚动区"的语义，但少一层包装、少一次测量，且天然矢量。scope 段已按实现改写。双轴审查（Standards 证据链 + Spec 逐项）均确认此偏离需回写文档而非改代码。
- 主题重渲保留缩放：`applyDiagramResult` 注入后按 `frame.dataset.scale` 复放（审查 (b) 项，与 Theme 决策自洽，保留）。
- 审查判断题处置：拖拽守卫与 +/− 解码在"事件委托 vs React"两轨各一份——仓库既有双轨架构（帧内 dangerouslySetInnerHTML 只能委托、全屏组件是 React 树），跨轨抽共享抽象加间接层，不做。
- `applySvgScale` 审查改名 `applyDiagramScale`（它同时置容器 data-scaled，旧名只提 svg 名不达意）。
