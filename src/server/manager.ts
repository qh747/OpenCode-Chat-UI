import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import * as net from "node:net";
import {
  isProcessAlive,
  sweepOrphanServers,
  type OrphanSweepSeams,
  type ProbeOutcome,
  type RegistrationStore,
  type ServerRegistration,
} from "./orphans";
import { resolveBinary } from "./resolve";
import { errorText } from "../util/errors";

export type ServerState = "stopped" | "starting" | "connected" | "error";

export interface ActiveServer {
  url: string;
  password: string;
  version: string;
  /** Whether the server process is owned by this window (spawned). */
  owned: boolean;
}

export interface ServerManagerOptions {
  /** Workspace directory the server should operate on. */
  directory: string;
  settings: {
    path: string;
    serverUrl: string;
  };
  logger: (line: string) => void;
  onState: (state: ServerState, detail?: string) => void;
  /** Test seam: override how the server process command is built. */
  commandSpec?: (port: number) => { command: string; args: string[] };
  spawnImpl?: typeof spawn;
  healthTimeoutMs?: number;
  /**
   * 测试缝：自有 server 的进程树终止。返回 false 表示未能确认结束，回退到
   * 既有 SIGTERM→SIGKILL 信号路径，结果按「未确认」处理。null 表示禁用
   * 进程树、强制信号路径（非 Windows 行为）。未注入时 Windows 用 taskkill。
   */
  terminateTree?: ((pid: number) => Promise<boolean>) | null;
  /** 测试缝：等待子进程退出。返回 true 表示确认已退出，false 表示超时。 */
  waitForExit?: (child: ChildProcess, timeoutMs: number) => Promise<boolean>;
  /**
   * 孤儿登记与清理接缝（工单 02）。未注入时不做登记也不清扫（外部 server
   * 本来也不参与）。生产环境由 host 传入 Memento + SecretStorage 实现。
   */
  orphanRegistry?: OrphanRegistryOptions;
}

/**
 * 孤儿登记表的注入面：登记读写，加上与 sweep 同签名的探测 / owner 探活 /
 * 按 pid 终止。能力签名复用 `OrphanSweepSeams`，不再重复声明一遍。
 */
export interface OrphanRegistryOptions
  extends Partial<Omit<OrphanSweepSeams, "terminate">> {
  store: RegistrationStore;
  /**
   * 按 pid 终止整棵进程树（签名同 sweep 的 terminate）；缺省复用
   * terminateTree，非 Windows 退化为信号。返回 false 表示未能确认结束，
   * 登记保留给下次 sweep。
   */
  terminatePid?: OrphanSweepSeams["terminate"];
  /** 单条探测超时（毫秒）。 */
  probeTimeoutMs?: number;
  /** 整轮清扫总超时（毫秒）。 */
  sweepTimeoutMs?: number;
}

const LOG_RING_LIMIT = 200;

/**
 * Ports the Fetch spec declares unsafe, so undici rejects them before opening a
 * socket with the opaque `fetch failed` / `bad port` error. Windows hands out
 * ephemeral ports from 1024 by default, which includes IRC 6665-6669 and X11
 * 6000 — a random internal-server port can land there. Keep them out of the
 * pool instead of diagnosing the resulting "all requests fail" later.
 */
const FETCH_BLOCKED_PORTS = new Set<number>([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

/** Startup failure that retrying cannot fix (e.g. the binary is opencode v1). */
class FatalStartError extends Error {}

/**
 * Owns the opencode server lifecycle for one VS Code window: either spawns a
 * private `opencode serve` (random port + random basic-auth password, killed
 * with the window) or verifies the user-configured external server.
 */
export class ServerManager {
  private child: ChildProcess | undefined;
  private server: ActiveServer | undefined;
  /** 本窗口自管 server 的登记；dispose 正常终止后注销。 */
  private registration: ServerRegistration | undefined;
  private disposed = false;
  private readonly logRing: string[] = [];
  private state: ServerState = "stopped";

  constructor(private readonly options: ServerManagerOptions) {}

  get active(): ActiveServer | undefined {
    return this.server;
  }

  private setState(state: ServerState, detail?: string): void {
    this.state = state;
    this.options.onState(state, detail);
  }

  private log(line: string): void {
    const stamped = `${new Date().toISOString()} ${line}`;
    this.logRing.push(stamped);
    if (this.logRing.length > LOG_RING_LIMIT) {
      this.logRing.shift();
    }
    this.options.logger(stamped);
  }

  logTail(lines = 30): string {
    return this.logRing.slice(-lines).join("\n");
  }

  get currentState(): ServerState {
    return this.state;
  }

  async start(): Promise<ActiveServer> {
    if (this.disposed) {
      throw new Error("ServerManager already disposed");
    }
    if (this.server) {
      return this.server;
    }
    const { serverUrl } = this.options.settings;
    if (serverUrl.trim()) {
      return this.connectExternal(serverUrl.trim());
    }
    return this.spawnInternal();
  }

  private async connectExternal(url: string): Promise<ActiveServer> {
    this.setState("starting");
    let port: number;
    try {
      const parsed = new URL(url);
      port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    } catch (error) {
      const detail = `invalid opencode.serverUrl: ${errorText(error)}`;
      this.log(detail);
      this.setState("error", detail);
      throw new Error(detail);
    }
    if (isFetchBlockedPort(port)) {
      const detail =
        `port ${port} is blocked by Node's Fetch implementation; ` +
        `use a different port in "opencode.serverUrl".`;
      this.log(detail);
      this.setState("error", detail);
      throw new Error(detail);
    }
    const auth = `Basic ${Buffer.from("opencode:").toString("base64")}`;
    const infoUrl = `${url.replace(/\/+$/, "")}/api/info`;
    try {
      const response = await fetch(infoUrl, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${infoUrl}`);
      }
      const info = (await response.json()) as { version?: string };
      this.server = { url: infoUrl.replace(/\/api\/info$/, ""), password: "", version: info.version ?? "unknown", owned: false };
      this.log(`connected to external server ${this.server.url} (v${this.server.version})`);
      this.setState("connected");
      return this.server;
    } catch (error) {
      const detail = `failed to reach opencode server at ${url}: ${errorText(error)}`;
      this.log(detail);
      this.setState("error", detail);
      throw new Error(detail);
    }
  }

  private async spawnInternal(): Promise<ActiveServer> {
    // 先清扫上次激活遗留的孤儿，再 spawn（外部 server 不会走到这里）。
    await this.sweepOrphans();
    const resolved = await resolveBinary(this.options.settings.path, (line) => this.log(line));
    if (!resolved) {
      const detail =
        "opencode CLI not found. Install it (https://opencode.ai/docs) or set \"opencode.path\".";
      this.log(detail);
      this.setState("error", detail);
      throw new Error(detail);
    }
    this.log(`using opencode binary: ${resolved.path} (${resolved.source})`);
    this.setState("starting");

    let lastError = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.disposed) {
        throw new Error("disposed");
      }
      const port = await pickFreePort();
      const password = randomBytes(24).toString("base64url");
      const spec =
        this.options.commandSpec?.(port) ??
        {
          command: resolved.path,
          args: ["serve", "--port", String(port), "--hostname", "127.0.0.1"],
        };
      this.log(`spawn attempt ${attempt + 1}: ${spec.command} ${spec.args.join(" ")}`);
      // Strip Electron/Node runtime pollution the VS Code host injects —
      // child processes must start from a clean runtime environment.
      const {
        ELECTRON_RUN_AS_NODE: _e,
        NODE_OPTIONS: _n,
        ELECTRON_NO_ATTACH_CONSOLE: _c,
        ELECTRON_FIRST_LOAD: _f,
        ...cleanEnv
      } = process.env;
      const env: NodeJS.ProcessEnv = {
        ...cleanEnv,
        OPENCODE_PASSWORD: password,
        OPENCODE_SERVER_PASSWORD: password,
      };
      const spawnImpl = this.options.spawnImpl ?? spawn;
      // Node ≥20.12 refuses to spawn .cmd/.bat without a shell (CVE-2024-27980).
      const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(spec.command);
      this.child = spawnImpl(spec.command, spec.args, {
        cwd: this.options.directory,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: needsShell,
      });
      this.child.stdout?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
      this.child.stderr?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
      const exitInfo = this.watchExit();
      let started: string | undefined;
      try {
        started = await this.waitHealthy(port, password);
      } catch (error) {
        if (error instanceof FatalStartError) {
          // Retrying cannot fix a wrong major version — fail fast and clean up.
          await this.killChild();
          this.log(`fatal: ${error.message}`);
          this.setState("error", error.message);
          throw error;
        }
        started = undefined;
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (started) {
        this.server = { url: `http://127.0.0.1:${port}`, password, version: started, owned: true };
        await this.registerOwnServer(port, password);
        this.setState("connected");
        return this.server;
      }
      if (!lastError) {
        lastError = exitInfo.reason ?? `server did not become healthy on port ${port}`;
      }
      this.log(`attempt ${attempt + 1} failed: ${lastError}`);
      await this.killChild();
    }
    const detail = `could not start opencode server: ${lastError}. Run "OpenCode: Show Logs" for details.`;
    this.setState("error", detail);
    throw new Error(detail);
  }

  private exitHandler: ((reason: string) => void) | undefined;

  /** Resolves with the exit reason if the child dies during startup wait. */
  private watchExit(): { get reason(): string | undefined } {
    const child = this.child;
    if (!child) {
      return { get reason() { return undefined; } };
    }
    let reason: string | undefined;
    const onExit = (code: number | null, signal: string | null) => {
      reason = `process exited (code=${code ?? "null"} signal=${signal ?? "null"})`;
      this.exitHandler?.(reason);
    };
    const onError = (error: Error) => {
      reason = `spawn failed: ${error.message}`;
      this.exitHandler?.(reason);
    };
    child.once("exit", onExit);
    child.once("error", onError);
    return {
      get reason() {
        return reason;
      },
    };
  }

  private async waitHealthy(port: number, password: string): Promise<string | undefined> {
    const timeoutMs = this.options.healthTimeoutMs ?? 30_000;
    const auth = basicAuth(password);
    const deadline = Date.now() + timeoutMs;
    let exitReason: string | undefined;
    this.exitHandler = (reason) => { exitReason = reason; };
    while (Date.now() < deadline) {
      if (this.disposed) {
        throw new Error("disposed");
      }
      if (exitReason) {
        this.exitHandler = undefined;
        throw new Error(`opencode serve exited during startup: ${exitReason}`);
      }
      // node:http instead of fetch: VS Code may configure a global proxy
      // dispatcher for fetch, which cannot reach our loopback server.
      try {
        const result = await probeServerInfo(port, password, 1_500);
        if (result.status === 200) {
          const info = JSON.parse(result.body) as { version?: string };
          this.exitHandler = undefined;
          return info.version ?? "unknown";
        }
      } catch {
        // not up yet; keep polling
      }
      // No /api/info? Maybe an opencode v1 server (health at /global/health).
      try {
        const legacy = await httpGetJson(`http://127.0.0.1:${port}/global/health`, auth, 1_500);
        if (legacy.status === 200) {
          const info = JSON.parse(legacy.body) as { healthy?: boolean; version?: string };
          const major = Number.parseInt(info.version ?? "", 10);
          this.exitHandler = undefined;
          if (major === 1) {
            throw new FatalStartError(
              `opencode v1 server detected (v${info.version}). This extension requires opencode v2 — run \`opencode upgrade\` (or reinstall from https://opencode.ai/docs) and reload the window.`,
            );
          }
          return info.version ?? "unknown";
        }
      } catch (error) {
        if (error instanceof FatalStartError) {
          throw error;
        }
        // still not up; keep polling
      }
      await delay(250);
    }
    this.exitHandler = undefined;
    return undefined;
  }

  async restart(): Promise<ActiveServer> {
    await this.dispose();
    return this.start();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.server = undefined;
    const terminated = await this.killChild();
    await this.releaseRegistration(terminated);
    this.setState("stopped");
  }

  /**
   * 清扫上次激活遗留的孤儿 server（工单 02）：不可达丢弃；另一个窗口的
   * server 保留；owner 已死的可达孤儿终止整棵进程树后丢弃。失败不阻断启动。
   */
  private async sweepOrphans(): Promise<void> {
    const options = this.options.orphanRegistry;
    if (!options) {
      return;
    }
    try {
      const report = await sweepOrphanServers(
        options.store,
        {
          probe: options.probe ?? ((port, password) => this.probeRegisteredServer(port, password)),
          isOwnerAlive: options.isOwnerAlive ?? isProcessAlive,
          terminate: options.terminatePid ?? this.orphanTerminator(),
        },
        { probeTimeoutMs: options.probeTimeoutMs, totalTimeoutMs: options.sweepTimeoutMs },
        (line) => this.log(line),
      );
      if (report.dropped + report.terminated + report.kept > 0) {
        this.log(
          `orphan sweep: terminated ${report.terminated}, dropped ${report.dropped}, kept ${report.kept}`,
        );
      }
    } catch (error) {
      this.log(`orphan sweep failed: ${errorText(error)}`);
    }
  }

  /**
   * 探测登记过的 server。只有端口明确拒连才算不可达；超时、鉴权失败
   * （密码缺失/不匹配）、以及 200 但响应体不是 opencode info（pid 复用后
   * 端口被别的进程抢占）都无法确认身份，必须返回 unknown 让登记留到下次。
   */
  private async probeRegisteredServer(port: number, password: string): Promise<ProbeOutcome> {
    const timeoutMs = this.options.orphanRegistry?.probeTimeoutMs ?? 500;
    try {
      const { status, body } = await probeServerInfo(port, password, timeoutMs);
      if (status === 200) {
        return isOpencodeInfo(body) ? "reachable" : "unknown";
      }
      // 401/403：server 还在，但密码缺失或不匹配，不能当成“端口上没人”。
      return status === 401 || status === 403 ? "unknown" : "unreachable";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ECONNREFUSED" || code === "EHOSTUNREACH" ? "unreachable" : "unknown";
    }
  }

  /** 清扫用的按 pid 终止：优先复用 01 的进程树机制，非 Windows 退化为信号。 */
  private orphanTerminator(): (pid: number) => Promise<boolean> {
    const tree = this.treeTerminator();
    return (pid) =>
      terminateAndConfirm(pid, tree, {
        waitForExit: () => waitForPidExit(pid, ORPHAN_KILL_GRACE_MS),
      });
  }

  /** 进程树终止器：null 显式禁用（信号路径），未注入时 Windows 用 taskkill。 */
  private treeTerminator(): ((pid: number) => Promise<boolean>) | undefined {
    const override = this.options.terminateTree;
    if (override === null) {
      return undefined;
    }
    return override ?? (process.platform === "win32" ? terminateProcessTree : undefined);
  }

  /** spawn 成功后登记自管 server；登记失败只记日志，不影响已可用的 server。 */
  private async registerOwnServer(port: number, password: string): Promise<void> {
    const store = this.options.orphanRegistry?.store;
    const pid = this.child?.pid;
    if (!store || pid === undefined) {
      return;
    }
    const entry: ServerRegistration = { pid, port, ownerPid: process.pid };
    try {
      await store.add(entry, password);
      this.registration = entry;
      this.log(`registered owned server pid ${pid} on port ${port}`);
    } catch (error) {
      this.log(`failed to register owned server pid ${pid}: ${errorText(error)}`);
    }
  }

  /**
   * 注销本窗口的登记。只有确认进程已结束时才清；终止失败（或无法确认整棵
   * 进程树已死）时保留记录与密码，交给下次激活的 sweep 清理。
   */
  private async releaseRegistration(terminated: boolean): Promise<void> {
    const entry = this.registration;
    const store = this.options.orphanRegistry?.store;
    this.registration = undefined;
    if (!entry || !store) {
      return;
    }
    if (!terminated) {
      this.log(
        `server pid ${entry.pid} termination unconfirmed; keeping orphan registration for next sweep`,
      );
      return;
    }
    try {
      await store.remove(entry.pid);
      this.log(`cleared orphan registration for pid ${entry.pid}`);
    } catch (error) {
      this.log(`failed to clear orphan registration for pid ${entry.pid}: ${errorText(error)}`);
    }
  }

  /**
   * 终止自管进程；返回 true 表示已确认整棵进程树结束，false 表示未确认
   * （调用方需保留登记给下次 sweep）。
   *
   * - 进程树实现报告失败（taskkill 拒绝访问等）：信号兜底仍尽力执行，但结果
   *   按未确认处理——父进程退出不代表 shim 拉起的子树也消失了；
   * - 只有信号路径（非 Windows）：SIGTERM 后必须观测到 exit 才算确认，
   *   超时未退出再 SIGKILL，仍观测不到就返回 false。
   */
  private async killChild(): Promise<boolean> {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return true;
    }
    const awaitExit =
      this.options.waitForExit ?? ((target, timeoutMs) => waitForExit(target, timeoutMs));
    const pid = child.pid;
    if (pid === undefined) {
      // spawn 失败时没有 pid：只能按子进程对象尽力收尾。
      try {
        child.kill("SIGTERM");
      } catch {
        // already gone
      }
      return awaitExit(child, 3_000);
    }
    return terminateAndConfirm(pid, this.treeTerminator(), {
      waitForExit: () => awaitExit(child, 3_000),
      signal: (signal) => {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      },
    });
  }
}

/** 进程树终止确认后，按 pid 信号路径的等待预算。 */
const ORPHAN_KILL_GRACE_MS = 1_000;

interface TerminationSeams {
  /** 观测进程是否已结束；返回 false 表示超时/无法确认。 */
  waitForExit: () => Promise<boolean>;
  /** 发送信号；缺省对 pid 调 process.kill。 */
  signal?: (signal: NodeJS.Signals) => void;
}

/**
 * 进程树终止 + 信号兜底的共享助手，`killChild` 与 `orphanTerminator` 共用。
 * 返回是否已确认进程（树）结束：
 * - 树实现成功：仍需观测到退出才算确认；
 * - 树实现失败/未配置：SIGTERM → 等一轮 → SIGKILL → 再等一轮；树实现
 *   明确失败时始终返回 false（可能只终止了父进程，子树仍在跑）。
 */
async function terminateAndConfirm(
  pid: number,
  tree: ((pid: number) => Promise<boolean>) | undefined,
  seams: TerminationSeams,
): Promise<boolean> {
  const signal =
    seams.signal ??
    ((name: NodeJS.Signals) => {
      try {
        process.kill(pid, name);
      } catch {
        // 进程已不存在
      }
    });
  if (tree) {
    let treeKilled = false;
    try {
      treeKilled = await tree(pid);
    } catch {
      treeKilled = false;
    }
    if (treeKilled) {
      return seams.waitForExit();
    }
    signal("SIGTERM");
    if (!(await seams.waitForExit())) {
      signal("SIGKILL");
      await seams.waitForExit();
    }
    return false;
  }
  signal("SIGTERM");
  if (await seams.waitForExit()) {
    return true;
  }
  signal("SIGKILL");
  return seams.waitForExit();
}

/**
 * Windows 上用 taskkill 终止整棵进程树：shell 启动的 shim 会拉起真实
 * server 子进程，只杀父进程会留下孤儿。返回 taskkill 是否成功。
 */
export function terminateProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.once("error", () => resolve(false));
    killer.once("exit", (code) => resolve(code === 0));
  });
}

/** 既有行为：SIGTERM，3 秒未退出再 SIGKILL；返回是否观测到子进程退出。 */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** 按 pid 轮询进程是否已消失（无子进程句柄可等时用于确认终止）。 */
async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await delay(50);
  }
  return !isProcessAlive(pid);
}

/** opencode server 的 Basic auth 头（用户名固定为 opencode）。 */
function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
}

/**
 * loopback server 的 `/api/info` 探测（Basic auth）。健康检查与孤儿探测
 * 共用同一请求形状，只有超时与失败处理不同。
 */
function probeServerInfo(
  port: number,
  password: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return httpGetJson(`http://127.0.0.1:${port}/api/info`, basicAuth(password), timeoutMs);
}

/** opencode info 的身份标记：带非空字符串 version 的 JSON；其他 200 不算。 */
function isOpencodeInfo(body: string): boolean {
  try {
    const info = JSON.parse(body) as { version?: unknown };
    return typeof info.version === "string" && info.version.trim().length > 0;
  } catch {
    return false;
  }
}

/** Ask the OS for an ephemeral port. */
function pickOsPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Loop until the OS hands out a port the Fetch stack accepts. `allocate` is a
 * test seam; production callers omit it.
 */
export async function pickFreePort(
  allocate: () => Promise<number> = pickOsPort,
): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await allocate();
    if (!isFetchBlockedPort(port)) {
      return port;
    }
  }
  throw new Error("could not find a port that Node's fetch will connect to");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Plain loopback HTTP GET that bypasses any global fetch proxy dispatcher. */
function httpGetJson(
  url: string,
  auth: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { headers: { Authorization: auth }, timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("health check timeout")));
    req.on("error", reject);
    req.end();
  });
}
