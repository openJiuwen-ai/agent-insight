/*
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

import { getTraceLifecycle } from '@/lib/observe/trace-lifecycle';

const require = createRequire(import.meta.url);
const { mapWorkBuddyTrace } = require('../scripts/workbuddy-collector/mapper.cjs');
const { canonicalEventsToOtlp } = require('../scripts/agent-trace-collectors/shared/trace-transport.cjs');
const { aggregateWorkBuddyOtelTraceEvents } = require('../src/lib/ingest/otel/adapters/workbuddy.ts');
const { normalizeClaudeOtlpTraces } = require('../src/lib/ingest/claude-otel/otlp-json.ts');

type WorkBuddySpan = {
  traceId: string; spanId: string; parentId?: string | null; name: string; type: string;
  agentName?: string; startedAt: string; endedAt?: string; status?: string;
  toolInput?: string; toolOutput?: string;
};

type WorkBuddyTraceDoc = {
  trace: { traceId: string; name: string; startedAt: string; endedAt?: string; status?: string };
  spans: WorkBuddySpan[];
  complete?: boolean;
};

const now = Date.parse('2026-12-08T12:00:00Z');

/** 构造一条最小 WorkBuddy trace 文档；error 用 trace.status 表达根 span 失败。 */
function traceDoc(overrides: {
  traceId: string;
  start: string;
  status?: string;
  complete?: boolean;
  prompt?: string;
  completion?: string;
}) {
  const trace = {
    traceId: overrides.traceId,
    name: 'cli',
    startedAt: overrides.start,
    endedAt: overrides.status === 'running' ? undefined : new Date(Date.parse(overrides.start) + 3_000).toISOString(),
    status: overrides.status ?? 'ok',
  };
  const doc: WorkBuddyTraceDoc = {
    trace,
    spans: [
      {
        traceId: overrides.traceId,
        spanId: `${overrides.traceId}-agent`,
        parentId: null,
        name: 'cli',
        type: 'agent',
        agentName: 'cli',
        startedAt: overrides.start,
        endedAt: trace.endedAt,
        status: overrides.status === 'error' ? 'error' : 'ok',
      },
      {
        traceId: overrides.traceId,
        spanId: `${overrides.traceId}-gen`,
        parentId: `${overrides.traceId}-agent`,
        name: 'generation',
        type: 'generation',
        startedAt: overrides.start,
        endedAt: trace.endedAt,
        status: overrides.status === 'error' ? 'error' : 'ok',
        toolInput: JSON.stringify([{ role: 'user', content: [{ type: 'text', text: `<user_query>${overrides.prompt ?? '问题'}</user_query>` }] }]),
        toolOutput: JSON.stringify([{
          model: 'hy4-preview',
          choices: [{ message: { role: 'assistant', content: overrides.completion ?? '回答' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }]),
      },
    ],
  };
  if (overrides.complete === false) doc.complete = false;
  return doc;
}

function aggregate(docs: WorkBuddyTraceDoc[], sessionId: string) {
  const canonical = docs.flatMap((doc) => mapWorkBuddyTrace(doc, { sessionId }));
  const otlp = canonicalEventsToOtlp(canonical, { framework: 'workbuddy', redactLocalPaths: false });
  // 必须落在 10 分钟静默阈值内，否则 lifecycle 会（正确地）判 timed_out，
  // 那样验的就不是「最新一轮还在跑」，而是超时分支了。
  const events = normalizeClaudeOtlpTraces(otlp, { receivedAt: '2026-12-08T11:59:00.000Z' });
  return aggregateWorkBuddyOtelTraceEvents(sessionId, events);
}

test('[bug1] 根 span 失败的 trace 聚合为 failed，且无完成时间时 lifecycle 不会洗成 success', () => {
  const record = aggregate([traceDoc({ traceId: 'err-1', start: '2026-12-08T11:00:00Z', status: 'error' })], 'sess-err');
  assert.ok(record);

  // 适配器层：失败必须显式表达，不能落成 success。
  assert.equal(record.trace_status, 'failed', '聚合结果必须保留 failed');

  // 读路径：即使 Session 里没有 endTime（失败 trace 未写完成时间），也不能因为「缺完成时间」
  // 就退回 running —— 失败信号比时间推断优先。
  const lifecycle = getTraceLifecycle(null, { ...record, trace_status: record.trace_status }, now);
  assert.equal(lifecycle.traceStatus, 'failed', 'API 状态必须与聚合结果一致');
});

test('[bug1] 失败 trace 一旦完成时间落库，读路径仍判 failed 而不是 success', () => {
  const record = aggregate([traceDoc({ traceId: 'err-2', start: '2026-12-08T11:00:00Z', status: 'error' })], 'sess-err2');
  assert.ok(record);
  assert.equal(record.trace_status, 'failed');
  // 有完成时间的路径：不能因为 completedAt 存在就无条件判 success。
  const lifecycle = getTraceLifecycle(record.trace_completed_at, { ...record, trace_status: 'failed' }, now);
  assert.equal(lifecycle.traceStatus, 'failed');
});

test('[bug2] 最新一轮中断时，读路径不得沿用上一轮的完成时间判 success', () => {
  const success = aggregate([traceDoc({ traceId: 'ok-1', start: '2026-12-08T11:00:00Z', prompt: '第一轮' })], 'sess-mix');
  assert.equal(success.trace_status, 'success');
  const previousEndTime = success.trace_completed_at;
  assert.ok(previousEndTime, '第一轮应当写完成时间');

  // 第二轮：同一会话，尚未收尾（采集中断上报）。
  const incomplete = aggregate([
    traceDoc({ traceId: 'ok-1', start: '2026-12-08T11:00:00Z', prompt: '第一轮' }),
    traceDoc({ traceId: 'running-2', start: '2026-12-08T11:05:00Z', status: 'running', complete: false, prompt: '第二轮' }),
  ], 'sess-mix');
  assert.ok(incomplete);
  assert.equal(incomplete.trace_status, 'running');
  assert.equal(incomplete.trace_completed_at, null, '最新一轮未收尾，不应给出完成时间');

  // 关键回归：如果保存层没有清掉 Session 里第一轮的 endTime，读路径拿到的就是旧值 → success。
  const staleRead = getTraceLifecycle(previousEndTime, { ...incomplete }, now);
  assert.equal(staleRead.traceStatus, 'success', '这里必须仍是 success —— 证明仅靠记录本身无法纠正，必须清 Session.endTime');

  // 清掉旧 endTime 后，读路径才与聚合结果一致。
  // 注意 lastIngestedAt：聚合结果不带它（由保存层写入），这里显式补上「刚刚收到」，
  // 否则 lifecycle 会回退到 trace 起始时间，正确但会判成 timed_out（那是另一条分支）。
  const correctedRead = getTraceLifecycle(null, { ...incomplete, lastIngestedAt: '2026-12-08T11:59:00.000Z' }, now);
  assert.equal(correctedRead.traceStatus, 'running', '清除旧完成时间后状态必须与聚合一致');
});

test('[bug3] 同一 trace 在补采前后使用同一 sessionId，不会派生两条记录', () => {
  // 首次：降级归属（心跳未到）。
  const degradedId = 'wb-degraded-host-1234-trace-abc';
  const first = aggregate([traceDoc({ traceId: 'trace-abc', start: '2026-12-08T11:00:00Z', status: 'running', complete: false })], degradedId);
  assert.ok(first);

  // 补采：如果沿用首次归属，则应落在同一个 task_id 上，保存层按 task_id 归一化到同一条记录。
  const second = aggregate([traceDoc({ traceId: 'trace-abc', start: '2026-12-08T11:00:00Z', prompt: '问题' })], degradedId);
  assert.ok(second);

  assert.equal(first.task_id, second.task_id, '补采必须落在同一会话');
  assert.equal(first.task_id, degradedId);
});
