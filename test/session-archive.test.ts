// 会话归档（spec Track 2）：归档是服务端事实（PATCH archived:true），当前
// 会话归档后落点为"尚未创建会话的空态"——拆除语义与删除当前会话共用一套。
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { ChatController } from "../src/webview/panel";
import { SessionQueues } from "../src/webview/session-queues";
import { SessionDismissed } from "../src/webview/session-dismissed";
import type { HostToWeb } from "../src/webview/protocol";
import type {
  FileDiffInfo,
  FormInfo,
  MessageInfo,
  PermissionRequest,
} from "../src/opencode/types";
import type { SubagentJob } from "../src/util/subagents";
import type { OpencodeClient } from "../src/opencode/client";
import { t } from "../src/util/i18n";
import { window } from "./vscode-stub";

const method = <T,>(name: string): T =>
  (ChatController.prototype as unknown as Record<string, T>)[name] as T;

const user = (id: string, created: number): MessageInfo => ({
  type: "user",
  id,
  time: { created },
  text: id,
});

const permission = (sessionID: string): PermissionRequest => ({
  id: `perm-${sessionID}`,
  sessionID,
  action: "bash",
  resources: [],
});

const form = (sessionID: string): FormInfo => ({
  id: `form-${sessionID}`,
  sessionID,
  title: "q",
  fields: [],
});

const diff: FileDiffInfo = {
  file: "a.ts",
  patch: "@@",
  additions: 1,
  deletions: 0,
  status: "modified",
};

const subagent: SubagentJob = {
  id: "job-1",
  childSessionID: "ses_child",
  agent: "General",
  description: "work",
  started: 1,
  status: "running",
};

interface RecordedSnapshot {
  sessionId: string | undefined;
  title: string | undefined;
  messages: MessageInfo[];
  pending: PermissionRequest[];
  forms: FormInfo[];
  diffs: FileDiffInfo[];
  subagents: SubagentJob[];
  busy: boolean;
  queue: unknown[];
}

/** 断言所需的宿主字段读视图——fake 对象在运行时确有这些字段。 */
interface HostStateView {
  sessionId: string | undefined;
  title: string | undefined;
  messages: MessageInfo[];
  earlierMessages: MessageInfo[];
  pending: PermissionRequest[];
  forms: FormInfo[];
  diffs: FileDiffInfo[];
  subagents: SubagentJob[];
  busy: boolean;
  turnCache: unknown;
  revertMessageID: string | undefined;
  contextTokens: number | undefined;
  cacheHitRate: number | undefined;
  sessionQueues: SessionQueues;
  sessionDismissed: SessionDismissed;
}

interface ArchiveCall {
  id: string;
  body: { title?: string | null; archived?: boolean };
}

function host(options: {
  sessionId?: string;
  client?: Partial<OpencodeClient>;
}) {
  const posted: HostToWeb[] = [];
  const snapshots: RecordedSnapshot[] = [];
  const archiveCalls: ArchiveCall[] = [];
  const storageUpdates: Array<{ key: string; value: unknown }> = [];
  const client = {
    patchSession: async (id: string, body: ArchiveCall["body"]) => {
      archiveCalls.push({ id, body });
      return { data: { id } };
    },
    ...options.client,
  } as unknown as OpencodeClient;

  const c = {
    sessionId: options.sessionId ?? "ses_a",
    isSubagentSession: false,
    parentSessionID: undefined,
    busy: true,
    title: "旧会话",
    agent: "build",
    model: undefined,
    messages: [user("u1", 100)],
    earlierMessages: [user("u0", 50)],
    earlierCursor: "c-old",
    hasEarlier: true,
    loadingEarlier: false,
    historyEpoch: 0,
    pending: [permission("ses_a")],
    forms: [form("ses_a")],
    diffs: [diff],
    subagents: [subagent],
    turnCache: { sessionID: "ses_a", messages: [], at: 0 },
    turnFailed: true,
    revertMessageID: "u1",
    contextTokens: 42,
    cacheHitRate: 0.5,
    sessionDirectory: "H:\\ws\\moved",
    worktree: undefined,
    dismissed: new Map<string, string>([["1", "2"]]),
    sessionQueues: new SessionQueues(),
    sessionDismissed: new SessionDismissed(),
    liveContent: new Map<string, unknown>([["m1", []]]),
    liveStreams: new Map<string, unknown>([["m1", {}]]),
    pendingDeltas: [] as unknown[],
    deltaTimer: undefined,
    permissionTimer: undefined,
    subagentTimer: undefined,
    host: { folderPath: "H:\\ws" },
    folder: { uri: { fsPath: "H:\\ws" } },
    context: {
      workspaceState: {
        update: async (key: string, value: unknown) => {
          storageUpdates.push({ key, value });
        },
      },
    },
    storageKey: () => "test-key",
    client: () => client,
    post: (message: HostToWeb) => {
      posted.push(message);
    },
    discardSnapshot: () => {},
  } as Record<string, unknown>;

  // 真方法绑定：被测行为全部走真实实现，桩只补外围接缝。
  Object.assign(c, {
    dropQueueState: method<(id: string | undefined) => void>("dropQueueState").bind(c),
    dropSessionState: method<(id: string | undefined) => void>("dropSessionState").bind(c),
    resetLoadedHistory: method<() => void>("resetLoadedHistory").bind(c),
    loadedTranscript: method<() => MessageInfo[]>("loadedTranscript").bind(c),
    renderableTranscript: method<() => MessageInfo[]>("renderableTranscript").bind(c),
    resetStreams: method<() => void>("resetStreams").bind(c),
    flushDeltas: method<() => void>("flushDeltas").bind(c),
    clearForms: method<() => void>("clearForms").bind(c),
    clearSubagents: method<() => void>("clearSubagents").bind(c),
    stopSubagentPolling: method<() => void>("stopSubagentPolling").bind(c),
    stopPermissionPolling: method<() => void>("stopPermissionPolling").bind(c),
    stopBusyMetaPolling: method<() => void>("stopBusyMetaPolling").bind(c),
    forgetSession: method<(id: string) => void>("forgetSession").bind(c),
    teardownCurrentSession: method<(id: string) => void>("teardownCurrentSession").bind(c),
    postSnapshot: () => {
      snapshots.push({
        sessionId: c.sessionId as string | undefined,
        title: c.title as string | undefined,
        messages: method<() => MessageInfo[]>("renderableTranscript").call(c),
        pending: [...(c.pending as PermissionRequest[])],
        forms: [...(c.forms as FormInfo[])],
        diffs: [...(c.diffs as FileDiffInfo[])],
        subagents: [...(c.subagents as SubagentJob[])],
        busy: c.busy as boolean,
        queue: [],
      });
    },
  });

  return {
    // 读视图只暴露断言所需字段;被测真方法已 bind 到完整 fake 上。
    c: c as unknown as HostStateView,
    posted,
    snapshots,
    archiveCalls,
    storageUpdates,
    archiveSession: method<(id: string) => Promise<void>>("archiveSession").bind(c),
  };
}

/** 归档先弹确认框；默认用例回答“归档”，取消场景直接用 undefined。 */
async function confirmingArchive<T>(run: () => Promise<T>): Promise<T> {
  const previous = window.warningReply;
  window.warningReply = t("archiveButton");
  try {
    return await run();
  } finally {
    window.warningReply = previous;
  }
}

describe("archiving the open session tears it down to the empty state", () => {
  test("the server sees archived:true and the snapshot is cleared", async () => {
    const h = host({ sessionId: "ses_a" });
    await confirmingArchive(() => h.archiveSession("ses_a"));

    // 调用服务端已有的归档字段，不新增端点。
    assert.deepEqual(h.archiveCalls, [{ id: "ses_a", body: { archived: true } }]);
    // 归档即落点为还未创建会话的空态。
    const snap = h.snapshots[h.snapshots.length - 1];
    assert.ok(snap, "archiving the open session must post a snapshot");
    assert.equal(snap.sessionId, undefined);
    assert.equal(snap.title, undefined);
    assert.deepEqual(snap.messages, []);
    assert.deepEqual(snap.pending, []);
    assert.deepEqual(snap.forms, []);
    assert.deepEqual(snap.diffs, []);
    assert.deepEqual(snap.subagents, []);
    assert.equal(snap.busy, false);
    // 回填历史、回合态与工作区活动会话存储一并清空。
    assert.deepEqual(h.c.earlierMessages, []);
    assert.equal(h.c.turnCache, undefined);
    assert.equal(h.c.revertMessageID, undefined);
    assert.equal(h.c.contextTokens, undefined);
    assert.equal(h.c.cacheHitRate, undefined);
    assert.deepEqual(h.storageUpdates, [{ key: "test-key", value: undefined }]);
  });

  test("a failed archive keeps the session on screen and reports the error", async () => {
    const h = host({
      sessionId: "ses_a",
      client: {
        patchSession: async () => {
          throw new Error("boom");
        },
      },
    });
    await confirmingArchive(() => h.archiveSession("ses_a"));

    assert.equal(h.c.sessionId, "ses_a");
    assert.equal(h.snapshots.length, 0);
    assert.ok(h.posted.some((message) => message.kind === "error"));
  });

  test("cancelling the confirmation archives nothing and keeps the panel", async () => {
    const h = host({ sessionId: "ses_a" });
    const previous = window.warningReply;
    window.warningReply = undefined;
    try {
      await h.archiveSession("ses_a");
    } finally {
      window.warningReply = previous;
    }

    assert.deepEqual(h.archiveCalls, [], "取消确认后不得调用归档接口");
    assert.equal(h.c.sessionId, "ses_a");
    assert.equal(h.snapshots.length, 0);
  });
});

describe("archiving another session leaves the open panel untouched", () => {
  test("no snapshot is posted and the open session's transcript survives", async () => {
    const h = host({ sessionId: "ses_a" });
    await confirmingArchive(() => h.archiveSession("ses_b"));

    assert.deepEqual(h.archiveCalls, [{ id: "ses_b", body: { archived: true } }]);
    assert.equal(h.snapshots.length, 0);
    assert.equal(h.c.sessionId, "ses_a");
    assert.equal(h.c.title, "旧会话");
    assert.deepEqual(h.c.messages.map((message) => message.id), ["u1"]);
    assert.deepEqual(h.c.earlierMessages.map((message) => message.id), ["u0"]);
    assert.deepEqual(h.storageUpdates, []);
  });

  test("a queued message in that session survives: archiving is not deletion", async () => {
    // spec：归档只是服务端标记，回合继续执行。非当前会话的排队消息属于
    // 那个会话的运行时状态，归档既不停回合也不丢队列。
    const h = host({ sessionId: "ses_a" });
    h.c.sessionQueues.push("ses_b", { id: "q1", text: "later", attachments: [] });
    h.c.sessionDismissed.stash("ses_b", new Map([["diff-1", "file.ts"]]));

    await confirmingArchive(() => h.archiveSession("ses_b"));

    assert.deepEqual(
      h.c.sessionQueues.state("ses_b").items.map((item) => item.id),
      ["q1"],
      "非当前会话的队列必须保留",
    );
    assert.equal(h.snapshots.length, 0, "归档后台会话不触碰当前面板快照");
    assert.equal(h.c.sessionDismissed.take("ses_b").size, 0, "列表层面的驻留记忆随归档丢弃");
  });
});
