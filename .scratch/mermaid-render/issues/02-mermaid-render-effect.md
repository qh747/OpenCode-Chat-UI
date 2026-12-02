# 02 — render effect: lazy mermaid, theme follow, cache, failure fallback

Status: ready-for-agent

## Scope

- New `webview-ui/mermaid.ts`:
  - `ensureMermaid()`: lazy `await import("mermaid")` +
    `mermaid.initialize({ startOnLoad: false, securityLevel: "strict" })`.
  - Theme: `vscode-dark`/`vscode-high-contrast` on `document.body` →
    mermaid `dark`, else `default`; a MutationObserver on the body class
    re-renders diagrams after a theme switch.
  - Module-level cache keyed by source+theme hash → `{ svg }` or
    `{ error }`; failures cached so a broken diagram is not retried on every
    re-render.
- `webview-ui/Markdown.tsx`: effect that walks `[data-mermaid-frame]` after
  `html` changes — cache hit inserts the SVG and switches the frame to the
  diagram view; miss renders async, then updates. Failure keeps the source
  view and marks the header.
- Toggle: `.md-mermaid-toggle` via the existing click delegation (the
  `.md-code-copy` pattern) flips `data-view` between `diagram` and `source`;
  CSS controls visibility.
- The SVG never passes through DOMPurify (its `FORBID_TAGS: ["style"]` would
  strip mermaid's embedded `<style>`); `securityLevel: "strict"` is the
  sanitiser instead.

## Comments

**2026-12-03 实施（GLM）**：

- effect 挂 `html` 依赖：text/pendingMermaid 变化 → decorate 产物换 → React 重设 innerHTML → effect 重走帧；html 不变时 React 不碰 innerHTML，已注入的 SVG 存活。cancelled + off() 清理齐。流式期间 decorate 根本不发 mermaid 帧（pendingMermaid 回退 .md-code），effect 零 churn。
- code-review（Spec 轴）发现 4 修复：失败分支原本只设 `data-mermaid-error` 不动 `data-view`——主题切换重渲失败时会留着旧 SVG 且 CSS 藏住源码。补 `setMermaidView(frame, "source")`，对齐 spec"失败回退源码"。
- 发现 5 顺带修：MutationObserver 已配 `attributeFilter:["class"]`，回调里的 `records.some(attributeName==="class")` 恒真，删。
- Standards 轴判断题处置：`DiagramResult.error` 裸布尔不带失败原因——spec 只要一句失败提示，加原因载体是投机泛化，不做；view↔label 双处三元（Repeated Switches 微）——两值场景表驱动不比三元清晰，不做。
