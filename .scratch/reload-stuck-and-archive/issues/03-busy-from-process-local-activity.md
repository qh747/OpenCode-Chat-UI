# 03: reload 后会话回到空闲

**What to build:** "会话是否在跑"以服务端进程内活跃表为准；该端点不可用时才回退 durable 时间戳比较。全量 resync、打开会话、回滚点变化这类权威路径重算 busy；回合结束的元信息刷新（token/费用）不重算 busy，避免结算窗口把它置回 true。忙碌期每 2 秒静默刷新一次元信息（单飞、失败不弹错误横幅），作为结算窗口与旧 server 回退模式的自愈兜底。历史菜单的行状态采用同一规则：等待用户（blocked）优先，活跃表可用时 working 只认活跃表，失败态仍按 outcome。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 复现：会话记录显示 `time.busy > time.idle` 但进程内活跃表为空 → 全量 resync 后快照 `busy: false`，停止按钮变回发送、三点停止。
- [x] 同场景下发送不再入队而直接立即发送。
- [x] 活跃表包含该会话时 `busy: true`，停止按钮出现。
- [x] 活跃表端点报错或缺失时回退时间戳比较（旧行为）；回合真正结束后 2 秒轮询能自愈。
- [x] 回合结束的元信息刷新不会把 busy 置回 true。
- [x] 历史行：活跃表为空时不再显示 working；blocked 仍优先；failed/interrupted 仍按 outcome。
- [x] 忙碌期轮询失败不产生错误横幅，回合结束即停；既有 session-meta / session-switch / queue 用例全绿。

## Answer

已实现并合入 `integration/reload-stuck-and-archive`（实现提交 `13d142d`，代码审查修复 `c98bcf1`，最终合并 `955d714`）。

busy 改为活跃表唯一事实：`readActiveSessionIDs` 三态（null=端点不可用，空 Set=确实空闲），`isSessionBusy` 活跃表优先、null 才回退时间戳；仅 `fullResync`/`createSession`/`rewindTo` 等权威路径重算 busy，回合结束 meta 刷新不重算；忙碌期 2s 单飞静默轮询、回合结束即停；历史行同规则并删除 `this.busy` 注入。新增 `test/busy-activity.test.ts`，按语义反转规则翻转 sessions/session-meta 断言。合并提交 `f80de9c`。
