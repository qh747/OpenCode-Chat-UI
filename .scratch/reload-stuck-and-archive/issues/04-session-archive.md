# 04: 会话归档

**What to build:** 历史菜单的每一行和 QuickPick 的每一行都能归档；归档调用服务端已有的归档字段，归档后该会话默认从两个列表消失。归档当前正在看的会话时，面板回到尚未创建会话的空态（清本工作区活动会话存储，复用与"删除当前会话"相同的拆除语义），而不是留在已归档会话里。归档是服务端事实：不删除 Transcript、不打断正在运行的回合、不弹确认框、不发成功通知；本客户端不提供取消归档入口。归档不主动刷新历史列表（点完即关，下次打开现拉）。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] webview 历史行可归档；关闭再打开菜单，该行不再出现。
- [x] QuickPick 会话行可归档；重新打开后该会话不再出现。
- [x] 归档当前会话：面板清空到未创建会话的空态，发送下一条消息时才懒创建；活动会话存储被清。
- [x] 归档非当前会话：当前面板与消息流不受影响，其他会话的行位与日期分组不变（History order 不变）。
- [x] 归档运行中的会话不打断其回合。
- [x] 归档无确认框、无成功通知；无取消归档入口；中英文案正确。
- [x] 归档动作以行 id 为目标、不带会话戳（与重命名 / 删除同族）。
- [x] 历史菜单派发与宿主归档调用的新增用例、既有 history-menu 用例全绿。

## Answer

已实现并合入 `integration/reload-stuck-and-archive`（实现提交 `8208af5`，代码审查修复 `c98bcf1`，最终合并 `955d714`）。

历史菜单第 5 个内联动作 + QuickPick 会话行归档，调用 `patchSession(id,{archived:true})`；抽出 `forgetSession`/`teardownCurrentSession` 供删除/删除事件/归档共用，归档当前会话落为未创建空态并清活动会话存储；非当前会话不动面板与队列。无确认/通知/取消归档；i18n 中英补齐。新增 `test/session-archive.test.ts`、history-menu 用例。合并提交 `ff7e1a3`。
