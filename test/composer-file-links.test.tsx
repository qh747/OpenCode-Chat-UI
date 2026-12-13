// 真实 DOM 反馈环（同 composer-enter 的做法）：输入框附件 chip 的悬浮路径与
// 单击打开、@ 下拉行的路径补充，都是事件驱动行为，静态渲染断言不到。
// 全局 DOM 设置必须是第一个 import（见 dom-setup.ts）。
import { dom } from "./dom-setup";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { App } from "../webview-ui/app";
import { initialState, reducer } from "../webview-ui/state";
import type { ChatState } from "../webview-ui/state";
import type { Catalog, HostToWeb } from "../src/webview/protocol";
import type { ComposerHandle } from "../webview-ui/composerTypes";

const WORKSPACE = "H:\\repo";
const ALPHA = `${WORKSPACE}\\src\\alpha.ts`;
const BETA = `${WORKSPACE}\\src\\beta.ts`;

const catalog: Catalog = {
  agents: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
  models: [{ providerID: "opencode", modelID: "deepseek", name: "DeepSeek V4.1 Flash" }],
  commands: [],
  skills: [],
  recentModels: [],
  defaultModel: { providerID: "opencode", id: "deepseek" },
};

function bootedState(): ChatState {
  const messages: HostToWeb[] = [
    { kind: "state", state: "connected", version: "1.2.3" },
    { kind: "catalog", catalog },
    {
      kind: "snapshot",
      snapshot: {
        sessionID: "ses_file_open",
        title: "T",
        agent: "build",
        model: { providerID: "opencode", id: "deepseek" },
        busy: false,
        messages: [],
        pending: [],
        diffs: [],
        catalog,
        queue: [],
        queuePaused: false,
        workspacePath: WORKSPACE,
        editors: [
          { path: ALPHA, name: "alpha.ts", selected: { start: 3, end: 5 } },
          { path: BETA, name: "beta.ts" },
        ],
      },
    },
  ];
  return messages.reduce(reducer, initialState);
}

function typeInto(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(textarea, value);
  textarea.setSelectionRange(value.length, value.length);
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

describe("composer file chips and @ rows (real DOM)", () => {
  let root: Root;
  let container: HTMLElement;
  let handleRef: { current: ComposerHandle | undefined };
  let sent: Array<Record<string, unknown>>;

  function setup(): void {
    container = document.getElementById("root") as HTMLElement;
    handleRef = { current: undefined };
    sent = [];
    root = createRoot(container);
    act(() => {
      root.render(
        createElement(App, {
          state: bootedState(),
          send: (message) => sent.push(message as unknown as Record<string, unknown>),
          composerHandleRef: handleRef,
        }),
      );
    });
  }

  function textarea(): HTMLTextAreaElement {
    const el = document.querySelector("textarea");
    assert.ok(el, "composer textarea must be mounted");
    return el as HTMLTextAreaElement;
  }

  function token(label: string): HTMLElement {
    const el = [...document.querySelectorAll<HTMLElement>(".token")].find((tokenEl) =>
      tokenEl.textContent?.includes(label),
    );
    assert.ok(el, `token ${label} must be mounted`);
    return el;
  }

  test("file chip hover shows the full absolute path", () => {
    setup();
    act(() => {
      handleRef.current?.setChips([{ path: ALPHA, name: "alpha.ts", kind: "file" }]);
    });
    const title = token("alpha.ts").getAttribute("title") ?? "";
    assert.ok(title.includes(ALPHA), `title 应含完整路径: ${title}`);
    assert.match(title, /open in the editor/i);
    root.unmount();
  });

  test("clicking a file chip opens it in the editor instead of the panel preview", () => {
    setup();
    act(() => {
      handleRef.current?.setChips([{ path: BETA, name: "beta.ts", kind: "file" }]);
    });
    act(() => {
      token("beta.ts").click();
    });
    assert.ok(
      sent.some((message) => message.kind === "openFile" && message.path === BETA),
      `单击应发 openFile: ${JSON.stringify(sent)}`,
    );
    assert.ok(
      !sent.some((message) => message.kind === "previewAttachment"),
      "文件 chip 不再发面板内预览请求",
    );
    root.unmount();
  });

  test("clicking a selection chip opens the file at its line range", () => {
    setup();
    act(() => {
      handleRef.current?.setChips([
        { path: ALPHA, name: "alpha.ts", kind: "selection", range: { start: 3, end: 5 } },
      ]);
    });
    const chip = token("alpha.ts");
    assert.match(chip.getAttribute("title") ?? "", /L3-L5/);
    act(() => {
      chip.click();
    });
    const opened = sent.find((message) => message.kind === "openFile");
    assert.deepEqual(opened, { kind: "openFile", path: ALPHA, start: 3, end: 5 });
    root.unmount();
  });

  test("an image chip still previews inside the panel", () => {
    setup();
    const data = "data:image/png;base64,AAAA";
    act(() => {
      handleRef.current?.setChips([{ path: data, name: "shot.png", kind: "image" }]);
    });
    act(() => {
      token("shot.png").click();
    });
    assert.ok(
      sent.some((message) => message.kind === "previewAttachment" && message.ref === data),
      `图片单击应保留面板内预览: ${JSON.stringify(sent)}`,
    );
    root.unmount();
  });

  test("a url chip keeps its modifier-click browser behavior", () => {
    setup();
    const url = "https://example.com/docs";
    act(() => {
      handleRef.current?.setChips([{ path: url, name: "example.com", kind: "url" }]);
    });
    act(() => {
      token("example.com").click();
    });
    assert.ok(
      !sent.some((message) => message.kind === "openUrl"),
      "URL 单击仍是链接说明，不开浏览器",
    );
    act(() => {
      token("example.com").dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true, ctrlKey: true }),
      );
    });
    assert.ok(
      sent.some((message) => message.kind === "openUrl" && message.url === url),
      `Ctrl+单击应打开浏览器: ${JSON.stringify(sent)}`,
    );
    root.unmount();
  });

  test("@ rows append the workspace-relative path after the file name", () => {
    setup();
    act(() => {
      typeInto(textarea(), "@");
    });
    const descriptions = [...document.querySelectorAll(".mention-desc")].map(
      (el) => el.textContent ?? "",
    );
    assert.ok(
      descriptions.some((text) => text.includes("L3-5") && text.includes("src/alpha.ts")),
      `已选中行应含区间与相对路径: ${JSON.stringify(descriptions)}`,
    );
    assert.ok(
      descriptions.some((text) => text.includes("src/beta.ts")),
      `已打开行应显示相对路径: ${JSON.stringify(descriptions)}`,
    );
    const rows = [...document.querySelectorAll<HTMLElement>(".mention-item")];
    assert.ok(
      rows.some((row) => row.getAttribute("title") === ALPHA),
      "行 title 应保留完整绝对路径",
    );
    root.unmount();
  });
});
