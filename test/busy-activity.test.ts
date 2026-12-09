import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { ChatController } from "../src/webview/panel";
import { SessionQueues } from "../src/webview/session-queues";
import type { QueuedMessage } from "../src/webview/protocol";

/**
 * 工单 03 / ADR-0017：会话是否在跑以服务端进程内活跃表（`/api/session/active`）
 * 为唯一事实；端点不可用时才回退 `time.busy > time.idle`。这里复现 reload 卡死：
 * 旧进程留下的 busy 时间戳比 idle 新，但新进程的活跃表是空的——全量 resync
 * 必须把面板拉回空闲，随后发送直接立即发送而不是入队。
 */
const proto = ChatController.prototype as unknown as Record<string, unknown>;

const handleEvent = (
  ChatController.prototype as unknown as {
    handleEvent: (event: { type: string; data: Record<string, unknown> }) => void;
  }
).handleEvent;

const postHistory = (
  ChatController.prototype as unknown as {
    postHistory: () => Promise<void>;
  }
).postHistory;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

interface Snapshot {
  kind: "snapshot";
  busy: boolean;
}

/**
 * 真 fullResync / refreshSessionMeta / send，只把各领域刷新与发送落点 stub 掉：
 * 断言的是「busy 从哪来」与「busy 决定发送去向」这两条外部行为。
 */
function resyncController(options: {
  time: { busy?: number; idle?: number };
  active?: () => Promise<unknown>;
}) {
  const posted: Array<Record<string, unknown>> = [];
  const sentNow: Array<{ sessionID: string; text: string }> = [];
  const activeCalls: number[] = [];
  const controller = {
    sessionId: "ses_a",
    busy: true,
    sessionQueues: new SessionQueues(),
    get queue(): QueuedMessage[] {
      return controller.sessionQueues.state(controller.sessionId).items;
    },
    title: undefined as string | undefined,
    agent: undefined as string | undefined,
    model: undefined,
    isSubagentSession: false,
    parentSessionID: undefined as string | undefined,
    sessionDirectory: undefined as string | undefined,
    revertMessageID: undefined as string | undefined,
    earlierMessages: [] as unknown[],
    contextTokens: undefined,
    cacheHitRate: undefined,
    eventBranch: undefined,
    postedGit: undefined,
    busyMetaTimer: undefined as unknown as ReturnType<typeof setInterval>,
    busyMetaInFlight: false,
    busyMetaEpoch: 0,
    host: { catalog: {}, folderPath: "/ws" },
    client: () => ({
      getSession: async () => ({ data: { title: "T", time: options.time } }),
      activeSessions: async () => {
        activeCalls.push(1);
        if (!options.active) {
          throw new Error("active endpoint unavailable");
        }
        return options.active();
      },
    }),
    safeCall: async (fn: () => unknown) => {
      await fn();
    },
    post(message: Record<string, unknown>) {
      posted.push(message);
    },
    publishGit: () => {},
    broadcastState: () => {},
    refreshMessages: async () => {},
    refreshPermissions: async () => {},
    refreshForms: async () => {},
    refreshDiffs: async () => {},
    startSubagentPolling: () => {},
    resetLoadedHistory: () => {},
    postSnapshot() {
      posted.push({ kind: "snapshot", busy: controller.busy });
    },
    sendNow: async (
      text: string,
      _attachments: unknown[],
      sessionID: string,
    ) => {
      sentNow.push({ sessionID, text });
    },
    // 真实现：fullResync / 元信息重算 / 发送分流 / 忙碌期轮询。
    fullResync: proto.fullResync as () => Promise<void>,
    refreshSessionMeta: proto.refreshSessionMeta as (options?: {
      recomputeBusy?: boolean;
      silent?: boolean;
    }) => Promise<void>,
    readActiveSessionIDs: proto.readActiveSessionIDs as (
      client: unknown,
    ) => Promise<Set<string> | null>,
    startBusyMetaPolling: proto.startBusyMetaPolling as () => void,
    stopBusyMetaPolling: proto.stopBusyMetaPolling as () => void,
    pollSessionMeta: proto.pollSessionMeta as () => Promise<void>,
    send: proto.send as (text: string, attachments: unknown[]) => Promise<void>,
  };
  const snapshots = (): Snapshot[] =>
    posted.filter((message) => message.kind === "snapshot") as unknown as Snapshot[];
  return { controller, posted, sentNow, activeCalls, snapshots };
}

function send(controller: ReturnType<typeof resyncController>["controller"], text: string) {
  return (proto.send as (text: string, attachments: unknown[]) => Promise<void>).call(
    controller as unknown as ChatController,
    text,
    [],
  );
}

describe("busy follows the process-local active map (ticket 03)", () => {
  test("a stale busy timestamp with an empty active map resyncs to idle and the next send goes out immediately", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = resyncController({
      time: { busy: 9_000, idle: 8_000 },
      active: async () => ({ data: {} }),
    });
    assert.equal(h.controller.busy, true, "the stale record starts stuck");

    await (proto.fullResync as () => Promise<void>).call(
      h.controller as unknown as ChatController,
    );

    assert.equal(h.controller.busy, false);
    assert.deepEqual(h.snapshots().at(-1), { kind: "snapshot", busy: false });

    await send(h.controller, "hello after reload");

    // 空闲 → 直接开回合，不扣进队列。
    assert.deepEqual(h.sentNow, [{ sessionID: "ses_a", text: "hello after reload" }]);
    assert.deepEqual(h.controller.sessionQueues.state("ses_a").items, []);
  });

  test("an active-map hit is busy even when the timestamps say idle", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = resyncController({
      time: { busy: 1_000, idle: 2_000 },
      active: async () => ({ data: { ses_a: { type: "primary" } } }),
    });

    await (proto.fullResync as () => Promise<void>).call(
      h.controller as unknown as ChatController,
    );

    assert.equal(h.controller.busy, true);
    assert.deepEqual(h.snapshots().at(-1), { kind: "snapshot", busy: true });
    assert.ok(h.controller.busyMetaTimer, "busy starts the quiet meta poll");
  });

  test("an erroring active endpoint falls back to the timestamp comparison", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = resyncController({ time: { busy: 9_000, idle: 8_000 } });

    await (proto.fullResync as () => Promise<void>).call(
      h.controller as unknown as ChatController,
    );

    assert.equal(h.controller.busy, true, "old-server fallback keeps the old truth");
    assert.equal(h.activeCalls.length, 1);
  });

  test("an active endpoint that omits its data field also falls back", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = resyncController({
      time: { busy: 9_000, idle: 8_000 },
      active: async () => ({}),
    });

    await (proto.fullResync as () => Promise<void>).call(
      h.controller as unknown as ChatController,
    );

    assert.equal(h.controller.busy, true);
  });
});

describe("busy meta polling", () => {
  function pollController(refresh: () => Promise<void>, busy = true) {
    const posted: Array<Record<string, unknown>> = [];
    const controller = {
      sessionId: "ses_a",
      busy,
      busyMetaTimer: undefined as unknown as ReturnType<typeof setInterval>,
      busyMetaInFlight: false,
      busyMetaEpoch: 0,
      post(message: Record<string, unknown>) {
        posted.push(message);
      },
      refreshSessionMeta: refresh,
      startBusyMetaPolling: proto.startBusyMetaPolling as () => void,
      stopBusyMetaPolling: proto.stopBusyMetaPolling as () => void,
      pollSessionMeta: proto.pollSessionMeta as () => Promise<void>,
    };
    return { controller, posted };
  }

  test("ticks never stack requests (single-flight)", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const pending = deferred<void>();
    let calls = 0;
    const h = pollController(() => {
      calls += 1;
      return pending.promise;
    });

    h.controller.startBusyMetaPolling();
    t.mock.timers.tick(2_000);
    await flush();
    t.mock.timers.tick(2_000);
    await flush();
    assert.equal(calls, 1, "the in-flight poll blocks the next tick");

    pending.resolve();
    await flush();
    t.mock.timers.tick(2_000);
    await flush();
    assert.equal(calls, 2);
    h.controller.stopBusyMetaPolling();
  });

  test("a failed poll stays silent and keeps polling", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = pollController(async () => {
      throw new Error("transient failure");
    });

    h.controller.startBusyMetaPolling();
    t.mock.timers.tick(2_000);
    await flush();

    assert.deepEqual(
      h.posted.filter((message) => message.kind === "error"),
      [],
      "no error banner for a background poll",
    );
    assert.ok(h.controller.busyMetaTimer, "the poll retries on the next tick");
    h.controller.stopBusyMetaPolling();
  });

  test("a poll that learns the session is idle stops itself", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const h = pollController(async () => {
      h.controller.busy = false;
    });

    h.controller.startBusyMetaPolling();
    t.mock.timers.tick(2_000);
    await flush();

    assert.equal(h.controller.busyMetaTimer, undefined);
  });

  test("a response that lands after the turn ended cannot set busy back", async (t) => {
    // 回合结束 → stopBusyMetaPolling 已发生，但旧请求仍在飞行。它落地时
    // 若照旧应用活跃表结果，就会把 busy 置回 true 并重启 2s 定时器。
    t.mock.timers.enable({ apis: ["setInterval"] });
    const entered = deferred<void>();
    const gate = deferred<void>();
    const posted: Array<Record<string, unknown>> = [];
    const controller = {
      sessionId: "ses_a",
      busy: true,
      busyMetaTimer: undefined as unknown as ReturnType<typeof setInterval>,
      busyMetaInFlight: false,
      busyMetaEpoch: 0,
      title: undefined as string | undefined,
      agent: undefined as string | undefined,
      model: undefined,
      isSubagentSession: false,
      parentSessionID: undefined as string | undefined,
      sessionDirectory: undefined as string | undefined,
      revertMessageID: undefined as string | undefined,
      earlierMessages: [] as unknown[],
      contextTokens: undefined,
      cacheHitRate: undefined,
      client: () => ({
        getSession: async () => {
          entered.resolve();
          await gate.promise;
          // 服务端结算窗口/回退模式下会短暂报告 busy 领先。
          return { data: { title: "T", time: { busy: 9_000, idle: 8_000 } } };
        },
        activeSessions: async () => ({ data: { ses_a: { type: "primary" } } }),
      }),
      safeCall: async (fn: () => unknown) => {
        await fn();
      },
      post(message: Record<string, unknown>) {
        posted.push(message);
      },
      publishGit: () => {},
      resetLoadedHistory: () => {},
      refreshMessages: async () => {},
      readActiveSessionIDs: proto.readActiveSessionIDs as (client: unknown) => Promise<Set<string> | null>,
      refreshSessionMeta: proto.refreshSessionMeta as (options?: {
        recomputeBusy?: boolean;
        silent?: boolean;
        epoch?: number;
      }) => Promise<void>,
      startBusyMetaPolling: proto.startBusyMetaPolling as () => void,
      stopBusyMetaPolling: proto.stopBusyMetaPolling as () => void,
      pollSessionMeta: proto.pollSessionMeta as () => Promise<void>,
    };

    controller.startBusyMetaPolling();
    const polling = controller.pollSessionMeta();
    await entered.promise;
    // 回合结束：busy 归零、轮询停止，旧请求还挂着。
    controller.busy = false;
    controller.stopBusyMetaPolling();
    gate.resolve();
    await polling;

    assert.equal(controller.busy, false, "旧响应不得把已结束的回合置回在跑");
    assert.equal(controller.busyMetaTimer, undefined, "旧响应不得重启定时器");
    assert.equal(
      posted.some((message) => message.kind === "sessionMeta" && message.busy === true),
      false,
      "旧响应不得发布在跑的会话元信息",
    );
  });
});

describe("the end-of-turn path stops busy polling", () => {
  test("the displayed session's turn end clears the meta poll timer", () => {
    const controller = {
      sessionId: "ses_a",
      busy: true,
      turnFailed: false,
      busyMetaTimer: 1 as unknown as ReturnType<typeof setInterval>,
      busyMetaInFlight: false,
      runningTurns: new Set<string>(["ses_a"]),
      sessionQueues: new SessionQueues(),
      stopBusyMetaPolling: proto.stopBusyMetaPolling as () => void,
      post: () => {},
      flushDeltas: () => {},
      stopPermissionPolling: () => {},
      settleSubagents: async () => {},
      notify: () => {},
      handleTurnEndQueue: () => false,
      scheduleMessagesRefresh: () => {},
      scheduleSessionMetaRefresh: () => {},
      refreshDiffs: async () => {},
    };

    handleEvent.call(controller as unknown as ChatController, {
      type: "session.idle",
      data: { sessionID: "ses_a" },
    });

    assert.equal(controller.busyMetaTimer, undefined);
    assert.equal(controller.busy, false);
  });
});

describe("history rows use the same active-map rule", () => {
  function historyController(options: {
    busy?: boolean;
    time: { busy?: number; idle?: number };
    active: () => Promise<unknown>;
  }) {
    const posted: Array<{
      kind: string;
      groups?: Array<{ sessions: Array<{ id: string; status: string }> }>;
    }> = [];
    const controller = {
      busy: options.busy ?? false,
      sessionId: "ses_a",
      host: { folderPath: "/ws" },
      client: () => ({
        listSessions: async () => ({
          data: [
            {
              id: "ses_a",
              title: "A",
              time: { created: 1, updated: 2, ...options.time },
              outcome: "succeeded",
            },
          ],
          cursor: { previous: null, next: null },
        }),
        activeSessions: options.active,
        pendingPermissions: async () => ({ data: [] }),
      }),
      safeCall: async (fn: () => unknown) => {
        await fn();
      },
      readActiveSessionIDs: proto.readActiveSessionIDs as (
        client: unknown,
      ) => Promise<Set<string> | null>,
      post(message: unknown) {
        posted.push(message as (typeof posted)[number]);
      },
    };
    return { controller, posted };
  }

  test("an empty active map hides working even when the panel itself is busy", async () => {
    // 旧实现把 this.busy 注入活跃表（本进程显示态污染历史真值）；现在历史
    // 行只认服务端活跃表，空表即空闲。
    const h = historyController({
      busy: true,
      time: { busy: 9_000, idle: 8_000 },
      active: async () => ({ data: {} }),
    });

    await postHistory.call(h.controller as unknown as ChatController);

    assert.equal(h.posted[0]?.groups?.[0]?.sessions[0]?.status, "idle");
  });

  test("an unavailable active endpoint falls back to the timestamp for history rows", async () => {
    const h = historyController({
      time: { busy: 9_000, idle: 8_000 },
      active: async () => {
        throw new Error("endpoint missing");
      },
    });

    await postHistory.call(h.controller as unknown as ChatController);

    assert.equal(h.posted[0]?.groups?.[0]?.sessions[0]?.status, "working");
  });
});
