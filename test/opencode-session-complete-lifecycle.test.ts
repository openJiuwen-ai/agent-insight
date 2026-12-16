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
 * OpenCode session-complete 的完成时间必须落到读路径实际读取的列。
 * 评审复现：Trace 先落库并带上较早的完成时间，会话随后才 complete；
 * 路由只写 Session.endTime，而 /api/observe/data 优先读 Execution.traceCompletedAt，
 * 页面上看不到更晚的结束时间。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

async function bootstrap() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-complete-'));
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

test('OpenCode session-complete 把更晚的完成时间写到读路径优先读取的 Execution.traceCompletedAt', async (context) => {
    const env = await bootstrap();
    context.after(async () => {
        await env.db.$disconnect();
        fs.rmSync(env.root, { recursive: true, force: true });
    });

    const { POST } = await import('@/app/api/ingest/opencode/session-complete/route');
    const { GET } = await import('@/app/api/observe/data/route');
    const taskId = 'opencode-session-complete-case';
    const early = new Date('2026-12-08T10:00:00.000Z');
    const late = new Date('2026-12-08T10:05:00.000Z');

    await env.db.execution.create({
        data: {
            id: taskId,
            taskId,
            framework: 'opencode',
            query: '会话完成时间口径',
            traceStatus: 'success',
            traceCompletedAt: early,
            timestamp: early,
            lastIngestedAt: early,
        },
    });
    await env.db.session.create({
        data: { taskId, label: 'opencode', interactions: '[]', endTime: early },
    });

    const complete = (completedAt: Date) => POST(new Request('http://localhost/api/ingest/opencode/session-complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task_id: taskId, completed_at: completedAt.toISOString() }),
    }));

    const response = await complete(late);
    assert.equal(response.status, 200);

    const execution = await env.db.execution.findUnique({ where: { id: taskId } });
    assert.equal(
        execution?.traceCompletedAt?.toISOString(),
        late.toISOString(),
        '更晚的会话完成时间必须回写 Execution.traceCompletedAt',
    );
    const session = await env.db.session.findFirst({ where: { taskId } });
    assert.equal(session?.endTime?.toISOString(), late.toISOString(), 'Session.endTime 同步更新');

    const rows = await GET(new Request(`http://localhost/api/observe/data?taskId=${taskId}&skipAutoEvalReady=1&fields=light`));
    assert.equal(rows.status, 200);
    const list = await rows.json();
    assert.equal(list[0]?.trace_completed_at, late.toISOString(), 'API 必须返回更晚的完成时间');
    assert.equal(list[0]?.trace_status, 'success');

    // 迟到的旧事件不允许把两个口径改小。
    const stale = await complete(early);
    assert.equal(stale.status, 200);
    const afterStale = await env.db.execution.findUnique({ where: { id: taskId } });
    assert.equal(afterStale?.traceCompletedAt?.toISOString(), late.toISOString(), '旧完成时间不得覆盖更晚的完成时间');
    const sessionAfterStale = await env.db.session.findFirst({ where: { taskId } });
    assert.equal(sessionAfterStale?.endTime?.toISOString(), late.toISOString(), 'Session.endTime 同样只前进不后退');
});
