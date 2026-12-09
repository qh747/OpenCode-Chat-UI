# Spec: reload 卡死修复 + 会话归档（reload-stuck-and-archive）

Status: ready-for-agent
日期：2026-12-09。来源：grilling 会话（`/grill-with-docs`，Q1–Q12 逐条确认），根因经代码与 opencode v2 上游契约双向核实。

## Problem Statement（用户视角）

1. 在会话执行的中途，在 VS Code 里执行 Reload Window（或同类命令）后，这个会话永久卡死：发送按钮停在"停止"态且点了无法取消，输入框上方三点一直闪烁，看起来像还在执行；新消息被扣进队列，队列里的"立即发送"也发不出去。除了新开一个会话，没有别的出路。
2. 会话历史里没法把不想再看到的会话收起来。历史菜单和 QuickPick 的每一行只有重命名 / 分叉 / 导出 / 删除，删除太重，而"先放着不看"没有出口。

## Solution（用户视角）

重载窗口后，面板立即回到空闲可输入状态：停止按钮变回发送，三点停止，新消息直接发送；被中断的回合在 Transcript 里留下已生成的半截回复，用户可自行重发。扩展不会再留下越积越多的后台 server 进程，多窗口之间也不会互相误杀。

会话历史里每一行都可以归档；归档后该会话默认不再出现在历史菜单与 QuickPick 中，归档当前正在看的会话则面板回到未创建会话的空态。归档是服务端事实，数据（Transcript）保留，不打断正在运行的回合。

## User Stories

1. 作为聊天用户，在执行中途 Reload Window 后，我要面板回到空闲可输入状态，这样我不用新开会话丢掉当前上下文。
2. 作为聊天用户，重载后发送按钮要变回"发送"而不是停在"停止"，这样我立刻知道会话停了。
3. 作为聊天用户，重载后输入框上方的三点不再闪烁，这样我不会误以为它还在执行。
4. 作为聊天用户，重载后我发的第一条消息要直接发送而不是被扣进队列，这样我不必再点"立即发送"。
5. 作为聊天用户，重载后若我点队列里的"立即发送"，它要真正发出去，而不是永远等待一个不会到来的回合结束事件。
6. 作为聊天用户，重载中断的回合要在 Transcript 里留下已生成的半截回复，这样我知道停在哪里、从哪继续。
7. 作为聊天用户，当前会话的停止按钮只在服务端真有本进程活跃回合时出现，这样我不会对着一个不存在的回合点取消。
8. 作为聊天用户，历史菜单里的行不再被残留的回合记录永久染成 working 绿，这样行颜色可信。
9. 作为聊天用户，重复 reload 或扩展宿主崩溃后，残留的 server 进程要在下次打开时被清掉，这样后台进程不会越积越多。
10. 作为多窗口用户，一个窗口 reload 不能杀掉另一个窗口正在用的 server，这样我的另一个窗口不会突然断连。
11. 作为使用外部 server（`opencode.serverUrl`）的用户，上述"是否在跑"的修复同样生效，这样我不必自管 server 也能受益。
12. 作为聊天用户，我要在历史菜单里对任意一行执行归档，这样能把不想看的会话收起来。
13. 作为 QuickPick 用户，我要在 `OpenCode: Session History` 的会话行上执行归档，这样两个入口行为一致。
14. 作为聊天用户，归档后该会话不再出现在历史菜单和 QuickPick 的默认列表里，这样列表只留我在意的会话。
15. 作为聊天用户，归档当前正在看的会话后，面板要回到尚未创建会话的空态，这样我不会停留在一个已归档会话里。
16. 作为聊天用户，允许归档正在运行的会话且不打断它的回合，这样"收起来"不等于"停掉"。
17. 作为聊天用户，归档不弹确认框，这样操作利落。
18. 作为聊天用户，归档不删除 Transcript，数据仍留在服务端，这样误归档不会丢内容。
19. 作为聊天用户，归档一个会话不改变其他会话的行位与日期分组（History order 不变），这样我靠位置记忆找会话不受影响。
20. 作为聊天用户，归档是服务端事实，桌面端 / CLI 等其他客户端的默认列表也不再显示它，这样归档跨客户端一致。
21. 作为中文界面用户，归档动作的文案是中文。
22. 作为维护者，busy 与历史行状态的唯一事实要是服务端的进程内活跃表（端点缺失时才回退 durable 时间戳），这样"进程已死但时间戳残留"的整类卡死不再出现。
23. 作为维护者，server 进程要有明确的归属登记与孤儿清理规则，这样回归测试能锁住"reload 不留孤儿"。

## Implementation Decisions

### Track 1：reload 卡死

- **busy 的唯一事实改为进程内活跃表**：服务端进程内活跃表优先；该端点不可用时才回退 `time.busy > time.idle` 的时间戳比较。ADR-0009 的核心结论被新 ADR（0017）取代，GLOSSARY 的 Row status 词条同步修订。
- **回合结束的 meta 刷新不参与 busy 重算**：该刷新只为 token/费用读数，若在服务端结算窗口内重算 busy 可能把它置回 true；因此只有全量 resync、开会话、回滚点变化这类权威路径重算 busy。
- **忙碌期低频 meta 轮询**：忙碌时每 2 秒静默刷新一次会话元信息（单飞、失败不弹错误横幅），作为结算窗口与旧 server 回退模式的自愈兜底；回合结束即停。
- **历史行状态同一派生规则**：blocked（等待用户）优先；活跃表可用时 working 只认活跃表，不再 OR 时间戳；活跃表不可用时才回退时间戳；失败态仍按回放 outcome。
- **server 归属**：Windows 上 PATH 命中的 npm `.cmd`/`.bat` shim 优先解析成真实可执行文件，作为直接子进程启动；Windows 用进程树终止作为兜底。
- **孤儿登记与清理**：按工作区记录每个自管 server 的 `{ pid, port, password, ownerPid }`（密码进 SecretStorage）。启动时逐条探测：不可达则丢弃；可达且 owner 进程仍活着视为另一个窗口的 server，保留；可达且 owner 已死则终止整棵进程树并丢弃。spawn 成功后登记，dispose 终止后注销；terminate 抛错的记录保留给下次清理。外部 server 不参与登记。
- **不复用旧 server、不续跑回合**：reload 一律中断旧回合（用户决策），不做端口+密码接管。已知代价见 Out of Scope。
- **本版之前留下的孤儿**：不做平台相关的进程枚举扫描，一次性手动清理（命令见 Further Notes）。

### Track 2：会话归档

- 归档调用服务端已有的 `PATCH` 会话归档字段（`archived: true`）；服务端没有独立 archive 端点。
- 历史菜单与 QuickPick 两处列表本来就只取未归档会话，无需新增查询参数。
- **入口**：webview 历史行的第 5 个内联动作 + QuickPick 的会话行按钮；两处文案进 i18n 中英两套。
- **不加 Session stamp**：归档与重命名 / 删除同族，动作目标就是行 id，不属于"用户当时正在看的会话"。
- **归档当前会话**：复用与"删除当前会话"相同的拆除语义（清消息 / 待答复 / 表单 / 子代理 / diff / 回合态，停轮询，清本工作区活动会话存储），落点为**尚未创建会话的空态**（用户决策 Q12a），而不是立刻新建一个空会话。
- **无取消归档入口**：不展示已归档行、不提供取消归档、不发成功通知（用户决策 Q7a）；数据保留在服务端，需要时由其他客户端恢复。
- **归档运行中的会话是允许的**：归档只是服务端标记，回合继续执行。
- **不主动刷新历史列表**：行内动作点完即关菜单，下次打开现拉；QuickPick 点完即隐藏。

### 文档

- 新增 ADR 0017：busy 以进程内活跃表为准、durable 时间戳仅作回退，取代 ADR-0009 的时间戳比较结论；拒绝"仅时间戳+轮询""两者 OR 合并""per-session busy 缓存"。
- GLOSSARY 新增 **Archived session** 词条，修订 **Row status**（working = 服务端报告的进程内活跃执行，已结束回合的 durable 时间戳不算）。

## Testing Decisions

- 好测试只测外部行为：纯函数输入输出、宿主控制器发出的快照/消息序列、webview 渲染与派发、server manager 的 spawn 缝。不窥探私有字段，不测实现细节。
- 复用既有接缝，不新增低价值接缝：
  - 会话状态派生纯函数层（先例：session 状态与排序/分桶的纯函数测试）；
  - 宿主控制器 harness（真控制器方法 + fake client + posted 快照记录；先例：session-meta、session-switch）；
  - server manager 既有 spawn 缝（可注入命令与 spawn 实现），孤儿清理注入 fake 登记表 / 探测 / 终止；
  - webview jsdom 渲染与派发（先例：history-menu）；
  - QuickPick 若已有 vscode stub 缝，则补按钮映射；没有就不硬造低价值接缝，以 code-review + 手工验证兜底。
- 全部先红后绿；新用例注册进测试入口。
- 复现配方：
  - reload 卡死：fake client 返回 `time.busy > time.idle` 但活跃表为空 → 全量 resync 后快照 `busy: false`，随后的发送直接走立即发送而不是入队。
  - 历史行：活跃表为空时进度条不再绿；blocked 仍优先。
  - 孤儿清理：可达且 owner 已死 → 终止；可达且 owner 活着 → 保留；不可达 → 丢弃。
  - 归档当前会话：宿主收到归档调用且快照被清空；历史菜单点击派发归档动作。
- 手工验证：长回合中 Reload Window → 面板恢复空闲、无残留 server；归档一行 → 重开菜单消失；归档当前会话 → 空态。
- 收尾：pre-commit 全量（lint / typecheck / test）+ `code-review` 双轴（Standards / Spec）。

## Out of Scope

- reload 后续跑或接管被中断的回合（不做旧 server 复用）。
- 队列持久化：队列是内存态，reload 前排队消息丢失，不修。
- 取消归档 UI、已归档列表、"显示已归档"开关、归档成功通知。
- 平台相关的通用进程扫描（历史孤儿一次性手动清理）。
- 多窗口共享同一个 server。
- 与桌面端 managed server 的 claim recovery 互操作。
- 跨进程执行 fencing（同一会话被两个进程同时执行的服务端级防护）。

## Further Notes

- **上游契约证据**：opencode v2 的 Session 契约（`specs/v2/session.md`）明确 `sessions.active()` 是"本进程拥有的 busy period 快照"，durable execution events / claims 只是历史与恢复记录、不是进程存活的证明；restart continuity 只在带 lifecycle 的 managed service 安装，且其注释明确 "unregistered servers sharing the database never sweep"。插件启动的是普通 server（无 lifecycle），所以新 server 既不恢复旧回合、也不清 claim。
- **根因链（2026-12-09 实测）**：Windows 上 PATH 命中的是 npm 的 `.cmd` shim，经 shell 启动后终止只杀 `cmd`，真实 server 变成孤儿（本机可见两个父进程已消失的 `serve --port` 进程）；reload 后新 server 的活跃表为空，但会话记录里的 `time.busy` 仍大于 `time.idle`；面板只在 ready / resync / 自身回合结束事件时重读元信息，旧进程的结束事件永远到不了新窗口 → 永久卡死。busy 同时驱动停止按钮、三点、入队与"立即发送"的等待，所以四处一起卡住。
- **一次性清理本版之前的孤儿（Windows）**：
  ```
  Get-CimInstance Win32_Process -Filter "name='opencode.exe'" |
    Where-Object { $_.CommandLine -match 'serve --port' } |
    ForEach-Object { taskkill /PID $_.ProcessId /T /F }
  ```
  不要按镜像名批量杀：桌面端的 managed server 是 `opencode-cli.exe ... serve --service`，杀它会影响桌面端。
- **已知代价**：reload 丢掉当前回合；半截助手消息保留，下一回合由服务端 orphan 清理失败遗留的 streaming 工具调用。
- **共享数据库的残余风险**：与本扩展并行的桌面端 managed server 重启时的 claim sweep 可能续跑本插件遗留的 claim（服务端设计，不在本批处理）。
- **测试接缝确认**：以上五处接缝即 grilling 时认可的方案；如需增减，改本 spec 后再进 `/to-tickets`。
