import { useEffect, useMemo, useRef, type MouseEvent } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { t } from "../src/util/i18n";
import { onMermaidThemeChange, renderMermaid, type DiagramResult } from "./mermaid";

marked.setOptions({ gfm: true, breaks: true });

interface Props {
  text: string;
  className?: string;
  /** Links cannot navigate inside the webview; the host opens them externally. */
  onOpenUrl?: (url: string) => void;
  /** Code blocks get a copy button; the host owns the clipboard. */
  onCopyCode?: (text: string) => void;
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

/**
 * Wrap code blocks in a header (language + copy) and tables in a scroll
 * container. Runs after sanitising, so the language it re-inserts is already
 * escaped. A completed mermaid block becomes a diagram frame instead: the
 * escaped source <pre> stays for the toggle, and the effect fills the
 * diagram container and flips the view.
 */
function decorate(
  html: string,
  labels: { copy: string; mermaid: string },
  pendingMermaid: boolean,
): string {
  return html
    .replace(
      CODE_BLOCK,
      (_match, language: string | undefined, body: string) => {
        if (!pendingMermaid && language?.toLowerCase() === "mermaid") {
          return (
            `<div class="md-mermaid" data-mermaid-frame data-view="source">` +
            `<div class="md-code-head"><span class="md-code-lang">mermaid</span>` +
            `<span class="md-mermaid-hint"></span>` +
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
    .replace(/<\/table>/g, "</table></div>");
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

function applyDiagramResult(frame: HTMLElement, result: DiagramResult): void {
  if (result.svg) {
    frame.removeAttribute("data-mermaid-error");
    const diagram = frame.querySelector<HTMLElement>(".md-mermaid-diagram");
    if (diagram) {
      diagram.innerHTML = result.svg;
    }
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

/** Markdown renderer, sanitized for the webview CSP. */
export function Markdown({ text, className, onOpenUrl, onCopyCode, pendingMermaid }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);

  const html = useMemo(() => {
    const raw = marked.parse(text) as string;
    const sanitized = purifier
      ? purifier.sanitize(raw, { FORBID_TAGS: ["style", "form", "input", "iframe"] })
      : stripUnsafe(raw);
    return decorate(sanitized, { copy: t("copy"), mermaid: t("mermaidDiagram") }, pendingMermaid === true);
  }, [text, pendingMermaid]);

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
    const off = onMermaidThemeChange(renderAll);
    return () => {
      cancelled = true;
      off();
    };
  }, [html]);

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target) {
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

  return (
    <div
      ref={rootRef}
      className={className ? `md ${className}` : "md"}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
