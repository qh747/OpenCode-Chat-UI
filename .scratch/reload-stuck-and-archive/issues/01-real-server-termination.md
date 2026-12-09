# 01: 真实 server 终止（reload 不留孤儿）

**What to build:** 在会话执行中途 Reload Window 后，旧的自管 server 必须随扩展宿主退出而真正终止，重载后本工作区只存在一个新的 server，不再出现父进程已消失的遗留进程。Windows 上 PATH 命中的 npm `.cmd`/`.bat` shim 优先解析成真实可执行文件、作为直接子进程启动；终止时兜底杀掉整棵进程树（覆盖 shim 路径与 server 拉起的子进程）。外部 server 不参与。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] Windows 上 PATH 只有 npm `.cmd` shim 时，自管 server 以真实可执行文件为直接子进程启动。
- [x] shim 解析失败时仍能启动（回退现有 shell 路径），且终止仍能杀掉真实 server。
- [x] 长回合中 Reload Window：重载后旧 server 进程不存在，本工作区只剩新 server。
- [x] 自管 server 的终止走进程树终止；既有连接、健康检查、外部 server 用例全绿。

## Answer

已实现并合入 `integration/reload-stuck-and-archive`（实现提交 `5d5ff6b`，代码审查修复 `c98bcf1`，最终合并 `955d714`）。

Windows 上 PATH 命中的 npm `.cmd`/`.bat` shim 解析为真实 exe 并以直接子进程启动（`shell:false`）；解析失败回退 shell。Windows 终止统一走进程树（`taskkill /T /F`），失败/非 Windows 保留 SIGTERM→SIGKILL。新增 `test/server-shim.test.ts`，扩展 manager 用例。合并提交 `916a9fc`。
