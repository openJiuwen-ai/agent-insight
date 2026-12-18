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

/**
 * 第 5 轮评审的三条 P2 端到端回归：全部走「保存 → 真实 /api/observe/data 读取」，
 * 与评审给出的复现路径一致，而不是只测聚合函数。
 *
 * 1. 失败状态入库后变成成功（持久化丢失失败信号 + SQL 筛选口径不一致）
 * 2. 最新轮次中断时，会话仍显示上一轮的成功状态（旧 Session.endTime 未清）
 * 3. 补采时会话归属变化，同一条 trace 出现两条记录
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { mapWorkBuddyTrace } = require('../scripts/workbuddy-collector/mapper.cjs');
const { canonicalEventsToOtlp } = require('../scripts/agent-trace-collectors/shared/trace-transport.cjs');

type WorkBuddySpan = {
  traceId: string; spanId: string; parentId?: string | null; name: string; type: string;
  agentName?: string; startedAt: string; endedAt?: string; status?: string;
  toolInput?: string; toolOutput?: string;
};

/** 采集端读到的 trace 文档（JSONL 事件合并后的 canonical 形状）。 */
type WorkBuddyTraceDoc = {
  trace: {
    traceId: string; name: string; startedAt: string;
    endedAt?: string; status?: string;
  };
  spans: WorkBuddySpan[];
  complete?: boolean;
};

type Env = {
  root: string;
  // 直接用 prismaRaw 的真实类型，不要手写收窄签名（Prisma 的泛型 Args 收不窄）。
  db: typeof import('@/lib/storage/prisma')['prismaRaw'];
};

async function bootstrap(): Promise<Env> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-r5-'));
  const databasePath = path.join(root, 'test.db');
  fs.writeFileSync(databasePath, '');
  delete process.env.DB_HOST;
  process.env.DATABASE_URL = `file:${databasePath}`;
  delete process.env.AGENT_INSIGHT_DATA_DIR;
  process.env.AGENT_INSIGHT_HOME = path.join(root, 'data');
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate'], {
    env: process.env, stdio: 'pipe',
  });
  const { prismaRaw } = await import('@/lib/storage/prisma');
  return { root, db: prismaRaw };
}

/** 把一条 WorkBuddy trace 文档变成平台记录（与采集端 → OTLP → adapter 的真实路径一致）。 */
async function toRecord(doc: WorkBuddyTraceDoc, sessionId: string) {
  const { normalizeClaudeOtlpTraces } = await import('@/lib/ingest/claude-otel/otlp-json');
  const { aggregateOtelTraceEvents } = await import('@/lib/ingest/otel/aggregate');
  const canonical = mapWorkBuddyTrace(doc, { sessionId });
  const otlp = canonicalEventsToOtlp(canonical, { framework: 'workbuddy', redactLocalPaths: false });
  const events = normalizeClaudeOtlpTraces(otlp, { receivedAt: new Date().toISOString() });
  const record = aggregateOtelTraceEvents(sessionId, events);
  assert.ok(record, '聚合必须产出记录');
  return record!;
}

function traceDoc(opts: {
  traceId: string;
  start: string;
  status?: 'ok' | 'error' | 'running';
  complete?: boolean;
  prompt?: string;
}) {
  const endedAt = new Date(Date.parse(opts.start) + 3_000).toISOString();
  const doc: WorkBuddyTraceDoc = {
    trace: { traceId: opts.traceId, name: 'cli', startedAt: opts.start, endedAt: opts.status === 'running' ? undefined : endedAt, status: opts.status ?? 'ok' },
    spans: [
      { traceId: opts.traceId, spanId: `${opts.traceId}-agent`, parentId: null, name: 'cli', type: 'agent', agentName: 'cli', startedAt: opts.start, endedAt, status: opts.status === 'error' ? 'error' : 'ok' },
      {
        traceId: opts.traceId, spanId: `${opts.traceId}-gen`, parentId: `${opts.traceId}-agent`, name: 'generation', type: 'generation',
        startedAt: opts.start, endedAt, status: opts.status === 'error' ? 'error' : 'ok',
        toolInput: JSON.stringify([{ role: 'user', content: [{ type: 'text', text: `<user_query>${opts.prompt ?? '问题'}</user_query>` }] }]),
        toolOutput: JSON.stringify([{ model: 'hy4-preview', choices: [{ message: { role: 'assistant', content: '回答' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }]),
      },
    ],
  };
  if (opts.complete === false) doc.complete = false;
  return doc;
}

async function readObserve(query: string) {
  const { GET } = await import('@/app/api/observe/data/route');
  const res = await GET(new Request(`http://localhost/api/observe/data?${query}`));
  assert.equal(res.status, 200);
  return res.json();
}

test('WorkBuddy 第 5 轮评审：三条 P2 在真实保存 + 读取路径上闭环', async (context) => {
  const env = await bootstrap();
  context.after(async () => {
    await env.db.$disconnect();
    fs.rmSync(env.root, { recursive: true, force: true });
  });
  const { saveExecutionRecord } = await import('@/lib/storage/data-service');

  await context.test('[P2-1] 失败 trace 保存后，API 状态与 SQL 筛选都必须是 failed', async () => {
    const taskId = 'wb-failed-case';
    const record = await toRecord(traceDoc({ traceId: taskId, start: '2026-12-08T11:00:00Z', status: 'error', prompt: '会失败的提问' }), taskId);
    assert.equal(record.trace_status, 'failed', '聚合层必须是 failed');
    await saveExecutionRecord(record);

    // 直接读记录：状态与列表口径必须一致
    const rows = await readObserve(`taskId=${taskId}&skipAutoEvalReady=1&fields=light`);
    assert.equal(Array.isArray(rows) && rows[0]?.trace_status, 'failed', 'API 不得把 failed 洗成 success');

    // 按 failed 筛选必须能查到（SQL 侧与列表侧同一判定）
    const filtered = await readObserve(`taskId=${taskId}&skipAutoEvalReady=1&fields=light&paginated=1&databasePagination=1&page=1&pageSize=10&status=failed`);
    assert.equal(filtered.records.length, 1, '按 failed 筛选必须能查到该记录');
    assert.equal(filtered.records[0].trace_status, 'failed');

    // 按 success 筛选必须查不到
    const notSuccess = await readObserve(`taskId=${taskId}&skipAutoEvalReady=1&fields=light&paginated=1&databasePagination=1&page=1&pageSize=10&status=success`);
    assert.equal(notSuccess.records.length, 0, '失败记录不得出现在 success 筛选里');

    // 失败信号必须真的落库，而不是只在内存里对了一次
    const dbRow = await env.db.execution.findFirst({ where: { taskId } });
    assert.equal(dbRow?.traceStatus, 'failed', 'failed 必须持久化到 Execution.traceStatus');
  });

  await context.test('[P2-2] 最新一轮中断时清除旧完成时间，保存与读取都覆盖', async () => {
    const taskId = 'wb-latest-incomplete';
    // 第一轮：成功
    const ok = await toRecord(traceDoc({ traceId: taskId, start: '2026-12-08T11:00:00Z', prompt: '第一轮' }), taskId);
    assert.equal(ok.trace_status, 'success');
    await saveExecutionRecord(ok);
    const afterFirst = await env.db.session.findFirst({ where: { taskId } });
    assert.ok(afterFirst?.endTime, '第一轮成功必须写入 Session.endTime');

    // 第二轮：最新一轮中断（同一会话）
    const pending = await toRecord(
      traceDoc({ traceId: taskId, start: '2026-12-08T11:05:00Z', status: 'running', complete: false, prompt: '第二轮' }),
      taskId,
    );
    assert.equal(pending.trace_status, 'running');
    await saveExecutionRecord(pending);

    // 保存侧：旧完成时间必须被清掉
    const afterSecond = await env.db.session.findFirst({ where: { taskId } });
    assert.equal(afterSecond?.endTime, null, '最新一轮未收尾时必须清除上一轮的 Session.endTime');

    // 读取侧：API 必须与聚合结果一致，不能继续显示 success
    const rows = await readObserve(`taskId=${taskId}&skipAutoEvalReady=1&fields=light`);
    assert.notEqual(rows[0]?.trace_status, 'success', 'API 不得沿用上一轮的 success');
    assert.equal(rows[0]?.trace_status, 'running', 'API 应反映最新一轮未收尾');
    assert.ok(!rows[0]?.trace_completed_at, '未收尾不应带完成时间');
  });

  await context.test('[P2-3] 同一 trace 补采前后使用同一 sessionId，只保留一条记录', async () => {
    // 采集端按 traceId 钉住归属：首次降级上报后，补采即使能解析到真实会话也必须沿用
    // 首次的 sessionId，否则平台侧会留下「一条中断 + 一条成功」两条孤儿记录。
    // 这里验证钉住之后的平台侧结果：两次保存落在同一 taskId 上，被归一化成一条。
    const pinnedSession = 'wb-degraded-host-4321-trace-pinned';
    const incomplete = await toRecord(
      traceDoc({ traceId: 'trace-pinned', start: '2026-12-08T11:10:00Z', status: 'running', complete: false, prompt: '中断轮' }),
      pinnedSession,
    );
    await saveExecutionRecord(incomplete);

    // 补采：采集端已钉住归属，此处传入同一 sessionId（见 workbuddy-collector.test.ts
    // 中「只钉不升级」用例，那里覆盖的是采集端不换 sessionId 的行为）
    const completed = await toRecord(
      traceDoc({ traceId: 'trace-pinned', start: '2026-12-08T11:10:00Z', prompt: '中断轮' }),
      pinnedSession,
    );
    await saveExecutionRecord(completed);

    const count = await env.db.execution.count({ where: { taskId: pinnedSession } });
    assert.equal(count, 1, '补采必须复用同一记录，而不是再插一条');

    // 状态也必须是补采后的最终状态，而不是被中断数据拖住
    const rows = await readObserve(`taskId=${pinnedSession}&skipAutoEvalReady=1&fields=light`);
    assert.equal(rows[0]?.trace_status, 'success', '补采完成后应显示成功');
  });
});
