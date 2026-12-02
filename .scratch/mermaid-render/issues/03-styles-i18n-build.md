# 03 — styles, i18n keys, build config, bundle size check

Status: ready-for-agent

## Scope

- `package.json`: devDependencies + `mermaid` ^11 (build-time bundle, same
  pattern as react/marked/dompurify; runtime deps stay empty for
  `vsce package --no-dependencies`).
- `esbuild.mjs`: testBuild gains `external: ["mermaid"]` so `out/tests.cjs`
  does not inline the diagram library (static-markup tests never execute the
  effect, so the external require never runs).
- `webview-ui/styles.css`: `.md-mermaid` frame (mirrors `.md-code`,
  styles.css:617-656), SVG `max-width: 100%` fit, diagram/source view
  visibility, failure hint styling. **Mirror manually into
  `dist/webview.css`** — that artifact has no build step and is hand-synced.
- `src/util/i18n.ts`: en/zh-cn keys for the toggle labels and the render
  failure hint.
- Record `dist/webview.js` and VSIX sizes before/after in this issue's
  comments.

## Comments

**2026-12-03 实施（GLM）**：

- 体积实录（本工票末条验收）：`dist/webview.js` 383,509B → 5,961,024B（5.96MB raw）；gzip -9 ≈ 1.65MB，VSIX 以 zip 携带、实际增量约 +1.5MB。高于 grilling 时 ~3-4MB 的口头预估（当时未装包无法实测）；用户决策的实质是"体积换全量可靠"，已记入 spec Decisions。
- 版本实录：spec/工票原文写 `^11`（规划时最新大版本认知），实际 `npm install --save-dev mermaid` 落 **^12.4.1**（当前最新大版本）。不降级：决策未钉大版本号，^12 同样满足"全量打包"语义。
- esbuild testBuild `external:["mermaid"]` 生效：out/tests.cjs 1.6MB→1.69MB（仅多出 import 占位），无图表库内联；renderToStaticMarkup 不跑 effect，external require 永不执行。
- `.md-mermaid` 11 条规则手工镜像进 `dist/webview.css`（该产物无构建步骤，仓库既有手工同步流程；两条 error 态 display 规则与源文件语义等价）。
- i18n en/zh-cn 各加 3 键（mermaidDiagram/mermaidSource/mermaidRenderFailed），紧邻 copy/copied。
