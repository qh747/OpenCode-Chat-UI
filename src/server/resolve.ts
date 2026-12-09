import { promises as fs } from "node:fs";
import path from "node:path";

export interface ResolvedBinary {
  path: string;
  source: "setting" | "path" | "desktop";
}

export interface ResolveLogger {
  (line: string): void;
}

const WINDOWS_EXECUTABLES = ["opencode.exe", "opencode.cmd", "opencode"];
const UNIX_EXECUTABLES = ["opencode"];
/** Bounded scan: a PATH with dead network entries must not stall startup. */
const RESOLVE_TIMEOUT_MS = 8_000;

/**
 * PATH 命中的 .cmd/.bat 优先解析成真实可执行文件；解析失败保留 shim，
 * 由调用方经 shell 启动（既有行为）。
 *
 * 只用于 PATH 扫描：`opencode.path` 是用户显式选择，原样使用，不悄悄改写
 * 成 shim 包装的真实可执行文件。
 */
async function preferShimTarget(candidate: string): Promise<ResolvedBinary> {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(candidate)) {
    const target = await resolveShimTarget(candidate);
    if (target) {
      return { path: target, source: "path" };
    }
  }
  return { path: candidate, source: "path" };
}

function pathCandidates(): string[] {
  const pathEnv = process.env.PATH ?? "";
  const names = process.platform === "win32" ? WINDOWS_EXECUTABLES : UNIX_EXECUTABLES;
  const result: string[] = [];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    for (const name of names) {
      result.push(path.join(dir, name));
    }
  }
  return result;
}

/** Bundled CLI from the OpenCode desktop app, per platform. */
export function desktopCandidates(): string[] {
  const result: string[] = [];
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      result.push(
        path.join(localAppData, "Programs", "ai.opencode.desktop", "resources", "opencode-cli.exe"),
      );
    }
    // Versioned CLIs the desktop app manages (e.g. %APPDATA%\ai.opencode.desktop\cli\2.3.0-x64\).
    const appData = process.env.APPDATA;
    if (appData) {
      result.push(
        path.join(appData, "ai.opencode.desktop", "cli", "*", "opencode-cli.exe"),
      );
    }
  } else if (process.platform === "darwin") {
    for (const apps of [process.env.HOME + "/Applications", "/Applications"]) {
      if (apps) {
        result.push(path.join(apps, "OpenCode.app", "Contents", "Resources", "opencode-cli"));
      }
    }
  } else {
    const home = process.env.HOME;
    if (home) {
      result.push(path.join(home, ".opencode", "bin", "opencode"));
    }
    result.push("/usr/local/bin/opencode", "/usr/bin/opencode");
  }
  return result;
}

async function executableExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate, fs.constants.X_OK);
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析 npm 生成的 .cmd/.bat shim，返回它直接启动的真实可执行文件。
 *
 * npm 在 Windows 上生成 `"%dp0%<相对路径>" %*` 形式的 shim；经 shell 启动
 * 只能杀掉 cmd，真实 server 会变成孤儿。解析成功时调用方可直接 spawn 真实
 * 可执行文件（不经 shell）。以下情况返回 null，由调用方回退到 shell：
 * - shim 通过 node 等包装器启动脚本（直接启动会丢掉脚本参数）；
 * - 目标不存在，或路径依赖无法展开的环境变量。
 */
export async function resolveShimTarget(shimPath: string): Promise<string | null> {
  let text: string;
  try {
    text = await fs.readFile(shimPath, "utf8");
  } catch {
    return null;
  }
  const line = text
    .split(/\r?\n/)
    .reverse()
    .find((entry) => entry.includes("%*"));
  if (!line) {
    return null;
  }
  // %dp0% / %~dp0% 都指向 shim 所在目录（末尾带分隔符）。
  const dp0 = path.dirname(shimPath) + path.sep;
  const beforeArgs = line.slice(0, line.indexOf("%*")).replace(/%~?dp0%/gi, dp0);
  const tokens = [...beforeArgs.matchAll(/"([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .filter((token) => token.length > 0);
  if (tokens.length !== 1) {
    return null;
  }
  const candidate = tokens[0]!;
  if (/%[^%]+%/.test(candidate) || !path.isAbsolute(candidate)) {
    return null;
  }
  const normalized = path.normalize(candidate);
  return (await executableExists(normalized)) ? normalized : null;
}

/** Expand glob-style `*` segments (used for versioned desktop CLI dirs). */
async function expandGlobCandidates(candidates: string[]): Promise<string[]> {
  const expanded: string[] = [];
  for (const candidate of candidates) {
    if (!candidate.includes("*")) {
      expanded.push(candidate);
      continue;
    }
    const starIndex = candidate.indexOf("*");
    const parent = candidate.slice(0, candidate.lastIndexOf(path.sep, starIndex));
    try {
      for (const entry of await fs.readdir(parent)) {
        expanded.push(candidate.replace("*", entry));
      }
    } catch {
      // parent missing — skip
    }
  }
  // Highest version last so later candidates win ties in practice.
  return expanded.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/**
 * Resolve the opencode CLI binary: explicit setting first, then PATH
 * lookup, then the CLI bundled inside the OpenCode desktop app.
 * Overall bounded so dead PATH entries cannot stall startup indefinitely;
 * on timeout we fall straight back to the desktop-bundled binary.
 */
export async function resolveBinary(settingPath: string, log?: ResolveLogger): Promise<ResolvedBinary | null> {
  const say = log ?? (() => {});

  if (settingPath.trim()) {
    if (await executableExists(settingPath.trim())) {
      // 显式设置原样返回：解析 shim 只针对 PATH 命中（spec Track 1）。
      return { path: settingPath.trim(), source: "setting" };
    }
    say(`configured opencode.path does not exist: ${settingPath}`);
  }

  const race = (work: Promise<ResolvedBinary | null>, fallback: Promise<ResolvedBinary | null>) =>
    Promise.race([
      work.catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), RESOLVE_TIMEOUT_MS)),
    ]).then((result) => result ?? fallback);

  const desktopSearch = async (): Promise<ResolvedBinary | null> => {
    const candidates = await expandGlobCandidates(desktopCandidates());
    for (const candidate of candidates) {
      if (await executableExists(candidate)) {
        return { path: candidate, source: "desktop" };
      }
    }
    return null;
  };

  const pathSearch = async (): Promise<ResolvedBinary | null> => {
    const candidates = pathCandidates();
    say(`scanning ${candidates.length} PATH candidates for opencode binary`);
    for (const candidate of candidates) {
      if (await executableExists(candidate)) {
        return preferShimTarget(candidate);
      }
    }
    return null;
  };

  // PATH scan is raced against the timeout; if it stalls we go desktop-first.
  const viaPath = await race(pathSearch(), desktopSearch());
  if (viaPath) {
    return viaPath;
  }
  return desktopSearch();
}
