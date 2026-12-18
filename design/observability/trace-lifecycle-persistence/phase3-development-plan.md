# Trace 生命周期字段持久化：开发计划

Goal：让列表、详情、SQL 筛选和 OpenCode 会话完成上报共用同一份持久化生命周期信号。

1. `prisma/schema.prisma` 增加 `traceStatus` / `traceCompletedAt` / `traceStatusReason`；`scripts/init_opengauss.py` 的 Execution 列定义同步补齐，建表与 `ADD COLUMN` 共用同一份列表。
2. `data-service` 保存路径单点收敛状态，`Session.endTime` 与 Execution 三列同源；轻量投影补三列。
3. `getTraceLifecycle` 与 `execution-list-sql` 对齐读口径，`/api/observe/data` 使用 `trace_completed_at` 优先、`Session.endTime` 回退。
4. `session-complete` 同步后向对齐 `Execution.traceCompletedAt`，只取更晚值。
5. 回归：SQLite 真实读写断言三列落库与读回一致；状态筛选与 `getTraceLifecycle` 逐行对照；脚本级检查 OpenGauss 列定义与 schema 一致。
6. 更新 `docs/zh/reference/platform/api-and-contracts.md` 的执行状态口径，并在需求清单登记本文档。
