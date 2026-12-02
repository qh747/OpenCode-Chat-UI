# 04 — 对话框内缩放与拖拽平移

Status: ready-for-agent

## Scope

- mermaid 帧头部新增 `+`（`.md-mermaid-zoom-in`）/ `−`（`.md-mermaid-zoom-out`）/ 当前百分比
  （`.md-mermaid-reset`，点击回 100%）三个按钮，仅在图视图显示（源码视图与失败帧 CSS 隐藏）。
- 缩放范围 50%–400%，步进 25%。纯函数 `MERMAID_SCALE_MIN/MAX/STEP`、`stepScale`、
  `clampScale` 落在 `webview-ui/mermaid.ts`（jump-bottom.ts 的可测纯函数先例），
  新测试 `test/mermaid-scale.test.ts`（注册进 `test/run.ts`）。
- **transform 陷阱**：`scale()` 不改布局，直接放 `overflow:auto` 不撑滚动区。缩放改为
  直接设 svg 自身 `width/height = viewBox×s`（mermaid SVG 的 viewBox 即自然尺寸），
  布局真实变大、滚动区真实撑开；放大态由容器 `data-scaled` 标记，CSS 以
  `max-width: none !important` 压过 mermaid 的内联 max-width。（实现期偏离本工票
  初稿的「sized wrapper + transform」方案——语义等价且省一层包装，见 Comments。）
- 拖拽平移：`Markdown` 根 div 新增 onMouseDown 委托 `closest(".md-mermaid-diagram")`，
  抓起始 scrollLeft/Top + 指针位，window mousemove/mouseup 调滚；拖拽中 `grabbing` 光标。
  滚轮永远是聊天滚动（不劫持）。

## Comments

**2026-12-03 实施（GLM）**：

- 红绿：`test/mermaid-scale.test.ts` 4 用例（网格步进/钳制/浮点吸收）先编译红（导出不存在）→ `mermaid.ts` 加 `MERMAID_SCALE_*` + `stepScale`/`clampScale` → 绿。
- **机制偏离记录**：本工单初稿写 sized wrapper + transform + getBoundingClientRect 测量；实现改为直接设 svg `width/height = viewBox×s`——同样是"布局撑开滚动区"的语义，但少一层包装、少一次测量，且天然矢量。scope 段已按实现改写。双轴审查（Standards 证据链 + Spec 逐项）均确认此偏离需回写文档而非改代码。
- 主题重渲保留缩放：`applyDiagramResult` 注入后按 `frame.dataset.scale` 复放（审查 (b) 项，与 Theme 决策自洽，保留）。
- 审查判断题处置：拖拽守卫与 +/− 解码在"事件委托 vs React"两轨各一份——仓库既有双轨架构（帧内 dangerouslySetInnerHTML 只能委托、全屏组件是 React 树），跨轨抽共享抽象加间接层，不做。
- `applySvgScale` 审查改名 `applyDiagramScale`（它同时置容器 data-scaled，旧名只提 svg 名不达意）。

**2026-12-03 交互改进（用户发起，grilling 四问确认）**：

- 删除头部百分比/重置按钮（`md-mermaid-reset` 整个移除，+/− 保留，回 100% 靠步进拧回）；`mermaidZoomReset` i18n 键 en/zh-cn 同删。
- 新增 Ctrl/Cmd+滚轮缩放，**对话框与全屏弹窗双面生效**，每格 25% 与按钮同一 0.5–4 网格。
- **passive 陷阱**：React 合成 onWheel 是 passive 的（React 17+ 根委托），preventDefault 无效——滚轮挂原生非 passive 监听（聊天帧挂现有 mermaid effect 内 root 上、随 cleanup 移除；全屏挂 body 上）；原生阶段 stopPropagation 同时拦住 jump-bottom 胶囊对 ctrl+滚轮的计数。
- 红绿：chat-render 两条断言改 doesNotMatch /md-mermaid-reset/ 与 /100%/ 先红（按钮仍在 markup）→ 删 decorate/applyFrameScale/handleClick 三处 reset 路径 + 双面滚轮 → 绿。
- 0.4.27 的 CHANGELOG 描述已过时（写有 percent 按钮）；归版按用户决策 bump 0.4.28 独立条目，0.4.27 原样归档不回改。

**2026-12-03 code-review 处置（双轴）**：

- Spec 轴真 bug 修复：全屏 wheel 初版只 preventDefault 未 stopPropagation——overlay 在 scroll-area 子树内，ctrl+滚轮仍冒泡到 React 根委托、app.tsx 胶囊照常计数（全屏内下滚两格即弹胶囊），违背「双面拦截」口径。补 stopPropagation（聊天帧侧本就正确）。原生监听行为 renderToStaticMarkup 不可测，以 review + 手动 E2E 为最近回归线。
- Standards 软违规修复：全屏用例第二处翻转断言补注释（新世界观 + 2026-12-03 出处），对齐 CODING_STANDARDS 翻断言注释要求。
- Spec 轴 (b) 边缘项经核实不成立：source 视图的图容器 display:none，不参与 hit-testing，ctrl+滚轮事件到不了它——guard 不会被命中，不改。
- Duplicated Code（两份 onWheel 的 ctrl 守卫+方向解码）与 Divergent Change（effect 兼管渲染+滚轮）：前者仓库已背书跨轨不抽共享抽象，后者程度轻且挂现有 effect 是设计选择，均不改。

**2026-12-03 步进收敛（用户验证 0.4.28 后反馈）**：

- 「一次的比例太大」：步进 25%→10%（`MERMAID_SCALE_STEP`），+/− 与 Ctrl+滚轮同网格随之变细；0.5–4 范围不变。版本号按用户指示保持 0.4.28 不变，CHANGELOG 0.4.28 条目措辞同步改为 10%（该版本尚未发布，如实描述随发行为）。
- 红绿：mermaid-scale 断言先改 10% 网格跑红（2 步进用例）→ 常量改 0.1 → 绿。
