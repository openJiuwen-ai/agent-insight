# Trace 生命周期字段持久化：需求设计

## 字段

| 列 | 类型 | 含义 |
|---|---|---|
| `traceStatus` | `String?` | 本轮归一化状态：`running` / `success` / `failed` / `timed_out`，未知为 NULL |
| `traceCompletedAt` | `DateTime?` | 本轮真实结束时刻。`Session.endTime` 由它派生；未收尾时保持 NULL |
| `traceStatusReason` | `String?` | 判定依据：`root-span-error` / `missing-completion-signal` / `session-ended` / `inactivity-timeout` 等 |

三列都可空，存量记录无需回填。`timed_out` 是读时状态，超时判定不写入 `traceStatus`，收到新上报后自动恢复 `running`。

## 写入

- adapter 聚合时给出 `trace_completed_at`、`trace_status`、`trace_status_reason`；未给出时由保存路径推导。
- `saveExecutionRecord` 是唯一收敛点，按顺序执行：
  1. 完成时间有效且不早于显式 `trace_started_at` 才落库；
  2. `trace_status` 在白名单内原样落库，否则有完成时间记 `success`、无完成时间记 NULL；
  3. 明确 `running` 且无完成时间时撤回上一轮 `Session.endTime`，其他情况不清空历史结束时间；
  4. `Session.endTime`、Execution 三列、SQL 筛选全部由这一次收敛结果派生。
- OpenCode `POST /api/ingest/opencode/session-complete` 是会话级补写：只把 root Execution 的 `traceCompletedAt` **往后推**（取更晚值），不改 `traceStatus`、不回退已有完成时间；同时写 `Session.endTime`，保证回退口径不落后。
- `lastIngestedAt` 只在统一采集保存路径取 max，普通读取、打标、评测都不刷新计时。

## 读取

- TS：`getTraceLifecycle(COALESCE(traceCompletedAt, Session.endTime), record)`
  - 有完成时间：持久化 `failed` 或已知失败信号优先，否则 `success`，reason=`session-ended`；
  - 无完成时间：持久化 `failed` 原样返回；否则 `now - lastIngestedAt >= 600000` 判 `timed_out`，否则 `running`。
- SQL：`execution-list-sql` 使用同一个 `COALESCE(e."traceCompletedAt", s."endTime")` 和同序 CASE，保证状态筛选与列表同源。
- 轻量投影（`fields=light`）必须包含三列，否则 light 路径会退回只认 `endTime` 的旧口径。

## 升级路径

- SQLite：`prisma/schema.prisma` 增加可空列，`prisma db push` 原地升级，不重建、不清空数据。
- OpenGauss：`scripts/init_opengauss.py` 的 `TABLE_DEFINITIONS["Execution"]["columns"]` 同时服务建表与 `ADD COLUMN`。已有库只补缺失列，**不修改已存在列的类型**；三列必须与 schema 同名同类型，否则通用写入（`upsertExecution` 动态拼列）会因列不存在直接报错。
- 初始化脚本不是完整迁移框架：类型升级仍需人工 `ALTER TABLE ... ALTER COLUMN ... TYPE`，脚本注释中已写明。

## 存量记录规则

- NULL 视为未知，不回填；读路径按时间推断，行为与改动前一致。
- `traceStatus='running'` 且无完成时间不是坏数据，可能是真正的未收尾轮次，读侧交给超时规则收敛。
- 字段只增不改，不删除、不重写原始 Trace 与 interactions。
