# Spec: 行内代码 Ctrl/Cmd 点击在编辑器打开路径

日期：2026-12-08。来源：plan 规划文件自动显示特性的三轮真机迭代（本地历史，未推送）——用户最终定案只保留手动链路，自动触发机制整体放弃后在本干净基线重建本特性。

## 背景（历史备忘）

本特性此前与"plan 规划完成后自动显示规划文件"机制一起开发过三轮（切出导出 → 回合镜像 → 回合结束扫描挂 fetch），全部未推送、已在 2026-12-08 按 `git reset --hard 846b09c` 撤销并重建。撤销原因：自动触发在真机复测中持续产生边界问题（陈旧构建实例、SSE 晚到竞态、服务端坏快照放大重试噪音），用户定案**只保留手动链路**。被放弃机制的关键技术结论记录于此（整句为外部系统行为，依据前轮 2.4.5 二进制提取与本机 WAL 实录，证据等级 A；本轮未复验，机制已弃仅作背景）：opencode v2 无"规划完成"信号与默认规划文件产物（plan 是只读 agent，正文即聊天消息；`~/.opencode/plan/` 是服务端给 plan agent 的唯一写豁免目录）；streaming 版 tool part 的 `input` 是 JSON 字符串、completed 版是对象。

## 决策

1. **Ctrl/Cmd+点击行内代码 → 编辑器打开该路径**：`Markdown.tsx` `decorate()` 给行内 code 打 `md-inline-code` 类（fenced 永不打标——无语言 fenced 重包时强制 `md-fenced` 类）；委托点击 `ctrlKey||metaKey` 命中行内 code（`closest("pre")` 排除）→ 新 wire `openPath` → host `openPathFromChat`：解析尾部 `:行号`（可带 `:end`，尾锚正则使 Windows 盘符冒号不误伤）、`~` 展开、相对路径 `resolveFileUri` 锚定工作区，`fileOnDisk` stat 门控（not-found 静默，其余报错按存在处理——沿用 revert 既有语义），命中则 `openFile(absolute, start, end)`。
2. **悬浮手型仅路径形状**：code 内容含路径分隔符（`\`/`/`）或 `~` 开头的行内 code 追加 `md-openable` 类（`cursor: pointer`）；命令类代码保持文本光标不误导。点击侧 stat 门控兜底，误点静默。
3. **/plan-file 一键生成**：客户端斜杠命令（/ 菜单双语描述），选中即发送固定提示词（zh："把当前会话已确定的规划写成一个规划文件，保存到 ~/.opencode/plan/ 目录，文件名用简短主题命名。写完告诉我文件路径。" + en 同义）——模型写文件后由用户 Ctrl+点击打开。与 Ctrl+点击配对成完整手动链路。
4. **激活日志**：extension activate 时输出通道打扩展版本号——此前"装了新构建却在跑旧实例"的排障教训。

## 验证

- `test/open-path.test.ts`：openPath 五用例（绝对+行号、缺失静默、相对锚定、盘符不误伤、~ 展开）+ /plan-file 分发。
- `test/inline-code-click.test.tsx`：jsdom Ctrl+click 发 openPath、普通点击不发。
- `test/chat-render.test.ts`：行内打标、路径形状手型类、命令类不打手型、fenced/bare 永不打标。
- 全量 typecheck/lint/测试；真机复测见 CHANGELOG 0.4.29。

## Comments

### 2026-12-08

- 干净基线（846b09c）重建完成：TDD 红（打标缺失/openPath 缺失/点击未接线）→ 实现 → 全量通过。
- 明确不做：自动显示（用户定案）；终端选中内容进 @ 上下文（稳定 API 读不到终端选中，剪贴板间接通道被用户否决，留待官方 API）。

## Comments

### 2026-12-08（审查修复轮）

- 双轴审查修复：openPath case 包 safeCall（openTextDocument 对不可读文件的 reject 原会成 unhandled rejection）；/plan-file 测试断言加强为逐字比对；背景句证据等级标注扩展覆盖整句外部结论（Standards 问题 B）。
- esbuild.mjs 四处 `charset: "utf8"` 属本提交的基建修补（默认 ascii 输出的 `\u{...}` 转义会让 Node 错误装饰器的 acorn 窒息、吞掉 ERR_* 断言错误），非 spec 决策项——在此追记以免遗漏。
- 明确保留的取舍：裸 `~` 也显示手型但点击静默（spec 决策 1 字面）；/plan-file 提示词逐字锁定。
