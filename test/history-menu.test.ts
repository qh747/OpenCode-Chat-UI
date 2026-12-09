import { dom } from "./dom-setup";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { HistoryMenu } from "../webview-ui/HistoryMenu";
import { setLocale, t } from "../src/util/i18n";
import type { HistoryRow } from "../src/util/sessions";
import type { Dispatch } from "../webview-ui/state";
import type { WebToHost } from "../src/webview/protocol";

// 静态断言按 en 文案比对，先锁 locale；派发用例走真实 DOM 点击。
setLocale("en");

const dispatch: Dispatch = () => {};
const onOpen = () => {};

const working: HistoryRow = {
  id: "ses_working",
  title: "跑着的会话",
  created: 1_000,
  updated: 2_000,
  status: "working",
};

const idle: HistoryRow = {
  id: "ses_idle",
  title: "闲会话",
  created: 1,
  updated: 2,
  status: "idle",
};

function renderMenu(currentSessionId?: string, rows: HistoryRow[] = [working, idle]): string {
  return renderToStaticMarkup(
    createElement(HistoryMenu, {
      dispatch,
      groups: [{ label: "今天", sessions: rows }],
      currentSessionId,
      onOpen,
      initialOpen: true,
    }),
  );
}

const spanOf = (html: string, title: string): string =>
  (html.match(new RegExp(`<span class="history-title[^"]*">${title}</span>`)) ?? [""])[0];

describe("history rows paint their own status (ADR-0016)", () => {
  test("a working session is green on its own row", () => {
    assert.match(spanOf(renderMenu(), "跑着的会话"), /status-working/);
  });

  test("an idle session carries only the neutral status-idle class", () => {
    // status-idle 无 CSS 规则 → 默认前景色；这是既有行为（ADR-0010 时代亦然）。
    assert.match(spanOf(renderMenu(), "闲会话"), /^<span class="history-title status-idle">/);
  });

  test("a failed session is red", () => {
    const html = renderMenu(undefined, [{ ...idle, status: "failed" }]);
    assert.match(spanOf(html, "闲会话"), /status-failed/);
  });

  test("a blocked session is yellow", () => {
    const html = renderMenu(undefined, [{ ...idle, status: "blocked" }]);
    assert.match(spanOf(html, "闲会话"), /status-blocked/);
  });
});

describe("the menu has no folding affordances (spec D1)", () => {
  test("no caret and no subagent-count markup anywhere", () => {
    // 过滤本身在 host 层（rootSessions + 服务端 parentID，工票 01）；
    // 组件层锁定：折叠机构（caret/子行缩进/计数徽章）不再存在于标记里。
    const html = renderMenu();
    assert.doesNotMatch(html, /history-caret/);
    assert.doesNotMatch(html, /history-subagents/);
  });
});

describe("current-session highlight walks up to the parent (spec D3)", () => {
  test("the parent row is highlighted while its child session is on screen", () => {
    assert.match(renderMenu("ses_working"), /history-row is-current/);
  });

  test("no row is highlighted for an id the menu does not list", () => {
    assert.doesNotMatch(renderMenu("ses_missing"), /is-current/);
  });
});

describe("inline actions share one icon family", () => {
  test("all five actions draw the same 14px line SVG, none a mixed text glyph", () => {
    const html = renderMenu(undefined, [idle]);
    const actions = html.match(/<button class="history-action[^"]*"[\s\S]*?<\/button>/g) ?? [];
    assert.equal(actions.length, 5);
    for (const action of actions) {
      assert.match(action, /<svg width="14" height="14"/, "每个动作都必须渲染同一尺寸的线性图标");
    }
    // 旧实现混用文字字形（emoji 归档图标与其它字形基线不一致），不再出现。
    assert.doesNotMatch(html, /🗄/);
  });
});

describe("every row can be archived (spec Track 2)", () => {
  test("archive is the fifth inline action with the localized title", () => {
    const html = renderMenu(undefined, [idle]);
    const actions = html.match(/class="history-action[ "]/g) ?? [];
    assert.equal(actions.length, 5);
    assert.match(html, new RegExp(`title="${t("archiveTitle")}"`));
  });

  test("clicking archive dispatches the row target without a session stamp, then closes the menu", () => {
    const messages: WebToHost[] = [];
    const container = document.getElementById("root") as HTMLElement;
    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(HistoryMenu, {
          dispatch: (message: WebToHost) => messages.push(message),
          groups: [{ label: "Today", sessions: [idle] }],
          currentSessionId: undefined,
          onOpen,
          initialOpen: true,
        }),
      );
    });

    const button = container.querySelector(
      `[title="${t("archiveTitle")}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(button, "archive button must be mounted");
    act(() => {
      button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });

    // 与重命名 / 删除同族：目标是行 id，不带会话戳（不进 StampedAction）。
    assert.deepEqual(messages, [{ kind: "archiveSession", id: "ses_idle" }]);
    // 点完即关菜单，下次打开现拉。
    assert.equal(
      container.querySelector(`[title="${t("archiveTitle")}"]`),
      null,
      "archive menu must close after the click",
    );
    act(() => root.unmount());
  });
});
