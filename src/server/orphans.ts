/**
 * 自管 server 的孤儿登记与清理（工单 02）。
 *
 * 本模块只负责"持久化登记表"与"按探测结果清扫"两件事，不碰进程生命周期，
 * 便于单测注入 fake 登记表 / 探测 / 终止。密码本体不进普通持久存储，只进
 * SecretStorage（或等价的注入实现），登记表里只留 pid / port / ownerPid。
 */

/** 一条自管 server 的归属登记；密码本体存放在密码存储里。 */
export interface ServerRegistration {
  /** 自管 server 的进程 pid（Windows shim 场景下是 shell 的 pid，终止时按树处理）。 */
  pid: number;
  /** server 监听的 loopback 端口。 */
  port: number;
  /** 拉起它的扩展宿主 pid；用来区分"另一个窗口的 server"与"已被强杀的孤儿"。 */
  ownerPid: number;
}

/**
 * 登记表 + 密码存储的抽象。实现可以是 VS Code 的 Memento/SecretStorage，
 * 也可以是测试里的内存版。所有方法都按"当前工作区"隔离，调用方不需要拼键。
 */
export interface RegistrationStore {
  list(): Promise<ServerRegistration[]>;
  /** 写入登记并保存密码；同 pid 覆盖旧记录（登记表不会按窗口数无限增长）。 */
  add(entry: ServerRegistration, password: string): Promise<void>;
  /** 注销登记并清除密码。 */
  remove(pid: number): Promise<void>;
  /** 读取登记对应的密码；密码缺失时为 undefined。 */
  password(pid: number): Promise<string | undefined>;
}

/** 持久存储里登记条目的键前缀（每个 pid 一条，避免多窗口互相覆盖）。 */
const ENTRY_PREFIX = "opencode.orphanServer:";
/** 密码存储里的键前缀。 */
const SECRET_PREFIX = "opencode.orphanServerPassword:";

/** 与 vscode.Memento 的行为面一致（结构类型，避免本模块依赖 vscode）。 */
export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: ServerRegistration | undefined): PromiseLike<void>;
  keys(): readonly string[];
}

/** 与 vscode.SecretStorage 的行为面一致（结构类型）。 */
export interface SecretStorageLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/**
 * 基于 Memento + SecretStorage 的登记表：每个 pid 一条记录，键里带工作区标识，
 * 所以同一工作区的多个窗口各写各的键，不会互相覆盖丢失登记。
 */
export function createRegistrationStore(
  memento: MementoLike,
  secrets: SecretStorageLike,
  workspaceKey: string,
): RegistrationStore {
  const entryKey = (pid: number) => `${ENTRY_PREFIX}${workspaceKey}:${pid}`;
  const secretKey = (pid: number) => `${SECRET_PREFIX}${workspaceKey}:${pid}`;
  const prefix = `${ENTRY_PREFIX}${workspaceKey}:`;

  return {
    async list() {
      return memento
        .keys()
        .filter((key) => key.startsWith(prefix))
        .map((key) => memento.get<ServerRegistration | undefined>(key, undefined))
        .filter((entry): entry is ServerRegistration => isRegistration(entry));
    },
    async add(entry, password) {
      // 先落密码再落登记：登记存在即密码可读，探测不会因为顺序看到半条记录。
      await secrets.store(secretKey(entry.pid), password);
      await memento.update(entryKey(entry.pid), entry);
    },
    async remove(pid) {
      await memento.update(entryKey(pid), undefined);
      await secrets.delete(secretKey(pid));
    },
    async password(pid) {
      return secrets.get(secretKey(pid));
    },
  };
}

function isRegistration(value: unknown): value is ServerRegistration {
  if (!value || typeof value !== "object") {
    return false;
  }
  const entry = value as Partial<ServerRegistration>;
  return (
    typeof entry.pid === "number" &&
    typeof entry.port === "number" &&
    typeof entry.ownerPid === "number"
  );
}

/** 清扫时用到的外部能力；生产环境接真实探测/进程查询/进程树终止。 */
export interface OrphanSweepSeams {
  /** 端口上是否有仍能应答的 opencode server（带登记密码鉴权）。 */
  probe(port: number, password: string): Promise<boolean>;
  /** ownerPid（拉起 server 的扩展宿主）是否仍活着。 */
  isOwnerAlive(pid: number): boolean;
  /** 终止整棵进程树；返回 false 表示未能确认结束。 */
  terminate(pid: number): Promise<boolean>;
}

/** 探测的时间预算：单条与总量都设上限，激活不被残留登记拖慢。 */
export interface OrphanSweepLimits {
  probeTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface OrphanSweepReport {
  /** 不可达（或探测超时）而丢弃的登记数。 */
  dropped: number;
  /** owner 已死、终止后丢弃的登记数。 */
  terminated: number;
  /** 保留的登记数（另一个窗口的 server / 终止失败 / 预算耗尽）。 */
  kept: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 500;
const DEFAULT_TOTAL_TIMEOUT_MS = 2_000;

/**
 * 逐条探测旧登记：
 * - 不可达 → 丢弃记录并清密码（进程已不在，pid 可能已被系统复用，不能拿来杀）；
 * - 可达且 owner 仍活着 → 另一个窗口的 server，保留；
 * - 可达且 owner 已死 → 终止整棵进程树并丢弃；
 * - 终止失败或探测预算耗尽 → 保留，交给下次 sweep。
 *
 * 任何一步异常都不阻断启动：清扫是尽力而为。
 */
export async function sweepOrphanServers(
  store: RegistrationStore,
  seams: OrphanSweepSeams,
  limits: OrphanSweepLimits = {},
  log: (line: string) => void = () => {},
): Promise<OrphanSweepReport> {
  const report: OrphanSweepReport = { dropped: 0, terminated: 0, kept: 0 };
  const probeTimeoutMs = limits.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const deadline = Date.now() + (limits.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);

  let entries: ServerRegistration[];
  try {
    entries = await store.list();
  } catch (error) {
    log(`orphan sweep skipped: cannot read registrations (${describe(error)})`);
    return report;
  }

  for (const entry of entries) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // 预算用尽：不下判断也不动手，留到下次激活。
      report.kept += 1;
      log(`orphan sweep budget exhausted; keeping registration for pid ${entry.pid}`);
      continue;
    }
    const password = (await safePassword(store, entry.pid)) ?? "";
    const budget = Math.min(probeTimeoutMs, remaining);
    const reachable = await withTimeout(seams.probe(entry.port, password), budget);
    if (!reachable) {
      await safeRemove(store, entry.pid, log);
      report.dropped += 1;
      log(`orphan registration for pid ${entry.pid} (port ${entry.port}) is unreachable; dropped`);
      continue;
    }
    if (seams.isOwnerAlive(entry.ownerPid)) {
      report.kept += 1;
      log(
        `orphan registration for pid ${entry.pid} (port ${entry.port}) belongs to live window ${entry.ownerPid}; kept`,
      );
      continue;
    }
    let terminated = false;
    try {
      terminated = await seams.terminate(entry.pid);
    } catch (error) {
      log(`failed to terminate orphan server pid ${entry.pid}: ${describe(error)}`);
      terminated = false;
    }
    if (!terminated) {
      report.kept += 1;
      log(`orphan server pid ${entry.pid} was not confirmed terminated; keeping registration`);
      continue;
    }
    await safeRemove(store, entry.pid, log);
    report.terminated += 1;
    log(`terminated orphan server pid ${entry.pid} (port ${entry.port})`);
  }
  return report;
}

/** `process.kill(pid, 0)` 探活；EPERM 表示进程存在但无权限，同样算活着。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function safePassword(
  store: RegistrationStore,
  pid: number,
): Promise<string | undefined> {
  try {
    return await store.password(pid);
  } catch {
    return undefined;
  }
}

async function safeRemove(
  store: RegistrationStore,
  pid: number,
  log: (line: string) => void,
): Promise<void> {
  try {
    await store.remove(pid);
  } catch (error) {
    log(`failed to drop orphan registration for pid ${pid}: ${describe(error)}`);
  }
}

/** 探测超时视为"不可达"：超时后不再等待，本轮回合直接下判断。 */
async function withTimeout(probe: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
