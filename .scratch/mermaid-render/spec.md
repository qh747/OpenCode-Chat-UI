# Mermaid diagram rendering in the chat panel

Status: implemented; manual webview verification passed (2026-12-03, vsix 0.4.26)

## Problem

When a model emits a ```mermaid fenced block, the panel shows it as a plain
`.md-code` text frame (language label "MERMAID" + raw source). The repo has no
mermaid handling at all: every fenced block goes through the same
`decorate()` wrap in `webview-ui/Markdown.tsx` (`CODE_BLOCK`, lines 43-54).
This is the rendering-fidelity follow-up promised by "syntax highlighting
deferred" in `.scratch/render-fidelity/spec.md` — narrowed to diagrams only.

## Verified facts

- Markdown pipeline: `marked` v15 → DOMPurify (`FORBID_TAGS: ["style", …]`)
  → `decorate()` → `dangerouslySetInnerHTML`; click handling is event
  delegation (`.md-code-copy` pattern, Markdown.tsx:66-94).
- CSP (`src/webview/view.ts:29`): `script-src 'nonce-…'`, `default-src 'none'`,
  no `'unsafe-eval'`, no `worker-src`, no `connect-src` → CDN/network loading
  is impossible. mermaid must be **bundled at build time** into
  `dist/webview.js` (esbuild iife, no code splitting; current size ~375KB).
- esbuild packaging: runtime deps are not shipped (`vsce package
  --no-dependencies`); react/marked/dompurify are devDependencies bundled by
  esbuild. mermaid follows the same pattern.
- Streaming signal already exists: `MessageList.tsx:489` computes
  `streaming = busy && type === "assistant" && !finish`; the last part gets
  `className="streaming"` at `:205`. An unclosed ```mermaid fence during
  streaming is always inside the last, still-growing part.
- Theme: `styles.css` is driven entirely by `--vscode-*` variables; the host
  injects `body.vscode-light|vscode-dark|vscode-high-contrast` classes.
- DOMPurify `FORBID_TAGS: ["style"]` would strip mermaid SVG's embedded
  `<style>` — so the SVG must be inserted by the mermaid API (its own
  `securityLevel: "strict"` sanitisation), not through the HTML-string
  pipeline.
- Tests: `test/chat-render.test.ts` renders `MessageList` via
  `renderToStaticMarkup` and asserts class names (`:136-146`). Static markup
  never runs effects, so mermaid itself never executes under node:test.

## Decisions (grilling session, 2026-12-03)

| Decision | Choice |
|---|---|
| Scope | Mermaid only (no KaTeX/plantuml this round) |
| Display | Rendered diagram by default; header button toggles source; render failure falls back to source |
| Streaming | Show source while the part streams; render when the part completes |
| Detection | Explicit ```mermaid fences only, case-insensitive; no auto-detection of untagged blocks |
| Theme | Follow the VS Code theme (`vscode-dark`/`high-contrast` → mermaid `dark`, else `default`); re-render on theme change |
| Large diagrams | REVERSED 2026-12-03 (user-initiated upgrade): header +/− buttons + drag pan in the chat frame (50%–400%, step 25%, wheel never hijacked), plus a fullscreen overlay opened from a header ⛶ button, closed the same three ways as the existing image/attachment previews (✕ / ESC / overlay click). REFINED same day (user-initiated): the percent/reset button is gone (back to 100% is stepped back), the grid step dropped 25%→10% (25% felt too coarse in use), and Ctrl/Cmd+wheel zooms on that grid in both the chat frame and the fullscreen overlay — React's passive synthetic onWheel cannot preventDefault, so the wheel listeners are native and non-passive, with stopPropagation keeping jump-bottom's pill from counting the notch |
| Bundle cost | Accepted: full mermaid bundled into `dist/webview.js`. Measured 2026-12-03: mermaid ^12.4.1 (latest major at install; the accepted decision was "full bundle, no trimming" — the major version itself was not pinned), 383KB → 5.96MB raw, ~1.65MB gzip inside the VSIX. Over the ~3-4MB estimate quoted during grilling; recorded here rather than re-asked because the decision traded size away for robustness either way |

## Implementation shape

- `decorate()` splits `language-mermaid` blocks into an `.md-mermaid` frame
  (header + diagram container + source `<pre><code>`); a `pendingMermaid` prop
  falls back to the plain `.md-code` frame while the part streams.
- A new `webview-ui/mermaid.ts` lazily `import("mermaid")`, initialises with
  `securityLevel: "strict"`, resolves the theme from `document.body` classes,
  and caches rendered SVGs by source+theme hash (failures cached too, so a
  broken diagram is not retried on every re-render).
- `Markdown()` gains an effect that fills `[data-mermaid-frame]` blocks from
  the cache or by rendering; the toggle reuses the `.md-code-copy` event
  delegation pattern.
- The mermaid frame's header also carries the standard copy button (copies
  the diagram source) — issue01's scope line listed only the toggle; the
  deviation is recorded there and kept, because every other code frame has it
  and the source view is one click away.
- The test build marks `mermaid` external (`esbuild.mjs`) so `out/tests.cjs`
  does not inline the diagram library.
- Zoom/pan (issue 04): a `transform: scale()` never grows a scroll region,
  so zooming sets the svg's own layout size (`viewBox × scale`) — real
  layout, real scrollbars — and the frame's `[data-scaled]` marker pairs
  with `max-width: none !important` to beat mermaid's inline max-width.
  Drag pans via mousedown delegation + window mousemove/mouseup scrolling.
- Fullscreen (issue 05): `MermaidFullscreen` mirrors the existing preview
  overlays (`ImagePreview` in MessageList.tsx) — local state, fixed
  `.preview-overlay`, ✕/ESC/overlay-click close, SVG re-rendered from the
  `renderMermaid` cache rather than cloned (duplicate mermaid ids break
  marker references).
