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

import { db } from '@/lib/storage/prisma';
import { NextResponse } from 'next/server';

/**
 * 完成时间的唯一读源是 Execution.traceCompletedAt（列表与 SQL 都优先读它，Session.endTime 只是回退）。
 * session-complete 上报的结束时间往往晚于 trace 落库时间，必须同步回写该列，否则读路径会一直返回旧值。
 * 只允许把完成时间往后推，避免迟到的旧事件把已更新的结束时间改小。
 */
async function alignExecutionCompletion(taskId: string, completedAt: Date): Promise<void> {
    try {
        const executions = await db.findExecutions({ taskId });
        const completedMs = completedAt.getTime();
        for (const execution of executions as Array<{ id?: string; isSubagent?: boolean | null; traceCompletedAt?: Date | string | null }>) {
            if (!execution?.id || execution.isSubagent) continue;
            const currentMs = execution.traceCompletedAt ? new Date(execution.traceCompletedAt).getTime() : NaN;
            if (Number.isFinite(currentMs) && currentMs >= completedMs) continue;
            await db.updateExecution(execution.id, { traceCompletedAt: completedAt });
        }
    } catch (error) {
        console.warn('[OpenCode Session Complete] align execution completion failed:', error);
    }
}

export async function POST(request: Request) {
    try {
        const apiKey = request.headers.get('x-witty-api-key');
        let username: string | undefined;

        if (apiKey) {
            const user = await db.findUserByApiKey(apiKey);
            if (!user) {
                return NextResponse.json({ error: 'Invalid API key' }, { status: 401 });
            }
            username = user.username;
        }

        const body = await request.json().catch(() => ({}));
        const taskId = String(body.task_id || body.session_id || body.sessionID || '').trim();
        if (!taskId) {
            return NextResponse.json({ error: 'task_id is required' }, { status: 400 });
        }

        const existing = await db.findSessionByTaskId(taskId);
        const completedAt = body.completed_at ? new Date(body.completed_at) : new Date();
        const safeCompletedAt = Number.isNaN(completedAt.getTime()) ? new Date() : completedAt;
        // 会话结束时间同样只前进不后退：迟到的旧事件不能把已更新的完成时间改小，
        // 否则 Execution.traceCompletedAt 与 Session.endTime 两个口径会再次分叉。
        const previousEndMs = existing?.endTime ? new Date(existing.endTime).getTime() : NaN;
        const advancesSessionEnd = !Number.isFinite(previousEndMs) || safeCompletedAt.getTime() > previousEndMs;

        if (existing) {
            if (username && existing.user && existing.user !== username) {
                return NextResponse.json({ error: 'Session does not belong to authenticated user' }, { status: 403 });
            }
            if (advancesSessionEnd) await db.updateSession(taskId, { endTime: safeCompletedAt });
        } else {
            await db.upsertSession(
                taskId,
                {
                    taskId,
                    user: username,
                    endTime: safeCompletedAt,
                    interactions: JSON.stringify([]),
                    label: 'opencode',
                },
                {
                    endTime: safeCompletedAt,
                    user: username,
                },
            );
        }

        await alignExecutionCompletion(taskId, safeCompletedAt);

        return NextResponse.json({ success: true, task_id: taskId, endTime: safeCompletedAt.toISOString() });
    } catch (error) {
        console.error('[OpenCode Session Complete] Error:', error);
        return NextResponse.json({ error: 'Failed to mark session complete' }, { status: 500 });
    }
}
