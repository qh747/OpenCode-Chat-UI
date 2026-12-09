# 02: 启动时清理残留孤儿

**What to build:** 每次自管 server 启动成功后，按工作区登记它的 `{ pid, port, password, ownerPid }`；下次激活时在 spawn 之前逐条探测旧登记：端口不可达则丢弃记录；可达且 owner 进程仍活着（另一个窗口的 server）则保留；可达且 owner 已死则终止整棵进程树并丢弃。正常 dispose 终止后注销自己的登记；终止抛错则保留给下次清理。登记记录不会无限增长，多窗口同工作区互不误杀。外部 server 不参与登记与清理。

**Blocked by:** 01（复用 01 的进程树终止机制与 spawn 记录写入）

**Status:** resolved

- [x] 扩展宿主被强杀后再激活：遗留的 server 被探测到并终止，本工作区只剩新 server。
- [x] 另一个同工作区窗口的 server 仍在运行时不被终止，其登记保留。
- [x] 端口无响应的过期登记被丢弃，且激活被短探测超时保护、不被明显拖慢。
- [x] 正常 dispose 后自己的登记被注销；终止失败的登记保留，下次 sweep 仍能清理。
- [x] 外部 server（`opencode.serverUrl`）不写登记、不参与清理。
- [x] 单测覆盖三种探测结果、登记读写与 dispose 注销（注入 fake 登记表 / 探测 / 终止）。

## Answer

已实现并合入 `integration/reload-stuck-and-archive`（实现提交 `cd44b43`，代码审查修复 `c98bcf1`，最终合并 `955d714`）。

新增 `src/server/orphans.ts`：自管 server spawn 后按工作区登记 `{pid,port,ownerPid}`，密码只进 SecretStorage；下次 spawn 前逐条探测（500ms/条、2000ms 总上限），不可达丢弃、owner 活着保留、owner 已死终止整树并丢弃；dispose 确认终止才注销，未确认保留。外部 server 不登记不清理。9 个新用例。合并提交 `6fbe50d`。
