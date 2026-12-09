import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type SpawnOptions } from "node:child_process";
import { ServerManager } from "../src/server/manager";
import { resolveShimTarget } from "../src/server/resolve";

const mockServer = path.join(process.cwd(), "test", "mock-server.mjs");
const isWindows = process.platform === "win32";

function makeManager(overrides: Partial<ConstructorParameters<typeof ServerManager>[0]> = {}) {
  const logs: string[] = [];
  const manager = new ServerManager({
    directory: process.cwd(),
    settings: { path: "", serverUrl: "" },
    logger: (line) => logs.push(line),
    onState: () => {},
    healthTimeoutMs: 10_000,
    ...overrides,
  });
  return { manager, logs };
}

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-shim-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 生成 npm 风格 .cmd shim：%dp0% 指向 shim 所在目录，正文可自定义。 */
async function writeShim(dir: string, command: string): Promise<string> {
  const shim = path.join(dir, "opencode.cmd");
  const body = [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    `${command}   %*`,
  ].join("\r\n");
  await fs.writeFile(shim, body);
  return shim;
}

test("resolves an npm .cmd shim to the executable it wraps", async (t) => {
  const dir = await tempDir(t);
  const target = path.join(dir, "bin", "opencode.exe");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, "");
  const rel = path.join("bin", "opencode.exe");
  const shim = await writeShim(dir, `"%dp0%${rel}"`);

  const resolved = await resolveShimTarget(shim);
  assert.equal(resolved, path.normalize(target));
});

test("returns null when a shim target does not exist", async (t) => {
  const dir = await tempDir(t);
  const rel = path.join("bin", "missing.exe");
  const shim = await writeShim(dir, `"%dp0%${rel}"`);

  assert.equal(await resolveShimTarget(shim), null);
});

test("returns null when a shim wraps a JS entry point through node", async (t) => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, "node.exe"), "");
  await fs.writeFile(path.join(dir, "entry.js"), "");
  // npm 的 node shim：真实命令是 node + 脚本参数，直接启动 node 会丢掉脚本。
  const shim = await writeShim(dir, `"%dp0%node.exe" "${`%dp0%`}entry.js"`);

  assert.equal(await resolveShimTarget(shim), null);
});

test(
  "spawns the real executable behind a .cmd shim without a shell",
  { skip: !isWindows },
  async (t) => {
    const dir = await tempDir(t);
    const target = path.join(dir, "bin", "opencode.exe");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "");
    const shim = await writeShim(dir, `"%dp0%${path.join("bin", "opencode.exe")}"`);

    let capturedCommand = "";
    let capturedShell: boolean | undefined;
    const { manager } = makeManager({
      settings: { path: shim, serverUrl: "" },
      spawnImpl: ((command: string, args: readonly string[], options?: SpawnOptions) => {
        capturedCommand = command;
        capturedShell = (options as { shell?: boolean } | undefined)?.shell;
        const index = args.indexOf("--port");
        const port = args[index + 1] ?? "0";
        return spawn(process.execPath, [mockServer, port]);
      }) as unknown as typeof spawn,
    });
    t.after(() => manager.dispose());

    await manager.start();
    assert.equal(capturedCommand, path.normalize(target), "shim 应解析成真实可执行文件");
    assert.equal(capturedShell, false, "真实可执行文件不需要 shell");
    await manager.dispose();
  },
);

test(
  "falls back to a shell spawn when the shim target cannot be resolved",
  { skip: !isWindows },
  async (t) => {
    const dir = await tempDir(t);
    const shim = await writeShim(dir, `"%dp0%${path.join("bin", "missing.exe")}"`);

    let capturedCommand = "";
    let capturedShell: boolean | undefined;
    const { manager } = makeManager({
      settings: { path: shim, serverUrl: "" },
      spawnImpl: ((command: string, args: readonly string[], options?: SpawnOptions) => {
        capturedCommand = command;
        capturedShell = (options as { shell?: boolean } | undefined)?.shell;
        const index = args.indexOf("--port");
        const port = args[index + 1] ?? "0";
        return spawn(process.execPath, [mockServer, port]);
      }) as unknown as typeof spawn,
    });
    t.after(() => manager.dispose());

    await manager.start();
    assert.equal(capturedCommand, shim, "解析失败必须回退到 shim 本身");
    assert.equal(capturedShell, true, "shim 仍需经 shell 启动");
    await manager.dispose();
  },
);
