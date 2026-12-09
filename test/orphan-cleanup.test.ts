import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, type SpawnOptions } from "node:child_process";
import { ServerManager, type ServerManagerOptions } from "../src/server/manager";
import {
  createRegistrationStore,
  sweepOrphanServers,
  type MementoLike,
  type ProbeOutcome,
  type RegistrationStore,
  type SecretStorageLike,
  type ServerRegistration,
} from "../src/server/orphans";

const mockServer = path.join(process.cwd(), "test", "mock-server.mjs");

/** 内存版登记表：测试观测 manager 对登记表的读写，不碰真实存储。 */
class FakeStore implements RegistrationStore {
  readonly entries = new Map<number, ServerRegistration>();
  readonly secrets = new Map<number, string>();

  async list(): Promise<ServerRegistration[]> {
    return [...this.entries.values()];
  }

  async add(entry: ServerRegistration, password: string): Promise<void> {
    this.entries.set(entry.pid, { ...entry });
    this.secrets.set(entry.pid, password);
  }

  async remove(pid: number): Promise<void> {
    this.entries.delete(pid);
    this.secrets.delete(pid);
  }

  async password(pid: number): Promise<string | undefined> {
    return this.secrets.get(pid);
  }
}

function makeManager(overrides: Partial<ServerManagerOptions> = {}) {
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

const spawnMock = (onChild?: (pid: number | undefined) => void) =>
  ((command: string, args: readonly string[], options?: SpawnOptions) => {
    const child = spawn(command, [...args], { ...options });
    onChild?.(child.pid);
    return child;
  }) as unknown as typeof spawn;

test("drops an unreachable registration and its password before spawning", async (t) => {
  const store = new FakeStore();
  await store.add({ pid: 41001, port: 41001, ownerPid: 70001 }, "stale-secret");
  const probed: Array<{ port: number; password: string }> = [];
  const { manager } = makeManager({
    orphanRegistry: {
      store,
      probe: async (port, password) => {
        probed.push({ port, password });
        return "unreachable";
      },
    },
  });
  t.after(() => manager.dispose());

  await manager.start();

  assert.deepEqual(probed, [{ port: 41001, password: "stale-secret" }], "探测必须使用登记里的密码");
  assert.equal(await store.password(41001), undefined, "不可达记录必须连密码一起清掉");
  assert.equal(store.entries.has(41001), false);
});

test("keeps a reachable registration whose owning window is still alive", async (t) => {
  const store = new FakeStore();
  await store.add({ pid: 41002, port: 41002, ownerPid: 70002 }, "live-secret");
  const terminated: number[] = [];
  const { manager } = makeManager({
    orphanRegistry: {
      store,
      probe: async () => "reachable",
      isOwnerAlive: () => true,
      terminatePid: async (pid) => {
        terminated.push(pid);
        return true;
      },
    },
  });
  t.after(() => manager.dispose());

  await manager.start();

  assert.deepEqual(terminated, [], "另一个窗口正在使用的 server 不得被终止");
  assert.equal(await store.password(41002), "live-secret", "另一个窗口的登记与密码必须保留");
  assert.ok(store.entries.has(41002));
});

test("terminates a reachable orphan whose owning window is gone, then drops it", async (t) => {
  const store = new FakeStore();
  await store.add({ pid: 41003, port: 41003, ownerPid: 70003 }, "dead-secret");
  const terminated: number[] = [];
  const { manager } = makeManager({
    orphanRegistry: {
      store,
      probe: async () => "reachable",
      isOwnerAlive: () => false,
      terminatePid: async (pid) => {
        terminated.push(pid);
        return true;
      },
    },
  });
  t.after(() => manager.dispose());

  await manager.start();

  assert.deepEqual(terminated, [41003], "owner 已死的可达 server 必须按整棵进程树终止");
  assert.equal(store.entries.has(41003), false);
  assert.equal(await store.password(41003), undefined);
});

test("registers the spawned server and unregisters it on dispose", async () => {
  const store = new FakeStore();
  let childPid: number | undefined;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: spawnMock((pid) => {
      childPid = pid;
    }),
    orphanRegistry: { store, probe: async () => "reachable" },
  });

  const active = await manager.start();
  const entry = store.entries.get(childPid!);
  assert.ok(entry, "spawn 成功后必须按工作区登记自管 server");
  assert.equal(entry.pid, childPid);
  assert.equal(entry.ownerPid, process.pid, "登记必须记下拉起它的扩展宿主 pid");
  assert.equal(entry.port, Number(new URL(active.url).port));
  assert.equal(await store.password(childPid!), active.password);

  await manager.dispose();
  assert.equal(store.entries.size, 0, "正常 dispose 后必须注销自己的登记");
  assert.equal(await store.password(childPid!), undefined, "注销时密码一并清除");
});

test("keeps its registration when termination is not confirmed", async (t) => {
  const store = new FakeStore();
  let childPid: number | undefined;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: spawnMock((pid) => {
      childPid = pid;
    }),
    terminateTree: async () => {
      throw new Error("taskkill failed");
    },
    orphanRegistry: { store, probe: async () => "reachable" },
  });
  t.after(() => manager.dispose());

  await manager.start();
  await manager.dispose();

  assert.ok(store.entries.has(childPid!), "终止失败必须保留登记，交给下次 sweep");
  assert.ok(await store.password(childPid!), "终止失败必须保留密码");
  try {
    process.kill(childPid!, "SIGKILL");
  } catch {
    // 信号兜底已经结束进程
  }
});

test("keeps its registration when the process-tree helper reports failure", async (t) => {
  // taskkill 失败/拒绝访问时，父进程可能已被信号兜底结束，但整棵树是否
  // 清干净无法确认——登记必须留给下次 sweep 复核。
  const store = new FakeStore();
  let childPid: number | undefined;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: spawnMock((pid) => {
      childPid = pid;
    }),
    terminateTree: async () => false,
    orphanRegistry: { store, probe: async () => "reachable" },
  });
  t.after(() => manager.dispose());

  await manager.start();
  await manager.dispose();

  assert.ok(store.entries.has(childPid!), "进程树终止未确认必须保留登记");
  assert.ok(await store.password(childPid!), "进程树终止未确认必须保留密码");
  try {
    process.kill(childPid!, "SIGKILL");
  } catch {
    // 信号兜底已经结束进程
  }
});

test("keeps its registration when the signal path never sees the child exit", async (t) => {
  // 非 Windows 只有 SIGTERM：等不到 exit（超时/被忽略）就不得报“已确认”。
  const store = new FakeStore();
  let childPid: number | undefined;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: spawnMock((pid) => {
      childPid = pid;
    }),
    // null = 禁用进程树，强制走信号路径（非 Windows 行为）。
    terminateTree: null,
    waitForExit: async () => false,
    orphanRegistry: { store, probe: async () => "reachable" },
  });
  t.after(() => manager.dispose());

  await manager.start();
  await manager.dispose();

  assert.ok(store.entries.has(childPid!), "未观测到退出必须保留登记");
  try {
    process.kill(childPid!, "SIGKILL");
  } catch {
    // 已结束
  }
});

test("drops its registration when the signal path confirms the child exited", async (t) => {
  const store = new FakeStore();
  let childPid: number | undefined;
  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    spawnImpl: spawnMock((pid) => {
      childPid = pid;
    }),
    terminateTree: null,
    waitForExit: async () => true,
    orphanRegistry: { store, probe: async () => "reachable" },
  });
  t.after(() => manager.dispose());

  await manager.start();
  await manager.dispose();

  assert.equal(store.entries.has(childPid!), false, "确认退出后必须注销登记");
  try {
    process.kill(childPid!, "SIGKILL");
  } catch {
    // 已结束
  }
});

test("does not register or sweep when an external server is configured", async (t) => {
  const reference = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
  });
  t.after(() => reference.manager.dispose());
  const running = await reference.manager.start();

  const store = new FakeStore();
  await store.add({ pid: 41004, port: 41004, ownerPid: 70004 }, "external-secret");
  const probed: number[] = [];
  const terminated: number[] = [];
  const external = makeManager({
    settings: { path: "", serverUrl: running.url },
    orphanRegistry: {
      store,
      probe: async (port) => {
        probed.push(port);
        return "reachable";
      },
      isOwnerAlive: () => false,
      terminatePid: async (pid) => {
        terminated.push(pid);
        return true;
      },
    },
  });
  t.after(() => external.manager.dispose());

  await external.manager.start();
  await external.manager.dispose();

  assert.deepEqual(probed, [], "外部 server 不触发孤儿清扫");
  assert.deepEqual(terminated, []);
  assert.ok(store.entries.has(41004), "外部 server 不写也不删登记");
  assert.equal(await store.password(41004), "external-secret");
});

test("bounds probe time so activation is not stalled by stale registrations", async (t) => {
  const store = new FakeStore();
  for (let index = 0; index < 3; index += 1) {
    await store.add({ pid: 42000 + index, port: 42000 + index, ownerPid: 72000 }, `s${index}`);
  }
  const fixed = { probeTimeoutMs: 40, totalTimeoutMs: 120 };
  const started = Date.now();
  const report = await sweepOrphanServers(
    store,
    {
      probe: () => new Promise<ProbeOutcome>(() => {}),
      isOwnerAlive: () => true,
      terminate: async () => true,
    },
    fixed,
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1_000, `清扫总耗时必须有界（实际 ${elapsed}ms）`);
  // 探测超时无法区分“进程已死”和“响应慢/预算被压缩”，必须保留登记
  // 交给下次 sweep（code-review 结论 #1，2026-12-10）。
  assert.equal(report.kept, 3, "探测超时不得丢弃登记");
  assert.equal(report.dropped, 0);
  assert.equal(store.entries.size, 3, "超时记录必须留到下次激活");

  const { manager } = makeManager({
    commandSpec: (port) => ({ command: process.execPath, args: [mockServer, String(port)] }),
    orphanRegistry: {
      store,
      probe: () => new Promise<ProbeOutcome>(() => {}),
      probeTimeoutMs: 40,
      sweepTimeoutMs: 120,
    },
  });
  const activationStart = Date.now();
  await manager.start();
  t.after(() => manager.dispose());
  assert.ok(Date.now() - activationStart < 5_000, "探测超时不得拖住激活");
  await manager.dispose();
});

test("keeps a registration when the probe cannot tell whether the server is alive", async (t) => {
  // 密码缺失/鉴权失败时探测只能给出“无法确认”，不能当作端口上没人。
  const store = new FakeStore();
  await store.add({ pid: 42101, port: 42101, ownerPid: 72101 }, "lost-secret");
  store.secrets.delete(42101);
  const terminated: number[] = [];
  const { manager } = makeManager({
    orphanRegistry: {
      store,
      probe: async (_port, password) => {
        assert.equal(password, "", "密码缺失时以空密码探测");
        return "unknown";
      },
      isOwnerAlive: () => false,
      terminatePid: async (pid) => {
        terminated.push(pid);
        return true;
      },
    },
  });
  t.after(() => manager.dispose());

  await manager.start();

  assert.deepEqual(terminated, [], "无法确认的 server 不得被终止");
  assert.ok(store.entries.has(42101), "无法确认时必须保留登记");
  assert.equal(await store.password(42101), undefined, "密码缺失保持缺失，记录仍在");
});

test("does not treat a foreign 200 response as this server", async (t) => {
  // server 已死 + pid 被复用 + 端口恰好被一个忽略鉴权、无条件 200 的进程
  // 抢占时，不能凭状态码就把登记的 pid 当成自己的 server 去终止。
  const foreign = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hello: "not-opencode" }));
  });
  await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
  const port = (foreign.address() as AddressInfo).port;
  t.after(() => foreign.close());

  const store = new FakeStore();
  await store.add({ pid: 42301, port, ownerPid: 72301 }, "reused-pid-secret");
  const terminated: number[] = [];
  const { manager } = makeManager({
    commandSpec: (freePort) => ({
      command: process.execPath,
      args: [mockServer, String(freePort)],
    }),
    orphanRegistry: {
      store,
      isOwnerAlive: () => false,
      terminatePid: async (pid) => {
        terminated.push(pid);
        return true;
      },
    },
  });
  t.after(() => manager.dispose());

  await manager.start();

  assert.deepEqual(terminated, [], "200 但响应体不是 opencode info 时不得终止登记的 pid");
  assert.ok(store.entries.has(42301), "无法确认身份时必须保留登记");
});

test("keeps a registration when an earlier entry squeezes the probe budget", async () => {
  // 第一条吃满单条预算后，第二条的剩余预算被压到接近 0；此时超时只能
  // 说明“来不及探测”，不能当作不可达而丢弃记录。
  const store = new FakeStore();
  await store.add({ pid: 42201, port: 42201, ownerPid: 72201 }, "slow-secret");
  await store.add({ pid: 42202, port: 42202, ownerPid: 72202 }, "later-secret");
  const report = await sweepOrphanServers(
    store,
    {
      probe: () => new Promise<ProbeOutcome>(() => {}),
      isOwnerAlive: () => true,
      terminate: async () => true,
    },
    { probeTimeoutMs: 60, totalTimeoutMs: 80 },
  );

  assert.equal(report.dropped, 0, "预算被压缩导致的超时不得丢弃登记");
  assert.equal(report.kept, 2);
  assert.equal(store.entries.size, 2);
});

test("persists registration fields but keeps the password in secret storage only", async () => {
  const persisted = new Map<string, unknown>();
  const memento: MementoLike = {
    get<T>(key: string, fallback: T): T {
      return (persisted.has(key) ? persisted.get(key) : fallback) as T;
    },
    update(key, value) {
      if (value === undefined) {
        persisted.delete(key);
      } else {
        persisted.set(key, value);
      }
      return Promise.resolve();
    },
    keys() {
      return [...persisted.keys()];
    },
  };
  const secretValues = new Map<string, string>();
  const secrets: SecretStorageLike = {
    get: async (key) => secretValues.get(key),
    store: async (key, value) => {
      secretValues.set(key, value);
    },
    delete: async (key) => {
      secretValues.delete(key);
    },
  };
  const workspaceKey = "H:/work/repo";
  const store = createRegistrationStore(memento, secrets, workspaceKey);

  await store.add({ pid: 43001, port: 43001, ownerPid: 73001 }, "top-secret-password");

  const plaintext = JSON.stringify([...persisted.entries()]);
  assert.ok(
    !plaintext.includes("top-secret-password"),
    `普通持久存储不得出现密码明文：${plaintext}`,
  );
  assert.equal(await store.password(43001), "top-secret-password", "密码必须能通过密码存储读回");
  assert.deepEqual(await store.list(), [{ pid: 43001, port: 43001, ownerPid: 73001 }]);

  await store.remove(43001);
  assert.equal(secretValues.size, 0, "注销登记必须删除密码");
  assert.equal(persisted.size, 0, "注销登记必须删除普通存储条目");
});

test("isolates registrations per workspace and replaces a reused pid", async () => {
  const persisted = new Map<string, unknown>();
  const memento: MementoLike = {
    get<T>(key: string, fallback: T): T {
      return (persisted.has(key) ? persisted.get(key) : fallback) as T;
    },
    update(key, value) {
      if (value === undefined) {
        persisted.delete(key);
      } else {
        persisted.set(key, value);
      }
      return Promise.resolve();
    },
    keys() {
      return [...persisted.keys()];
    },
  };
  const secretValues = new Map<string, string>();
  const secrets: SecretStorageLike = {
    get: async (key) => secretValues.get(key),
    store: async (key, value) => {
      secretValues.set(key, value);
    },
    delete: async (key) => {
      secretValues.delete(key);
    },
  };
  const first = createRegistrationStore(memento, secrets, "H:/work/a");
  const second = createRegistrationStore(memento, secrets, "H:/work/b");

  await first.add({ pid: 44001, port: 44001, ownerPid: 1 }, "a-1");
  await second.add({ pid: 44001, port: 44002, ownerPid: 2 }, "b-1");

  assert.deepEqual(await first.list(), [{ pid: 44001, port: 44001, ownerPid: 1 }]);
  assert.deepEqual(await second.list(), [{ pid: 44001, port: 44002, ownerPid: 2 }]);
  assert.equal(await first.password(44001), "a-1");
  assert.equal(await second.password(44001), "b-1");

  await first.add({ pid: 44001, port: 44003, ownerPid: 3 }, "a-2");
  assert.deepEqual(await first.list(), [{ pid: 44001, port: 44003, ownerPid: 3 }], "同 pid 复用必须替换旧记录");
  assert.equal(await first.password(44001), "a-2");
});

test("treats one workspace path case-insensitively on Windows", async () => {
  const persisted = new Map<string, unknown>();
  const memento: MementoLike = {
    get<T>(key: string, fallback: T): T {
      return (persisted.has(key) ? persisted.get(key) : fallback) as T;
    },
    update(key, value) {
      if (value === undefined) {
        persisted.delete(key);
      } else {
        persisted.set(key, value);
      }
      return Promise.resolve();
    },
    keys() {
      return [...persisted.keys()];
    },
  };
  const secretValues = new Map<string, string>();
  const secrets: SecretStorageLike = {
    get: async (key) => secretValues.get(key),
    store: async (key, value) => {
      secretValues.set(key, value);
    },
    delete: async (key) => {
      secretValues.delete(key);
    },
  };
  const lower = createRegistrationStore(memento, secrets, "h:/work/Repo");
  const upper = createRegistrationStore(memento, secrets, "H:/Work/Repo");

  await lower.add({ pid: 45001, port: 45001, ownerPid: 75001 }, "case-secret");

  if (process.platform === "win32") {
    // Windows 文件系统大小写不敏感：同一文件夹的不同拼写必须看到同一条登记，
    // 否则另一个窗口崩溃留下的孤儿永远等不到清理（code-review 结论 #2）。
    assert.deepEqual(await upper.list(), [{ pid: 45001, port: 45001, ownerPid: 75001 }]);
    assert.equal(await upper.password(45001), "case-secret");
  } else {
    assert.deepEqual(await upper.list(), [], "POSIX 路径区分大小写，两个工作区互不相干");
  }
});
