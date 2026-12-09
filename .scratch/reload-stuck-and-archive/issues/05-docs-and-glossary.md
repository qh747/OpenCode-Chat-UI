# 05: 文档与术语

**What to build:** 把本批的两条关键结论落进项目文档：新增 ADR 0017，记录"busy 以服务端进程内活跃表为准、durable 时间戳仅作端点缺失时的回退"，并取代 ADR-0009 的时间戳比较结论；GLOSSARY 新增 Archived session 词条，修订 Row status 的 working 定义。术语与 spec 一致，既有词条不被破坏。

**Blocked by:** 03、04

**Status:** resolved

- [x] ADR-0017 落盘：记录上下文、决策、被拒绝的方案（仅时间戳+轮询、两者 OR、per-session busy 缓存）与后果。
- [x] ADR-0009 标注为 superseded by ADR-0017。
- [x] GLOSSARY 新增 **Archived session**（只写领域语义，不含实现细节）。
- [x] GLOSSARY **Row status** 修订为：working = 服务端报告的进程内活跃执行，已结束回合的 durable 时间戳不算。
- [x] 与 `.scratch/reload-stuck-and-archive/spec.md` 的决策一致，既有 Domain 词条无回归。

## Answer

已实现并合入 `integration/reload-stuck-and-archive`（实现提交 `7a9af48`，代码审查修复 `c98bcf1`，最终合并 `955d714`）。

新增 `docs/adr/0017-busy-is-the-server-active-table.md`（活跃表为准、时间戳仅端点缺失回退；拒绝仅时间戳+轮询/OR/per-session 缓存），ADR-0009 标 superseded；GLOSSARY 新增 Archived session、修订 Row status。合并提交 `adfb3dd`。
