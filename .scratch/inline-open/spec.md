# Spec: 行内代码 Ctrl/Cmd 点击在编辑器打开路径

日期：2026-12-08。来源：plan 规划文件自动显示特性的三轮真机迭代（本地历史，未推送）——用户最终定案只保留手动链路，自动触发机制整体放弃后在本干净基线重建本特性。

## 背景（历史备忘）

本特性此前与"plan 规划完成后自动显示规划文件"机制一起开发过三轮（切出导出 → 回合镜像 → 回合结束扫描挂 fetch），全部未推送、已在 2026-12-08 按 `git reset --hard 846b09c` 撤销并重建。撤销原因：自动触发在真机复测中持续产生边界问题（陈旧构建实例、SSE 晚到竞态、服务端坏快照放大重试噪音），用户定案**只保留手动链路**。被放弃机制的关键技术结论记录于此（整句为外部系统行为，依据前轮 2.4.5 二进制提取与本机 WAL 实录，证据等级 A；本轮未复验，机制已弃仅作背景）：opencode v2 无"规划完成"信号与默认规划文件产物（plan 是只读 agent，正文即聊天消息；`~/.opencode/plan/` 是服务端给 plan agent 的唯一写豁免目录）；streaming 版 tool part 的 `input` 是 JSON 字符串、completed 版是对象。

## 决策

1. **Ctrl/Cmd+点击行内代码 → 编辑器打开该路径**：`Markdown.tsx` `decorate()` 给行内 code 打 `md-inline-code` 类（fenced 永不打标——无语言 fenced 重包时强制 `md-fenced` 类）；委托点击 `ctrlKey||metaKey` 命中行内 code（`closest("pre")` 排除）→ 新 wire `openPath` → host `openPathFromChat`：解析尾部 `:行号`（可带 `:end`，尾锚正则使 Windows 盘符冒号不误伤）、`~` 展开、相对路径 `resolveFileUri` 锚定工作区，内联 stat 门控（not-found 静默，**目录静默**——目录不可作为文档打开，意外报错按存在处理——沿用 revert 既有语义），命中则 `openFile(absolute, start, end)`。
2. **悬浮手型 host 异步校验（修订 2026-12-08）**：形状启发式（含分隔符/~ 才给手型）被真机复测两次击穿——目录（尾分隔符可判但无尾分隔符的目录不可判）有手型且点击报"无法读取实际上是目录的文件"；裸文件名可 Ctrl+点击打开却无手型；含路径的命令文本（如 `… out/tests.cjs`）有手型却打不开。改定：decorate 只打 `md-inline-code`（不再打 md-openable）；渲染后 Markdown 的 effect 收集本段候选路径批量发 `validatePaths` wire，host 逐个 `resolveChatPath` + stat——**存在且非目录才 ok**（目录/不存在/not-found/意外报错均否，校验宁可漏亮）——`pathValidation` 按 path 原样回传，reducer 幂等合并进 `pathOk`；Markdown 的 effect 对命中的 span 补 `md-openable` 类（`cursor: pointer`），app 级 ref 去重防重复请求。三类案例全对：目录无手型且点击静默、裸文件名有手型可开、命令文本无手型点击静默。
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

## Comments

### 2026-12-08（异步校验修订轮）

- 真机复测三类误判实录（用户报告）：①目录 `~/.opencode/plan/` 悬浮有手型、点击报"无法读取实际上是目录的文件"；②裸文件名（如 `package.json`）悬浮无手型、Ctrl+点击却能打开；③含路径的命令文本悬浮有手型、点击静默。形状启发式无法兼得，定案 host 异步校验。
- 实现要点：`resolveChatPath` 共享解析（openPath/validatePaths 同源）；validatePaths 不带会话戳、结果按 path 幂等合并（无 requestId——按 path 合并天然幂等，协议更简）；app 级 `validatedPaths` ref 去重；点亮走 DOM 后处理（同 mermaid 填充模式，effect 依赖 html+pathOk）。
- 明确保留取舍：会话级路径缓存不复验——模型后写的文件在下一条消息渲染时点亮；校验宁可漏亮（意外 stat 报错按不存在）。

### 2026-12-08（异步校验审查轮）

- 双轴审查修复：①**false 不黏**——reducer 只把 ok=true 合入 pathOk，false 保持 undefined 交由下条消息复验（流式期间早校验的半截路径原会永久黏住不亮）；②复验时序——去重清除放渲染体（React 子组件 effect 先于父执行，effect 里清会晚一拍），新消息（消息数增长）同步解除非 ok 路径的去重；③`statChatPath` 判别联合收口 openPath/validatePaths 的 stat 形状（found/missing/error 三态，报错语义分叉保留在调用侧：点击侧意外报错按存在处理，校验侧一律否）；④测试桩 FileType 对齐真值（File=1/Directory=2，原 File:0 注释失实）；⑤`":5"` 空路径静默直测。
- 明确不做（边界追加）：**用户消息**的行内 code 不参与校验/点亮——UserMessage 渲染不经过 Markdown，无点击 hook（如需另行立项）。
- 良性偏差追记：esbuild charset utf8 为本特性的基建修补（见实施点）。
