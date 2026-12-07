import test, { describe } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as nodePath from "node:path";
import { ChatController } from "../src/webview/panel";
import { setLocale } from "../src/util/i18n";
import { memoryFiles, resetFs } from "./vscode-stub";
import type { ListPage, MessageInfo } from "../src/opencode/types";

/**
 * openPath wire（行内代码 Ctrl/Cmd 点击 → host 解析路径并在编辑器打开，
 * spec .scratch/inline-open/spec.md）与 /plan-file 一键生成（发送固定
 * 提示词让模型写规划文件）的 host 侧行为。
 */

const proto = ChatController.prototype as unknown as Record<string, unknown>;
const handleMessage = proto.handleMessage as (web: unknown) => Promise<void>;

const WS = "/repo";

interface OpenPathController {
  sessionId: string | undefined;
  title: string | undefined;
  busy: boolean;
  posted: Array<{ kind: string }>;
  opened: string[];
  openedRanges: Array<{ file: string; start?: number; end?: number }>;
  folder: { uri: { fsPath: string; path?: string } };
  messagesPage: ListPage<MessageInfo>;
  client(): { listMessages(): Promise<ListPage<MessageInfo>> };
  openFile(file: string, start?: number, end?: number): Promise<void>;
  post(message: { kind: string }): void;
  safeCall(fn: () => unknown): Promise<void>;
  [key: string]: unknown;
}

function openPathController(overrides: Record<string, unknown> = {}): OpenPathController {
  const controller: OpenPathController = {
    sessionId: "ses_open01",
    title: "Open path test",
    busy: false,
    posted: [],
    opened: [],
    openedRanges: [],
    folder: { uri: { fsPath: WS, path: WS } },
    messagesPage: { data: [], cursor: {} },
    client: () => ({
      listMessages: async () => controller.messagesPage,
    }),
    openFile: async (file: string, start?: number, end?: number) => {
      controller.opened.push(file);
      controller.openedRanges.push({ file, start, end });
    },
    post: (message: { kind: string }) => {
      controller.posted.push(message);
    },
    // 真方法：普通对象没有原型链，被测路径上的互调挂成本对象属性。
    handleMessage: proto.handleMessage,
    executeRunCommand: proto.executeRunCommand,
    openPathFromChat: proto.openPathFromChat,
    resolveFileUri: proto.resolveFileUri,
    fileOnDisk: proto.fileOnDisk,
    // 真值直抛：链上的错误不许被吞。
    safeCall: async (fn: () => unknown) => {
      await fn();
    },
    ...overrides,
  };
  return controller;
}

describe("openPath wire", () => {
  test("opens an existing absolute path and applies the :line suffix", async () => {
    resetFs();
    const alpha = nodePath.join(os.homedir(), ".opencode", "plan", "alpha.md");
    memoryFiles.set(alpha, "body");
    const controller = openPathController();
    await handleMessage.call(controller, { kind: "openPath", path: `${alpha}:12` });
    assert.deepEqual(controller.opened, [alpha]);
    assert.deepEqual(controller.openedRanges, [{ file: alpha, start: 12, end: 12 }]);
  });

  test("a missing path stays silent", async () => {
    resetFs();
    const controller = openPathController();
    await handleMessage.call(controller, {
      kind: "openPath",
      path: nodePath.join(os.homedir(), ".opencode", "plan", "nope.md"),
    });
    assert.deepEqual(controller.opened, []);
  });

  test("workspace-relative paths resolve against the folder", async () => {
    resetFs();
    memoryFiles.set("/repo/src/x.ts", "body");
    const controller = openPathController();
    await handleMessage.call(controller, { kind: "openPath", path: "src/x.ts:3:5" });
    assert.deepEqual(controller.opened, ["/repo/src/x.ts"]);
    assert.deepEqual(controller.openedRanges, [{ file: "/repo/src/x.ts", start: 3, end: 5 }]);
  });

  test("drive-letter colons are not mistaken for a line suffix", async () => {
    resetFs();
    const p = "C:\\Users\\quhan\\.opencode\\plan\\x.md";
    memoryFiles.set(p, "body");
    const controller = openPathController();
    await handleMessage.call(controller, { kind: "openPath", path: p });
    assert.deepEqual(controller.opened, [p]);
    assert.deepEqual(controller.openedRanges, [{ file: p, start: undefined, end: undefined }]);
  });

  test("~ expands to the home directory", async () => {
    resetFs();
    const home = nodePath.join(os.homedir(), ".opencode", "plan", "x.md");
    memoryFiles.set(home, "body");
    const controller = openPathController();
    await handleMessage.call(controller, { kind: "openPath", path: "~/.opencode/plan/x.md" });
    assert.deepEqual(controller.opened, [home]);
  });
});

describe("/plan-file command", () => {
  test("sends the canned prompt verbatim", async () => {
    resetFs();
    const controller = openPathController();
    const sent: string[] = [];
    controller.send = async (text: string) => {
      sent.push(text);
    };
    setLocale("zh-cn");
    try {
      await handleMessage.call(controller, { kind: "runCommand", command: "plan-file", arguments: "" });
    } finally {
      setLocale("en");
    }
    assert.deepEqual(sent, [
      "把当前会话已确定的规划写成一个规划文件，保存到 ~/.opencode/plan/ 目录，文件名用简短主题命名。写完告诉我文件路径。",
    ]);
  });
});
