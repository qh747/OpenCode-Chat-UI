import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { ChatController } from "../src/webview/panel";

/**
 * `refreshSessionMeta` no longer derives busy on its own: only authoritative
 * paths (full resync, opening a session, a changed revert point) ask for a
 * recompute, and they take the server's process-local active map as the only
 * truth. The end-of-turn refresh exists for token/cost readouts — recomputing
 * busy there could flip it back to true inside the server's settlement window
 * (ticket 03 / ADR-0017). The durable `time.busy`/`time.idle` comparison is
 * only the fallback for servers whose active endpoint is unavailable.
 */
const refreshSessionMeta = (
  ChatController.prototype as unknown as {
    refreshSessionMeta: (options?: { recomputeBusy?: boolean }) => Promise<void>;
  }
).refreshSessionMeta;

const readActiveSessionIDs = (
  ChatController.prototype as unknown as {
    readActiveSessionIDs: (client: unknown) => Promise<Set<string> | null>;
  }
).readActiveSessionIDs;

interface SessionData {
  title: string;
  agent?: string;
  model?: unknown;
  parentID?: string;
  revert?: { messageID?: string };
  time: { busy?: number; idle?: number; created?: number; updated?: number };
  cost?: number;
}

interface PostedMeta {
  kind: string;
  busy?: boolean;
  parentSessionID?: string;
}

interface MetaOptions {
  busy?: boolean;
  /** undefined = the fake server has no active endpoint at all. */
  active?: () => Promise<unknown>;
}

function metaController(sessionID: string, data: SessionData, options: MetaOptions = {}) {
  const posted: PostedMeta[] = [];
  let activeCalls = 0;
  let pollsStarted = 0;
  let pollsStopped = 0;
  const controller = {
    sessionId: sessionID,
    title: undefined as string | undefined,
    agent: undefined as string | undefined,
    model: undefined,
    isSubagentSession: false,
    parentSessionID: undefined as string | undefined,
    revertMessageID: undefined,
    earlierMessages: [],
    busy: options.busy ?? false,
    contextTokens: undefined,
    cacheHitRate: undefined,
    posted,
    activeCalls: () => activeCalls,
    pollsStarted: () => pollsStarted,
    pollsStopped: () => pollsStopped,
    client: () => ({
      getSession: async (_id: string) => ({ data }),
      activeSessions: async () => {
        activeCalls += 1;
        if (!options.active) {
          throw new Error("active endpoint missing");
        }
        return options.active();
      },
    }),
    safeCall: async (fn: () => unknown) => {
      await fn();
    },
    readActiveSessionIDs,
    startBusyMetaPolling: () => {
      pollsStarted += 1;
    },
    stopBusyMetaPolling: () => {
      pollsStopped += 1;
    },
    post(message: PostedMeta) {
      posted.push(message);
    },
  };
  return controller;
}

function run(
  controller: ReturnType<typeof metaController>,
  options?: { recomputeBusy?: boolean },
): Promise<void> {
  return refreshSessionMeta.call(controller as unknown as ChatController, options);
}

describe("session meta busy predicate", () => {
  test("an unavailable active endpoint falls back to a newer busy timestamp", async () => {
    // A finished turn left idle=2000 behind; the new turn set busy=3000.
    const controller = metaController(
      "ses_a",
      { title: "T", time: { busy: 3000, idle: 2000 } },
      { busy: false },
    );

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, true);
    assert.equal(
      controller.posted.some((message) => message.kind === "sessionMeta" && message.busy === true),
      true,
    );
  });

  test("a missing active endpoint field also falls back to the timestamps", async () => {
    const controller = metaController(
      "ses_a",
      { title: "T", time: { busy: 3000, idle: 2000 } },
      { active: async () => ({}) },
    );

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, true);
  });

  test("a stale idle timestamp means idle, not running", async () => {
    // The formula this replaces treated `!time.idle` as "not busy", which is
    // false forever for any session that has ever completed a turn.
    const controller = metaController("ses_a", {
      title: "T",
      time: { busy: 1000, idle: 2000 },
    });

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, false);
    assert.equal(
      controller.posted.some((message) => message.kind === "sessionMeta" && message.busy === false),
      true,
    );
  });

  test("a session that never ran is idle", async () => {
    const controller = metaController("ses_a", { title: "T", time: {} });

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, false);
  });

  test("the active map alone decides when it is available", async () => {
    // 时间戳说空闲，但服务端进程内活跃表包含该会话：在跑（工单 03）。
    const controller = metaController(
      "ses_a",
      { title: "T", time: { busy: 1000, idle: 2000 } },
      { active: async () => ({ data: { ses_a: { type: "primary" } } }) },
    );

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, true);
  });

  test("an available but empty active map wins over a running timestamp", async () => {
    // reload 复现：旧进程留下的 time.busy > time.idle，新进程活跃表为空。
    const controller = metaController(
      "ses_a",
      { title: "T", time: { busy: 3000, idle: 2000 } },
      { busy: true, active: async () => ({ data: {} }) },
    );

    await run(controller, { recomputeBusy: true });

    assert.equal(controller.busy, false);
  });

  test("an end-of-turn meta refresh leaves busy untouched even when the timestamp says running", async () => {
    // 结算窗口：回合结束时服务器可能短暂保留 busy > idle。token/费用刷新
    // 不得把刚置回的 false 又翻成 true（工单 03）。
    const controller = metaController(
      "ses_a",
      { title: "T", time: { busy: 3000, idle: 2000 } },
      { busy: false },
    );

    await run(controller);

    assert.equal(controller.busy, false);
    assert.equal(controller.activeCalls(), 0, "the end-of-turn refresh does not touch the active map");
    assert.equal(
      controller.posted.some((message) => message.kind === "sessionMeta" && message.busy === true),
      false,
    );
  });
});

describe("session meta ships the parent id (subagent-nav)", () => {
  test("a child session posts its parent id for the back button", async () => {
    const controller = metaController("ses_c", { title: "C", parentID: "ses_p", time: {} });

    await run(controller);

    const meta = controller.posted.find((message) => message.kind === "sessionMeta");
    assert.equal(meta?.parentSessionID, "ses_p");
  });

  test("a root session posts no parent id", async () => {
    const controller = metaController("ses_r", { title: "R", time: {} });

    await run(controller);

    const meta = controller.posted.find((message) => message.kind === "sessionMeta");
    assert.equal(meta?.parentSessionID, undefined);
  });
});
