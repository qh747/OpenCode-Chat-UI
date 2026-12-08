import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { t } from "../src/util/i18n";
import {
  MERMAID_SCALE_DEFAULT,
  onMermaidThemeChange,
  renderMermaid,
  stepScale,
  type DiagramResult,
} from "./mermaid";

marked.setOptions({ gfm: true, breaks: true });

interface Props {
  text: string;
  className?: string;
  /** Links cannot navigate inside the webview; the host opens them externally. */
  onOpenUrl?: (url: string) => void;
  /** Code blocks get a copy button; the host owns the clipboard. */
  onCopyCode?: (text: string) => void;
  /** Ctrl/Cmd+click on an inline code span asks the host to open that path. */
  onOpenPath?: (path: string) => void;
  /** Host-validated paths (exists and is a file): their spans get the pointer. */
  pathOk?: Record<string, boolean>;
  /** Candidate paths from this render, batched to the host for stat validation. */
  onValidatePaths?: (paths: string[]) => void;
  /** The part is still streaming: mermaid blocks stay plain code until it completes. */
  pendingMermaid?: boolean;
}

const EXTERNAL = /^(https?:|mailto:)/i;

/**
 * DOMPurify needs a DOM. In the webview it has one; under `node:test` it
 * degrades to a factory, so fall back to a conservative strip instead of
 * rendering unsanitised HTML.
 */
const purifier = typeof DOMPurify.sanitize === "function" ? DOMPurify : undefined;

function stripUnsafe(html: string): string {
  return html
    .replace(/<(script|style|iframe|form|input)[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|iframe|form|input)[^>]*>/gi, "")
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son\w+\s*=\s*'[^']*'/gi, "")
    .replace(/javascript:/gi, "");
}

/** Fenced code as marked renders it, before we wrap it with a header. */
const CODE_BLOCK = /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g;

interface MermaidLabels {
  copy: string;
  mermaid: string;
  zoomIn: string;
  zoomOut: string;
  full: string;
}

/**
 * Wrap code blocks in a header (language + copy) and tables in a scroll
 * container. Runs after sanitising, so the language it re-inserts is already
 * escaped. A completed mermaid block becomes a diagram frame instead: the
 * escaped source <pre> stays for the toggle, and the effect fills the
 * diagram container and flips the view. The header carries the toggle, the
 * zoom pair (+/−), the fullscreen button and copy; the zoom pair and
 * fullscreen only exist in the diagram view (CSS hides them otherwise).
 */
function decorate(html: string, labels: MermaidLabels, pendingMermaid: boolean): string {
  return html
    .replace(
      CODE_BLOCK,
      (_match, language: string | undefined, body: string) => {
        if (!pendingMermaid && language?.toLowerCase() === "mermaid") {
          return (
            `<div class="md-mermaid" data-mermaid-frame data-view="source">` +
            `<div class="md-code-head"><span class="md-code-lang">mermaid</span>` +
            `<span class="md-mermaid-hint"></span>` +
            `<button class="md-mermaid-zoom-in" type="button" title="${labels.zoomIn}">+</button>` +
            `<button class="md-mermaid-zoom-out" type="button" title="${labels.zoomOut}">−</button>` +
            `<button class="md-mermaid-full" type="button" title="${labels.full}">⛶</button>` +
            `<button class="md-mermaid-toggle" type="button">${labels.mermaid}</button>` +
            `<button class="md-code-copy" type="button">${labels.copy}</button></div>` +
            `<pre><code class="language-mermaid">${body}</code></pre>` +
            `<div class="md-mermaid-diagram"></div></div>`
          );
        }
        return (
          `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">${language ?? ""}</span>` +
          `<button class="md-code-copy" type="button">${labels.copy}</button></div>` +
          `<pre><code${language ? ` class="language-${language}"` : ""}>${body}</code></pre></div>`
        );
      },
    )
    .replace(/<table>/g, '<div class="md-table"><table>')
    .replace(/<\/table>/g, "</table></div>")
    // 无语言的 fenced 重包后仍是裸 `<code>`，给它 md-fenced 类：行内打标
    // 只认裸 `<code>` 字面量，fenced 永不误标。
    .replace(/<pre><code>/g, '<pre><code class="md-fenced">')
    // 行内 code 打标：fenced 块经上面重包已带 class，`<code>` 字面量只命中
    // 行内 span。手型类不在此打——由 host 异步校验（pathOk）点亮。
    .replace(/<code>/g, '<code class="md-inline-code">');
}

type MermaidView = "diagram" | "source";

function setMermaidView(frame: HTMLElement, view: MermaidView): void {
  frame.dataset.view = view;
  const toggle = frame.querySelector<HTMLElement>(".md-mermaid-toggle");
  if (toggle) {
    // The button names the view it switches to.
    toggle.textContent = view === "diagram" ? t("mermaidSource") : t("mermaidDiagram");
  }
}

/**
 * Scale one rendered diagram. The svg's viewBox is mermaid's natural size, so
 * zooming sets the svg's own layout size — a `transform: scale()` would not
 * grow the scroll region, and `overflow: auto` on the pan container needs
 * real layout to scroll. The default clears the inline overrides so the
 * stylesheet's fit-to-width rule and mermaid's own max-width resume; a
 * non-default scale marks the container `data-scaled`, which the CSS pairs
 * with `max-width: none !important` (inline mermaid styles beat plain rules).
 */
function applyDiagramScale(container: HTMLElement, scale: number): void {
  if (scale === MERMAID_SCALE_DEFAULT) {
    delete container.dataset.scaled;
  } else {
    container.dataset.scaled = "true";
  }
  const svg = container.querySelector("svg");
  if (!svg) {
    return;
  }
  const viewBox = (svg as SVGSVGElement).viewBox?.baseVal;
  if (!viewBox || !(viewBox.width > 0) || !(viewBox.height > 0)) {
    return;
  }
  if (scale === MERMAID_SCALE_DEFAULT) {
    svg.style.width = "";
    svg.style.height = "";
    return;
  }
  svg.style.width = `${Math.round(viewBox.width * scale)}px`;
  svg.style.height = `${Math.round(viewBox.height * scale)}px`;
}

function applyFrameScale(frame: HTMLElement, scale: number): void {
  frame.dataset.scale = String(scale);
  applyDiagramScale(frame, scale);
}

function applyDiagramResult(frame: HTMLElement, result: DiagramResult): void {
  if (result.svg) {
    frame.removeAttribute("data-mermaid-error");
    const diagram = frame.querySelector<HTMLElement>(".md-mermaid-diagram");
    if (diagram) {
      diagram.innerHTML = result.svg;
    }
    // Keep the frame's zoom through theme re-renders.
    applyFrameScale(frame, Number(frame.dataset.scale) || MERMAID_SCALE_DEFAULT);
    setMermaidView(frame, "diagram");
    return;
  }
  frame.setAttribute("data-mermaid-error", "true");
  // A re-render that now fails (theme switch, cache eviction) must fall
  // back to the source view; leaving "diagram" would hide the source behind
  // the stale SVG.
  setMermaidView(frame, "source");
  const hint = frame.querySelector<HTMLElement>(".md-mermaid-hint");
  if (hint) {
    hint.textContent = t("mermaidRenderFailed");
  }
}

/**
 * Drag-to-pan for a scaled diagram: grab the starting scroll position and
 * pointer, then scroll with the pointer until mouseup. Listeners live only
 * for the drag, not per component mount.
 */
function startDiagramPan(container: HTMLElement, startX: number, startY: number): void {
  const scrollLeft = container.scrollLeft;
  const scrollTop = container.scrollTop;
  const onMove = (event: globalThis.MouseEvent) => {
    container.scrollLeft = scrollLeft - (event.clientX - startX);
    container.scrollTop = scrollTop - (event.clientY - startY);
  };
  const onUp = () => {
    container.style.cursor = "";
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", onUp);
  };
  container.style.cursor = "grabbing";
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
}

/** The diagram preview: one diagram over the whole panel, closed like the image preview. */
export function MermaidFullscreen({ source, onClose }: { source: string; onClose: () => void }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef(MERMAID_SCALE_DEFAULT);
  const [scale, setScale] = useState(MERMAID_SCALE_DEFAULT);

  useEffect(() => {
    scaleRef.current = scale;
  }, [scale]);

  // Escape closes even when focus sits elsewhere (ImagePreview pattern).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // The SVG comes from the render cache; cloning the frame's copy would
  // duplicate mermaid's internal ids and break marker references.
  useEffect(() => {
    let cancelled = false;
    void renderMermaid(source).then((result) => {
      if (cancelled || !bodyRef.current) {
        return;
      }
      bodyRef.current.innerHTML = result.svg ?? "";
      applyDiagramScale(bodyRef.current, scaleRef.current);
    });
    return () => {
      cancelled = true;
    };
  }, [source]);

  useEffect(() => {
    if (bodyRef.current) {
      applyDiagramScale(bodyRef.current, scale);
    }
  }, [scale]);

  // Ctrl/Cmd+wheel zooms on the same 25% grid as the buttons. React's
  // synthetic onWheel is passive, so this is a native non-passive listener
  // — preventDefault needs it to stop the page zoom.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) {
      return;
    }
    const onWheel = (event: globalThis.WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }
      // The overlay lives inside the scroll-area subtree; without
      // stopPropagation the notch still reaches jump-bottom's React
      // onWheel and counts toward the pill.
      event.preventDefault();
      event.stopPropagation();
      setScale(stepScale(scaleRef.current, event.deltaY < 0 ? 1 : -1));
    };
    body.addEventListener("wheel", onWheel, { passive: false });
    return () => body.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div className="preview-overlay" onClick={onClose}>
      <div className="preview-card" onClick={(event) => event.stopPropagation()}>
        <div className="preview-head">
          <span className="preview-name">mermaid</span>
          <button
            className="md-mermaid-zoom-in"
            type="button"
            title={t("mermaidZoomIn")}
            onClick={() => setScale(stepScale(scale, 1))}
          >
            +
          </button>
          <button
            className="md-mermaid-zoom-out"
            type="button"
            title={t("mermaidZoomOut")}
            onClick={() => setScale(stepScale(scale, -1))}
          >
            −
          </button>
          <span className="spacer" />
          <button className="preview-close" onClick={onClose} title={t("closePreview")}>
            ×
          </button>
        </div>
        <div
          ref={bodyRef}
          className="preview-body md-mermaid-full-body"
          onMouseDown={(event) => {
            // Only a scaled diagram pans; at 100% it fits and the default
            // interaction (no drag) stays.
            if (scale === MERMAID_SCALE_DEFAULT || !bodyRef.current) {
              return;
            }
            event.preventDefault();
            startDiagramPan(bodyRef.current, event.clientX, event.clientY);
          }}
        />
      </div>
    </div>
  );
}

/** Markdown renderer, sanitized for the webview CSP. */
export function Markdown({
  text,
  className,
  onOpenUrl,
  onCopyCode,
  onOpenPath,
  pathOk,
  onValidatePaths,
  pendingMermaid,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState<string | null>(null);

  const html = useMemo(() => {
    const raw = marked.parse(text) as string;
    const sanitized = purifier
      ? purifier.sanitize(raw, { FORBID_TAGS: ["style", "form", "input", "iframe"] })
      : stripUnsafe(raw);
    return decorate(
      sanitized,
      {
        copy: t("copy"),
        mermaid: t("mermaidDiagram"),
        zoomIn: t("mermaidZoomIn"),
        zoomOut: t("mermaidZoomOut"),
        full: t("mermaidFullscreen"),
      },
      pendingMermaid === true,
    );
  }, [text, pendingMermaid]);

  // 行内代码悬浮手型（spec .scratch/inline-open）：渲染后收集本段候选路径，
  // host 异步校验（stat：存在且非目录才 ok）；pathOk 命中的 span 补手型
  // 类，未命中且未校验过的批量送出。dangerouslySetInnerHTML 的 DOM 会随
  // 重渲染重建，effect 依赖 html+pathOk 持续补类（同 mermaid 填充模式）。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const spans = Array.from(root.querySelectorAll<HTMLElement>("code.md-inline-code"));
    const pending: string[] = [];
    for (const span of spans) {
      const path = span.textContent ?? "";
      if (!path.trim()) {
        continue;
      }
      if (pathOk?.[path] === true) {
        span.classList.add("md-openable");
      } else if (pathOk?.[path] === undefined && onValidatePaths) {
        pending.push(path);
      }
    }
    if (pending.length > 0) {
      onValidatePaths?.(pending);
    }
  }, [html, pathOk, onValidatePaths]);

  // The diagram frames come out of `dangerouslySetInnerHTML`; fill them once
  // the html settles. While the part streams, decorate emits plain code
  // frames instead, so this never churns on text deltas.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const frames = Array.from(root.querySelectorAll<HTMLElement>("[data-mermaid-frame]"));
    if (frames.length === 0) {
      return;
    }
    let cancelled = false;
    const renderFrame = async (frame: HTMLElement) => {
      const source = frame.querySelector("code")?.textContent ?? "";
      if (!source.trim()) {
        return;
      }
      const result = await renderMermaid(source);
      if (!cancelled) {
        applyDiagramResult(frame, result);
      }
    };
    const renderAll = () => {
      for (const frame of frames) {
        void renderFrame(frame);
      }
    };
    renderAll();
    // Ctrl/Cmd+wheel over a diagram zooms on the same 25% grid. React's
    // synthetic onWheel is passive, so this is a native non-passive listener;
    // stopPropagation also keeps jump-bottom's pill from counting the notch.
    const onWheel = (event: globalThis.WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }
      const container = (event.target as HTMLElement).closest<HTMLElement>(".md-mermaid-diagram");
      const frame = container?.closest<HTMLElement>("[data-mermaid-frame]");
      if (!container || !frame) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const current = Number(frame.dataset.scale) || MERMAID_SCALE_DEFAULT;
      applyFrameScale(frame, stepScale(current, event.deltaY < 0 ? 1 : -1));
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    const off = onMermaidThemeChange(renderAll);
    return () => {
      cancelled = true;
      root.removeEventListener("wheel", onWheel);
      off();
    };
  }, [html]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) {
      return;
    }
    const mermaidZoom = target.closest<HTMLElement>(".md-mermaid-zoom-in, .md-mermaid-zoom-out");
    if (mermaidZoom) {
      const frame = mermaidZoom.closest<HTMLElement>("[data-mermaid-frame]");
      if (frame) {
        const current = Number(frame.dataset.scale) || MERMAID_SCALE_DEFAULT;
        applyFrameScale(
          frame,
          stepScale(current, mermaidZoom.classList.contains("md-mermaid-zoom-in") ? 1 : -1),
        );
      }
      return;
    }
    const mermaidFull = target.closest<HTMLElement>(".md-mermaid-full");
    if (mermaidFull) {
      const frame = mermaidFull.closest<HTMLElement>("[data-mermaid-frame]");
      // A failed frame has no diagram to show; its fullscreen button is
      // hidden in the error state, and this guard holds the line.
      if (frame?.querySelector(".md-mermaid-diagram svg")) {
        const source = frame.querySelector("code")?.textContent ?? "";
        if (source.trim()) {
          setFullscreen(source);
        }
      }
      return;
    }
    const mermaidToggle = target.closest<HTMLElement>(".md-mermaid-toggle");
    if (mermaidToggle) {
      const frame = mermaidToggle.closest<HTMLElement>("[data-mermaid-frame]");
      const diagram = frame?.querySelector<HTMLElement>(".md-mermaid-diagram");
      // Switching to the diagram view needs something to show; until the
      // effect renders, the frame stays on its source view by itself.
      if (frame && diagram && diagram.childElementCount > 0) {
        setMermaidView(frame, frame.dataset.view === "diagram" ? "source" : "diagram");
      }
      return;
    }
    if (onOpenPath && (event.ctrlKey || event.metaKey)) {
      const codeEl = target.closest<HTMLElement>("code");
      // 行内 code 才是路径候选：fenced/mermaid 源码都在 pre 里，排除。
      if (codeEl && !codeEl.closest("pre")) {
        const path = codeEl.textContent ?? "";
        if (path.trim()) {
          event.preventDefault();
          onOpenPath(path);
          return;
        }
      }
    }
    const copyButton = target.closest<HTMLElement>(".md-code-copy");
    if (copyButton && onCopyCode) {
      const code = copyButton.closest(".md-code, .md-mermaid")?.querySelector("code")?.textContent ?? "";
      event.preventDefault();
      onCopyCode(code);
      copyButton.textContent = t("copied");
      window.setTimeout(() => {
        copyButton.textContent = t("copy");
      }, 1200);
      return;
    }
    if (!onOpenUrl) {
      return;
    }
    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href");
    if (!anchor || !href) {
      return;
    }
    event.preventDefault();
    if (EXTERNAL.test(href)) {
      onOpenUrl(href);
    }
  };

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const container = target?.closest<HTMLElement>(".md-mermaid-diagram");
    // Only a scaled diagram pans; at fit-to-width the default interaction
    // (selection, nothing to scroll) stays.
    if (
      !container ||
      container.closest<HTMLElement>("[data-mermaid-frame]")?.dataset.scaled !== "true"
    ) {
      return;
    }
    event.preventDefault();
    startDiagramPan(container, event.clientX, event.clientY);
  };

  return (
    <>
      <div
        ref={rootRef}
        className={className ? `md ${className}` : "md"}
        onClick={handleClick}
        onMouseDown={handleMouseDown}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {fullscreen !== null && (
        <MermaidFullscreen source={fullscreen} onClose={() => setFullscreen(null)} />
      )}
    </>
  );
}
