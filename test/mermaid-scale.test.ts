// mermaid-render 工票 04：缩放步进纯函数（jump-bottom.ts 的可测纯函数先例）。
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  MERMAID_SCALE_DEFAULT,
  MERMAID_SCALE_MAX,
  MERMAID_SCALE_MIN,
  MERMAID_SCALE_STEP,
  clampScale,
  stepScale,
} from "../webview-ui/mermaid";

describe("mermaid 缩放纯函数（工票 04）", () => {
  test("默认 100%，步进 25%，范围 50%–400%", () => {
    assert.equal(MERMAID_SCALE_DEFAULT, 1);
    assert.equal(MERMAID_SCALE_STEP, 0.25);
    assert.equal(MERMAID_SCALE_MIN, 0.5);
    assert.equal(MERMAID_SCALE_MAX, 4);
  });

  test("步进沿网格移动", () => {
    assert.equal(stepScale(1, 1), 1.25);
    assert.equal(stepScale(1.25, -1), 1);
  });

  test("边界钳制不越界", () => {
    assert.equal(stepScale(4, 1), 4);
    assert.equal(stepScale(0.5, -1), 0.5);
    assert.equal(clampScale(0.3), 0.5);
    assert.equal(clampScale(9), 4);
  });

  test("浮点噪声被吸收：连步到顶到底，值精确落在网格上", () => {
    let scale = 1;
    for (let i = 0; i < 12; i++) {
      scale = stepScale(scale, 1);
    }
    assert.equal(scale, 4);
    for (let i = 0; i < 14; i++) {
      scale = stepScale(scale, -1);
    }
    assert.equal(scale, 0.5);
  });
});
