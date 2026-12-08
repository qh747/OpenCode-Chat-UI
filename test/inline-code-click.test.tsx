// 行内代码 Ctrl/Cmd 点击（spec .scratch/inline-open/spec.md）的交互测试。
// 静态渲染跑不到点击，沿用 jump-bottom-pill 的真实 DOM 反馈环
// （jsdom + createRoot + act）：mount App → 对 code span 派发 ctrl+click
// → 断言 send 出 openPath；普通点击不发。
// 全局 DOM 设置必须是第一个 import（见 dom-setup.ts 说明）。
import { dom } from "./dom-setup";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { App } from "../webview-ui/app";
import { initialState, type ChatState } from "../webview-ui/state";
import type { Catalog, WebToHost } from "../src/webview/protocol";
import { user, assistant } from "./fixtures";

const CATALOG: Catalog = {
  agents: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
  models: [{ providerID: "opencode", modelID: "deepseek", name: "DeepSeek" }],
  commands: [],
  skills: [],
  recentModels: [],
  defaultModel: { providerID: "opencode", id: "deepseek" },
};

function appState(extra: Partial<ChatState> = {}): ChatState {
  return {
    ...initialState,
    hydrated: true,
    connection: "connected",
    catalogLoaded: true,
    sessionID: "ses_a",
    catalog: CATALOG,
    messages: [user("u1"), assistant("a1", undefined, "规划已写入 `C:\\plan\\x.md`，含四阶段划分。")],
    ...extra,
  };
}

interface Mounted {
  container: HTMLElement;
  sent: WebToHost[];
  renderState: (state: ChatState) => void;
  unmount: () => void;
}

function mountApp(state: ChatState): Mounted {
  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root: Root = createRoot(container);
  const sent: WebToHost[] = [];
  const composerHandleRef = { current: undefined };
  const renderState = (next: ChatState) => {
    act(() => {
      root.render(createElement(App, { state: next, send: (m) => sent.push(m), composerHandleRef }));
    });
  };
  renderState(state);
  return {
    container,
    sent,
    renderState,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("inline code ctrl+click", () => {
  test("ctrl+click on an inline code span sends openPath", () => {
    const app = mountApp(appState());
    const span = app.container.querySelector("code.md-inline-code");
    assert.ok(span, "the inline code span must render with the hook class");
    act(() => {
      span.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    const open = app.sent.find((m) => m.kind === "openPath") as
      | { kind: string; path: string }
      | undefined;
    assert.ok(open, "an openPath message must be sent");
    assert.equal(open.path, "C:\\plan\\x.md");
    app.unmount();
  });

  test("a plain click does not send openPath", () => {
    const app = mountApp(appState());
    const span = app.container.querySelector("code.md-inline-code") as HTMLElement;
    act(() => {
      span.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(app.sent.some((m) => m.kind === "openPath"), false);
    app.unmount();
  });

  test("mounting requests validation for the candidate paths", () => {
    const app = mountApp(appState());
    const request = app.sent.find((m) => m.kind === "validatePaths") as
      | { kind: string; paths: string[] }
      | undefined;
    assert.ok(request, "a validatePaths request must be sent on render");
    assert.deepEqual(request.paths, ["C:\\plan\\x.md"]);
    app.unmount();
  });

  test("validated paths light up the span with the pointer class", () => {
    const app = mountApp(appState());
    // host 回传后的等价状态：reducer 已把 pathOk 合入（wire 收到即重渲染）。
    app.renderState(appState({ pathOk: { "C:\\plan\\x.md": true } }));
    const span = app.container.querySelector("code.md-inline-code") as HTMLElement;
    assert.match(span.className, /md-openable/);
    app.unmount();
  });

  test("unvalidated paths stay pointer-less", () => {
    const app = mountApp(appState());
    const span = app.container.querySelector("code.md-inline-code") as HTMLElement;
    assert.doesNotMatch(span.className, /md-openable/);
    app.unmount();
  });
});

describe("not-ok path revalidation", () => {
  test("a not-ok path revalidates when a new message arrives", () => {
    const app = mountApp(appState());
    // 首轮渲染发出校验请求；host 回传 false 的等价状态（false 不黏）。
    app.renderState(appState({ pathOk: {} }));
    const before = app.sent.filter((m) => m.kind === "validatePaths").length;
    assert.ok(before >= 1, "the first render must request validation");
    // 新消息到达（消息数增长）：false 路径解除去重，重新点亮流程。
    app.renderState(
      appState({
        pathOk: {},
        messages: [
          user("u1"),
          assistant("a1", undefined, "规划已写入 `C:\\plan\\x.md`，含四阶段划分。"),
          user("u2"),
          assistant("a2", undefined, "补充：`C:\\plan\\x.md` 已更新。"),
        ],
      }),
    );
    const after = app.sent.filter((m) => m.kind === "validatePaths").length;
    assert.ok(after > before, "a new message must revalidate not-ok paths");
    app.unmount();
  });
});
