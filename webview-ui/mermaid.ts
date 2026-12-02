import type { MermaidConfig } from "mermaid";

/**
 * Mermaid rendering for the chat panel. The webview CSP forbids network
 * loads, so the library is bundled at build time and imported lazily here:
 * only a real webview mount ever reaches this module's DOM access, which
 * keeps the node:test bundle (static markup, effects never run) free of the
 * ~3MB diagram library via the esbuild `external` marker.
 */
type MermaidTheme = NonNullable<MermaidConfig["theme"]>;

type MermaidApi = {
  initialize: (config: MermaidConfig) => void;
  render: (id: string, source: string) => Promise<{ svg: string }>;
};

export type DiagramResult = { svg?: string; error?: boolean };

/** Zoom grid for diagram frames and the fullscreen preview (issue 04). */
export const MERMAID_SCALE_DEFAULT = 1;
export const MERMAID_SCALE_MIN = 0.5;
export const MERMAID_SCALE_MAX = 4;
// 25% 一档试跑后用户反馈过大（2026-12-03），收敛到常规缩放档位 10%。
export const MERMAID_SCALE_STEP = 0.1;

export function clampScale(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MERMAID_SCALE_MAX, Math.max(MERMAID_SCALE_MIN, rounded));
}

export function stepScale(current: number, direction: 1 | -1): number {
  return clampScale(Math.round((current + direction * MERMAID_SCALE_STEP) * 100) / 100);
}

let mermaid: MermaidApi | undefined;
let initializedTheme: string | undefined;
let renderId = 0;

/** Rendered SVGs and failures, keyed by theme + source. Failures cache too, so a broken diagram is not retried on every re-render. */
const cache = new Map<string, DiagramResult>();
const CACHE_LIMIT = 128;

function currentTheme(): MermaidTheme {
  if (typeof document === "undefined") {
    return "default";
  }
  const classes = document.body.classList;
  return classes.contains("vscode-dark") || classes.contains("vscode-high-contrast")
    ? "dark"
    : "default";
}

async function ensureMermaid(theme: MermaidTheme): Promise<MermaidApi> {
  if (!mermaid) {
    mermaid = (await import("mermaid")).default;
  }
  if (initializedTheme !== theme) {
    // securityLevel "strict" is the sanitiser for diagram labels: the SVG is
    // inserted by the mermaid API itself, bypassing DOMPurify, whose
    // FORBID_TAGS would strip the embedded <style> the theme colors need.
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme,
    });
    initializedTheme = theme;
  }
  return mermaid;
}

function trimCache(): void {
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
}

/** Render one diagram, from cache when possible. Never throws. */
export async function renderMermaid(source: string): Promise<DiagramResult> {
  const theme = currentTheme();
  const key = `${theme}\0${source}`;
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  let result: DiagramResult;
  try {
    const api = await ensureMermaid(theme);
    const { svg } = await api.render(`md-mermaid-${renderId++}`, source);
    result = { svg };
  } catch {
    result = { error: true };
  }
  cache.set(key, result);
  trimCache();
  return result;
}

const refreshers = new Set<() => void>();
let themeObserver: MutationObserver | undefined;

/** Re-render diagrams when VS Code switches the webview's theme classes. */
export function onMermaidThemeChange(refresh: () => void): () => void {
  if (typeof MutationObserver !== "undefined" && !themeObserver) {
    // The filter already narrows records to body class changes.
    themeObserver = new MutationObserver(() => {
      for (const refresh of refreshers) {
        refresh();
      }
    });
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }
  refreshers.add(refresh);
  return () => {
    refreshers.delete(refresh);
  };
}
