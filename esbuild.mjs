import * as esbuild from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");

/** @type {import('esbuild').BuildOptions} */
const extension = {
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  // 输出保留 UTF-8 字面量：默认 ascii 会把星面字符转成 `\u{...}`，Node 的
  // 错误装饰器（error_source 的 acorn）解析不了它——任何 ERR_* 断言错误
  // 会被吞成 "Expecting Unicode escape sequence"，真错误不可见。
  charset: "utf8",
  // jsonc-parser's UMD build shadows `require` inside its factory, so esbuild
  // cannot follow it; the ESM build is plain imports and bundles cleanly.
  mainFields: ["module", "main"],
  sourcemap: true,
  minify: false,
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const webview = {
  entryPoints: ["webview-ui/main.tsx"],
  outfile: "dist/webview.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  minify: true,
  charset: "utf8",
  logLevel: "info",
  define: { "process.env.NODE_ENV": '"production"' },
};

/** @type {import('esbuild').BuildOptions} */
const settings = {
  entryPoints: ["webview-ui/settings.tsx"],
  outfile: "dist/settings.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: false,
  minify: true,
  charset: "utf8",
  logLevel: "info",
  define: { "process.env.NODE_ENV": '"production"' },
};

/** @type {import('esbuild').BuildOptions} */
const testBuild = {
  entryPoints: ["test/run.ts"],
  outfile: "out/tests.cjs",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode", "jsdom", "mermaid"],
  charset: "utf8",
  // git.ts 单测需要运行时 vscode API：alias 到测试替身模块（类型检查仍用 @types/vscode）。
  alias: { vscode: path.join(root, "test", "vscode-stub.ts") },
  // mermaid 只在 webview effect 里懒加载；静态标记测试不会执行它，
  // external 避免 ~3MB 图表库被内联进 out/tests.cjs。
  mainFields: ["module", "main"],
  sourcemap: false,
  minify: true,
  logLevel: "info",
};

const builds = tests ? [testBuild] : [extension, webview, settings];

if (watch) {
  const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("watching...");
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
