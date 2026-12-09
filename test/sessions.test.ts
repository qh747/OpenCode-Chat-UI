import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  deriveSessionStatus,
  groupHistoryRowsByDate,
  rootSessions,
} from "../src/util/sessions";
import type { HistoryRow, SessionRunInfo } from "../src/util/sessions";

const session = (overrides: Partial<SessionRunInfo> = {}): SessionRunInfo => ({
  id: "ses_a",
  time: { busy: 1, idle: 2 },
  ...overrides,
});

describe("deriveSessionStatus", () => {
  test("blocked wins over running", () => {
    assert.equal(
      deriveSessionStatus(session(), new Set(["ses_a"]), new Set(["ses_a"])),
      "blocked",
    );
  });

  test("a session in the active map is working", () => {
    assert.equal(deriveSessionStatus(session(), new Set(["ses_a"]), new Set()), "working");
  });

  test("an empty active map is authoritative: a newer busy timestamp alone is idle", () => {
    // 世界观反转（工单 03 / ADR-0017）：活跃表可用时 working 只认活跃表，
    // 不再 OR durable 时间戳。旧断言（busy > idle 即 working）锁的正是被
    // 反转的语义——reload 后残留时间戳把已死回合永久染绿。
    assert.equal(
      deriveSessionStatus(session({ time: { busy: 3, idle: 2 } }), new Set(), new Set()),
      "idle",
    );
  });

  test("an unavailable active map falls back to the busy > idle comparison", () => {
    assert.equal(
      deriveSessionStatus(session({ time: { busy: 3, idle: 2 } }), null, new Set()),
      "working",
    );
  });

  test("an unavailable active map with a finished turn is idle", () => {
    assert.equal(
      deriveSessionStatus(session({ time: { busy: 2, idle: 3 } }), null, new Set()),
      "idle",
    );
  });

  test("running wins over the previous turn's failure", () => {
    // 主题（在跑优先于上一回合失败）不变，只修 fixture：活跃表可用时
    // 在跑的事实来自活跃表命中，而不是时间戳。
    assert.equal(
      deriveSessionStatus(
        session({ outcome: "failed", time: { busy: 3, idle: 2 } }),
        new Set(["ses_a"]),
        new Set(),
      ),
      "working",
    );
  });

  test("a failed last turn is failed", () => {
    assert.equal(deriveSessionStatus(session({ outcome: "failed" }), new Set(), new Set()), "failed");
  });

  test("an interrupted last turn is failed", () => {
    assert.equal(
      deriveSessionStatus(session({ outcome: "interrupted" }), new Set(), new Set()),
      "failed",
    );
  });

  test("a successful last turn is idle", () => {
    assert.equal(
      deriveSessionStatus(session({ outcome: "succeeded" }), new Set(), new Set()),
      "idle",
    );
  });

  test("a session that never ran is idle", () => {
    assert.equal(deriveSessionStatus(session({ time: {} }), new Set(), new Set()), "idle");
  });
});

const row = (overrides: Partial<HistoryRow> = {}): HistoryRow => ({
  id: "ses_root",
  created: 1,
  updated: 10,
  status: "idle",
  ...overrides,
});

describe("rootSessions", () => {
  test("keeps root sessions and drops subagent sessions", () => {
    const roots = rootSessions([
      row({ id: "ses_root" }),
      row({ id: "ses_child", parentID: "ses_root" }),
    ]);
    assert.deepEqual(
      roots.map((r) => r.id),
      ["ses_root"],
    );
  });

  test("a session whose parent is outside the page is still not a root", () => {
    // 本地兜底语义（spec D1.2）：parentID 非空 = 非 root = 隐藏。
    // 服务端过滤正常时这样的行不会出现；参数被旧服务器忽略时兜底滤除。
    const roots = rootSessions([row({ id: "ses_orphan", parentID: "ses_missing" })]);
    assert.deepEqual(roots, []);
  });
});

describe("groupHistoryRowsByDate", () => {
  const day = 24 * 60 * 60 * 1000;

  test("buckets rows by their own created time, newest first", () => {
    // 世界观随 spec Q7（session-stability 工单 02）翻新：分桶键 updated→created，
    // 老会话刚有活动（updated=now）也留在更早桶；断言原文保持不动。
    const tenDaysAgo = Date.now() - 10 * day;
    const groups = groupHistoryRowsByDate([
      row({ id: "ses_stale", created: tenDaysAgo, updated: Date.now() }),
      row({ id: "ses_fresh", created: Date.now(), updated: Date.now() }),
    ]);

    assert.equal(groups.length, 2);
    assert.deepEqual(
      groups[0]?.sessions.map((r) => r.id),
      ["ses_fresh"],
    );
    assert.deepEqual(
      groups[1]?.sessions.map((r) => r.id),
      ["ses_stale"],
    );
  });
});
