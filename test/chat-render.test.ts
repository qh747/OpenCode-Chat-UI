import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageList } from "../webview-ui/MessageList";
import { MermaidFullscreen } from "../webview-ui/Markdown";
import type { AssistantContent, MessageInfo } from "../src/opencode/types";

function render(messages: MessageInfo[], busy = false): string {
  return renderToStaticMarkup(
    createElement(MessageList, {
      messages,
      busy,
      hasEarlier: false,
      loadingEarlier: false,
      onRewind: () => {},
      onOpenUrl: () => {},
      onOpenFile: () => {},
      onCopyCode: () => {},
      onOpenPath: () => {},
      pathOk: {},
      onValidatePaths: () => {},
    }),
  );
}

function assistantMessage(content: AssistantContent[]): MessageInfo {
  return { type: "assistant", id: "a1", time: { created: 1 }, content };
}

describe("transcript rendering", () => {
  test("a tool call reads as a verb, with its target and a chevron", () => {
    const html = render([
      assistantMessage([
        {
          type: "tool",
          id: "t1",
          name: "bash",
          state: {
            status: "completed",
            input: { command: "npm test" },
            content: [{ type: "text", text: "83 passed" }],
          },
        },
      ]),
    ]);

    assert.match(html, /Ran command/);
    assert.match(html, /npm test/);
    assert.match(html, /tool-row-chev/);
  });

  test("a failed tool shows the reason the server sent", () => {
    const html = render([
      assistantMessage([
        {
          type: "tool",
          id: "t1",
          name: "bash",
          state: {
            status: "error",
            input: { command: "npm test" },
            error: { message: "Command failed with exit code 1" },
          },
        },
      ]),
    ]);

    assert.match(html, /tool-row-error/);
    assert.match(html, /Command failed with exit code 1/);
  });

  test("thinking reports how long it took", () => {
    const html = render([
      assistantMessage([
        {
          type: "reasoning",
          text: "thinking out loud",
          time: { created: 100, completed: 4200 },
        },
      ]),
    ]);

    assert.match(html, /Thought for 4s/);
  });

  test("a user message is a bubble on the right", () => {
    const html = render([
      { type: "user", id: "u1", time: { created: 1 }, text: "hello" },
    ]);

    assert.match(html, /class="msg user"/);
  });

  test("attachments collapse into one summary line under the bubble", () => {
    const html = render([
      {
        type: "user",
        id: "u1",
        time: { created: 1 },
        text: "这个文件的作用是什么",
        files: [
          {
            data: "",
            mime: "text/markdown",
            name: "CHANGELOG.md",
            source: { type: "uri", uri: "file:///h:/w/CHANGELOG.md" },
          },
        ],
      },
    ]);

    assert.match(html, /class="attach-group"/);
    assert.match(html, /1 attachments/);
    assert.match(html, /CHANGELOG\.md/);
  });

  test("a link leaves the message text and becomes a row of its own", () => {
    const html = render([
      {
        type: "user",
        id: "u1",
        time: { created: 1 },
        text: "看这个\n\n参考链接: https://example.com/a",
      },
    ]);

    assert.match(html, /example\.com/);
    assert.doesNotMatch(html, /参考链接/);
  });

  test("a message without attachments shows no attachment group", () => {
    const html = render([
      { type: "user", id: "u1", time: { created: 1 }, text: "hello" },
    ]);

    assert.doesNotMatch(html, /attach-group/);
  });

  test("code blocks get a copy button and tables a scroll container", () => {
    const html = render([
      assistantMessage([
        { type: "text", text: "```ts\nconst a = 1;\n```" },
        { type: "text", text: "| a | b |\n| --- | --- |\n| 1 | 2 |" },
      ]),
    ]);

    assert.match(html, /md-code-copy/);
    assert.match(html, /md-table/);
  });

  test("mermaid blocks get a diagram frame that keeps the source", () => {
    const html = render([
      assistantMessage([{ type: "text", text: "```mermaid\ngraph TD\nA-->B\n```" }]),
    ]);

    assert.match(html, /md-mermaid/);
    assert.match(html, /data-mermaid-frame/);
    assert.match(html, /graph TD/);
    assert.match(html, /md-mermaid-toggle/);
    assert.doesNotMatch(html, /class="md-code"/);
  });

  test("the mermaid language match is case-insensitive", () => {
    const html = render([
      assistantMessage([{ type: "text", text: "```MERMAID\ngraph TD\nA-->B\n```" }]),
    ]);

    assert.match(html, /md-mermaid/);
  });

  test("a streaming part keeps mermaid as a plain code block", () => {
    const html = render(
      [assistantMessage([{ type: "text", text: "```mermaid\ngraph TD\nA-->B\n```" }])],
      true,
    );

    assert.match(html, /md-code-copy/);
    assert.doesNotMatch(html, /md-mermaid/);
  });

  test("while streaming only the last part holds back its mermaid frame", () => {
    const html = render(
      [
        assistantMessage([
          { type: "text", text: "```mermaid\ngraph TD\nA-->B\n```" },
          { type: "text", text: "still writing" },
        ]),
      ],
      true,
    );

    assert.match(html, /md-mermaid/);
  });

  test("reasoning holds mermaid while streaming, renders without completed on reload", () => {
    // Live: the message is busy and the reasoning part has no completed time
    // yet, so its fence may be unclosed.
    const live = render(
      [
        assistantMessage([
          { type: "reasoning", text: "```mermaid\ngraph TD\nA-->B\n```", time: { created: 100 } },
        ]),
      ],
      true,
    );
    assert.doesNotMatch(live, /md-mermaid/);

    // Reloaded history: the message is finished, the reasoning part never got
    // a completed time (interrupted turn) — the block must still render.
    const reloaded = render([
      assistantMessage([
        { type: "reasoning", text: "```mermaid\ngraph TD\nA-->B\n```", time: { created: 100 } },
      ]),
    ]);
    assert.match(reloaded, /md-mermaid/);
  });

  test("mermaid frames carry zoom and fullscreen controls, no percent readout", () => {
    const html = render([
      assistantMessage([{ type: "text", text: "```mermaid\ngraph TD\nA-->B\n```" }]),
    ]);

    assert.match(html, /md-mermaid-zoom-in/);
    assert.match(html, /md-mermaid-zoom-out/);
    assert.match(html, /md-mermaid-full/);
    // 重置按钮连同百分比读数一起移除（2026-12-03 交互改进）
    assert.doesNotMatch(html, /md-mermaid-reset/);
    assert.doesNotMatch(html, /100%/);
  });

  test("the fullscreen overlay mirrors the image preview, with the same controls", () => {
    const html = renderToStaticMarkup(
      createElement(MermaidFullscreen, { source: "graph TD\nA-->B", onClose: () => {} }),
    );

    assert.match(html, /preview-overlay/);
    assert.match(html, /preview-close/);
    // t("closePreview") 的 en 文本 = "Close (Esc)"。
    assert.match(html, /Close \(Esc\)/);
    assert.match(html, /md-mermaid-zoom-in/);
    // 重置按钮随百分比读数一并移除（2026-12-03 交互改进）。
    assert.doesNotMatch(html, /md-mermaid-reset/);
  });
});

describe("inline code open-path hook", () => {
  test("inline code spans get the click hook; the pointer class comes from async validation", () => {
    // 断言翻转（CODING_STANDARDS 红测试分类）：md-openable 曾由形状启发式
    // 在 decorate 里打标，2026-12-08 定案改为 host 异步校验后点亮——静态
    // 渲染不再含手型类（出处 .scratch/inline-open/spec.md Comments）。
    const inline = render([
      assistantMessage([{ type: "text", text: "已写入 `C:\\plan\\x.md`。" }]),
    ]);
    assert.match(inline, /md-inline-code/);
    assert.doesNotMatch(inline, /md-openable/);
    const plainCode = render([
      assistantMessage([{ type: "text", text: "跑 `npm run test` 验证。" }]),
    ]);
    assert.match(plainCode, /md-inline-code/);
  });

  test("fenced code is never tagged as inline", () => {
    const fenced = render([assistantMessage([{ type: "text", text: "```js\nconst a = 1;\n```" }])]);
    assert.doesNotMatch(fenced, /<code class="md-inline-code"/);
    const bare = render([assistantMessage([{ type: "text", text: "```\ncode\n```" }])]);
    assert.doesNotMatch(bare, /<code class="md-inline-code"/);
    assert.match(bare, /md-fenced/);
  });
});
