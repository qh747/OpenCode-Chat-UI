import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type SpawnOptions } from "node:child_process";
import {
  ServerManager,
  isFetchBlockedPort,
  pickFreePort,
} from "../src/server/manager";

// Tests are bundled to out/tests.cjs by esbuild, so __dirname is out/ —
// resolve the mock script from the repo root instead.
const mockServer = path.join(process.cwd(), "test", "mock-server.mjs");

function makeManager(overrides: Partial<ConstructorParameters<typeof ServerManager>[0]> = {}) {
  const logs: string[] = [];
  let state = "";
  const manager = new ServerManager({
    directory: process.cwd(),
    settings: { path: "", serverUrl: "" },
    logger: (line) => logs.push(line),
    onState: (next) => {
      state = next;
    },
    healthTimeoutMs: 10_000,
    ...overrides,
  });
  return { manager, logs, getState: () => state };
}

test("never picks a port the Fetch stack rejects as bad", async () => {
  // Windows ephemeral ports start at 1024, so IRC/X11 ports are in the pool.
  assert.equal(isFetchBlockedPort(6665), true);
  assert.equal(isFetchBlockedPort(6667), true);
  assert.equal(isFetchBlockedPort(6000), true);
  assert.equal(isFetchBlockedPort(10080), true);
  assert.equal(isFetchBlockedPort(6664), false);
  assert.equal(isFetchBlockedPort(6670), false);
  assert.equal(isFetchBlockedPort(3685), false);

  const candidates = [6667, 6000, 3685];
  const chosen = await pickFreePort(async () => candidates.shift() ?? 4000);
  assert.equal(chosen, 3685);
});

test("gives up instead of returning a fetch-blocked port", async () => {
  await assert.rejects(() => pickFreePort(async () => 6667), /Node's fetch/);
});

test("spawns a server, health-checks it and disposes the process", async () => {
  const { manager, getState } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
  });
  const active = await manager.start();
  assert.equal(manager.currentState, "connected");
  assert.equal(active.version, "mock-1.0.0");
  assert.match(active.url, /127\.0\.0\.1:\d+/);
  assert.equal(active.owned, true);

  await manager.dispose();
  assert.equal(getState(), "stopped");
});

test("connects to an external server URL without spawning", async () => {
  const spawned = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
  });
  const reference = await spawned.manager.start(); // keep running as the "external" server

  const terminated: number[] = [];
  const external = makeManager({
    settings: { path: "", serverUrl: reference.url },
    terminateTree: async (pid) => {
      terminated.push(pid);
      return true;
    },
  });
  const active = await external.manager.start();
  assert.equal(active.owned, false);
  assert.equal(active.version, "mock-1.0.0");
  assert.equal(external.getState(), "connected");
  await external.manager.dispose();
  assert.deepEqual(terminated, [], "外部 server 不参与进程树终止");
  await spawned.manager.dispose();
});

test("fails with a helpful error when the command dies immediately", async () => {
  const { manager } = makeManager({
    commandSpec: () => ({ command: process.execPath, args: ["--this-flag-does-not-exist"] }),
    healthTimeoutMs: 3_000,
  });
  await assert.rejects(() => manager.start(), /could not start opencode server/);
  assert.equal(manager.currentState, "error");
  await manager.dispose();
});

test("rejects an opencode v1 server with upgrade guidance (fail fast, no retries)", async () => {
  const { manager, logs } = makeManager({
    commandSpec: (port) => ({
      command: process.execPath,
      args: [mockServer, String(port), "--v1"],
    }),
    healthTimeoutMs: 10_000,
  });
  const started = Date.now();
  await assert.rejects(() => manager.start(), /requires opencode v2/);
  assert.equal(manager.currentState, "error");
  assert.ok(Date.now() - started < 5_000, "v1 detection must fail fast, not exhaust retries");
  assert.equal(
    logs.filter((line) => line.includes("spawn attempt")).length,
    1,
    "retrying a v1 binary is pointless",
  );
  await manager.dispose();
});

test("logs output lines for diagnostics", async () => {
  const { manager, logs } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
  });
  await manager.start();
  assert.ok(logs.some((line) => line.includes("spawn attempt")), logs.join("\n"));
  await manager.dispose();
});

test("spawns .cmd shims through a shell on Windows (Node CVE-2024-27980 guard)", async () => {
  let capturedShell: boolean | undefined;
  let capturedCommand = "";
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: "C:\\fake\\opencode.cmd", args: ["serve", String(port)] }),
    spawnImpl: ((command: string, args: readonly string[], options?: SpawnOptions) => {
      capturedCommand = command;
      capturedShell = (options as { shell?: boolean } | undefined)?.shell;
      return spawn(process.execPath, [mockServer, String(args[1] ?? "0")]);
    }) as unknown as typeof spawn,
  });
  await manager.start();
  assert.equal(capturedCommand, "C:\\fake\\opencode.cmd");
  if (process.platform === "win32") {
    assert.equal(capturedShell, true, "expected shell:true for .cmd on Windows");
  }
  assert.equal(manager.currentState, "connected");
  await manager.dispose();
});

test("disposes an owned server through process-tree termination", async () => {
  let childPid: number | undefined;
  const terminated: number[] = [];
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: ((command: string, args: readonly string[], options?: SpawnOptions) => {
      const child = spawn(command, [...args], { ...options });
      childPid = child.pid;
      return child;
    }) as unknown as typeof spawn,
    terminateTree: async (pid) => {
      terminated.push(pid);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
      return true;
    },
  });

  await manager.start();
  assert.ok(childPid);
  await manager.dispose();
  assert.deepEqual(terminated, [childPid], "自管 server 终止应走进程树实现");
});

test("falls back to signal termination when process-tree termination fails", async () => {
  let childPid: number | undefined;
  let attempted = false;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: ((command: string, args: readonly string[], options?: SpawnOptions) => {
      const child = spawn(command, [...args], { ...options });
      childPid = child.pid;
      return child;
    }) as unknown as typeof spawn,
    terminateTree: async () => {
      attempted = true;
      return false;
    },
  });

  await manager.start();
  assert.ok(childPid);
  await manager.dispose();
  assert.equal(attempted, true);
  assert.throws(() => process.kill(childPid!, 0), "信号兜底必须真正终止进程");
});

test(
  "kills the whole process tree of an owned server on Windows",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-tree-"));
    let grandchildPid = 0;
    t.after(async () => {
      if (grandchildPid > 0) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await fs.rm(dir, { recursive: true, force: true });
    });
    const pidFile = path.join(dir, "grandchild.pid");
    const launcher = path.join(dir, "launcher.mjs");
    // 模拟 shim 路径：父进程再拉起真实 server 子进程。
    await fs.writeFile(
      launcher,
      [
        `import { spawn } from "node:child_process";`,
        `import fs from "node:fs";`,
        `const port = process.argv[2];`,
        `const child = spawn(process.execPath, [${JSON.stringify(mockServer)}, port], { stdio: "inherit" });`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      ].join("\n"),
    );
    const { manager } = makeManager({
      commandSpec: (port) => ({ command: process.execPath, args: [launcher, String(port)] }),
    });

    await manager.start();
    grandchildPid = Number(await fs.readFile(pidFile, "utf8"));
    assert.ok(grandchildPid > 0);

    await manager.dispose();

    const deadline = Date.now() + 3_000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "真实 server 子进程必须随父进程一起终止");
  },
);
