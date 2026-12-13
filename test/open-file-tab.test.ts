import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { ChatController } from "../src/webview/panel";
import {
  TabInputCustom,
  TabInputText,
  Uri,
  editorGroups,
  resetEditors,
  shownDocuments,
} from "./vscode-stub";

/**
 * openFile 的“已打开就切过去”行为（spec .scratch/composer-file-open 决策 4）：
 * 命中已有文本标签时把焦点切到那个分组并沿用预览状态，只有没打开才新开。
 */

const proto = ChatController.prototype as unknown as Record<string, unknown>;

interface OpenFileController {
  openFile(file: string): Promise<void>;
  findOpenTab(
    file: string,
  ): { viewColumn: number; isPreview: boolean } | undefined;
}

function controller(): OpenFileController {
  return {
    openFile: proto.openFile as OpenFileController["openFile"],
    findOpenTab: proto.findOpenTab as OpenFileController["findOpenTab"],
  };
}

function textTab(path: string, isPreview = false) {
  return { input: new TabInputText(Uri.file(path)), isPreview };
}

describe("openFile reveals an already open file", () => {
  test("opened in another group → focus that group instead of opening a second tab", async () => {
    resetEditors();
    const file = "H:\\repo\\src\\alpha.ts";
    editorGroups.all.push({ viewColumn: 1, tabs: [textTab("H:\\repo\\src\\beta.ts")] });
    editorGroups.all.push({ viewColumn: 3, tabs: [textTab(file)] });
    editorGroups.active = editorGroups.all[0];

    await controller().openFile(file);

    assert.equal(shownDocuments.length, 1);
    assert.deepEqual(shownDocuments[0]?.options, { viewColumn: 3, preview: false });
  });

  test("the existing preview state of the tab is kept", async () => {
    resetEditors();
    const file = "H:\\repo\\src\\alpha.ts";
    editorGroups.all.push({ viewColumn: 2, tabs: [textTab(file, true)] });
    editorGroups.active = editorGroups.all[0];

    await controller().openFile(file);

    assert.deepEqual(shownDocuments[0]?.options, { viewColumn: 2, preview: true });
  });

  test("a plain path-case difference still counts as the same file", async () => {
    resetEditors();
    const file = "h:\\repo\\src\\alpha.ts";
    editorGroups.all.push({ viewColumn: 2, tabs: [textTab("H:\\REPO\\SRC\\ALPHA.ts")] });
    editorGroups.active = editorGroups.all[0];

    await controller().openFile(file);

    assert.deepEqual(shownDocuments[0]?.options, { viewColumn: 2, preview: false });
  });

  test("open in two groups → the active group wins", async () => {
    resetEditors();
    const file = "H:\\repo\\src\\alpha.ts";
    const first = { viewColumn: 1, tabs: [textTab(file)] };
    const second = { viewColumn: 4, tabs: [textTab(file)] };
    editorGroups.all.push(first, second);
    editorGroups.active = second;

    await controller().openFile(file);

    assert.deepEqual(shownDocuments[0]?.options, { viewColumn: 4, preview: false });
  });

  test("not open → opens a preview tab in the active group", async () => {
    resetEditors();
    editorGroups.all.push({ viewColumn: 1, tabs: [] });
    editorGroups.active = editorGroups.all[0];

    await controller().openFile("H:\\repo\\src\\gamma.ts");

    assert.deepEqual(shownDocuments[0]?.options, { preview: true });
  });

  test("a custom-editor tab does not count as an open text file", async () => {
    resetEditors();
    const file = "H:\\repo\\README.md";
    editorGroups.all.push({
      viewColumn: 2,
      tabs: [{ input: new TabInputCustom(Uri.file(file)), isPreview: false }],
    });
    editorGroups.active = editorGroups.all[0];

    await controller().openFile(file);

    assert.deepEqual(shownDocuments[0]?.options, { preview: true });
  });
});
