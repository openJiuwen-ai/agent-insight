# Trace 生命周期字段持久化：需求分析

## 问题

列表与详情原先只能从 `Session.endTime` 推断执行状态，等于只区分「有结束时间 / 没有结束时间」。两类本轮事实因此在持久化层丢失：

- **本轮失败但已收尾**：根 span error、`agent-process-exit`、`opencode-session-error`、`goal_plus_pi_session_failed`。它们没有额外的完成时间可推断，只看 `endTime` 会把失败洗成 success。
- **本轮明确未收尾**：WorkBuddy JSONL 中断轮次会带着上一轮的 `Session.endTime`，读路径继续判 success。

同时，TS 读路径、轻量列表 SQL 和状态筛选各算一遍，口径漂移后会出现「列表显示 failed、按 failed 筛不到」。OpenCode `session-complete` 上报的结束时间晚于 Trace 落库时间，只写 `Session.endTime` 时不会反映到读路径优先读取的字段。

## 需求

1. Execution 持久化三个可空列：`traceStatus`、`traceCompletedAt`、`traceStatusReason`。
2. 写侧单点收敛：`saveExecutionRecord` 把 adapter 原始信号收敛成落库口径，`Session.endTime`、Execution 三列、SQL 筛选同源。
3. 读侧单一口径：完成时间优先取 `traceCompletedAt`，`Session.endTime` 只作回退；失败信号优先于时间推断；无完成时间且十分钟无上报判 `timed_out`。
4. 双存储兼容：SQLite 走 `prisma db push`；OpenGauss 由 `scripts/init_opengauss.py` 建表与 `ADD COLUMN` 同步新增。
5. 存量记录不回填、不迁移：字段缺失或为 NULL 时退化为原有的时间推断规则。

## 非目标

- 不新增前端字段或交互，只让既有「执行状态」有可靠数据源。
- 不重新计算历史 Trace 的生命周期。
- 不引入独立迁移框架或在线 DDL 编排。
