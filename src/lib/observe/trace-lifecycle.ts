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

export const TRACE_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
export type TraceLifecycleStatus = 'running' | 'success' | 'failed' | 'timed_out';

function timestampMs(value: unknown): number | null {
  const ms = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function getTraceLifecycle(completedAt: unknown, record: Record<string, unknown> = {}, now = Date.now()) {
  const completedMs = timestampMs(completedAt);
  const lastReceivedMs = timestampMs(record.lastIngestedAt) ?? timestampMs(record.timestamp);
  const traceLastReceivedAt = lastReceivedMs === null ? null : new Date(lastReceivedMs).toISOString();
  if (completedMs !== null) {
    let failures = record.failures;
    if (typeof failures === 'string') {
      try { failures = JSON.parse(failures); } catch { failures = []; }
    }
    const opencodeFailed = record.framework === 'opencode' && Array.isArray(failures)
      && failures.some(failure => failure?.failure_type === 'opencode-session-error');
    const goalPlusFailed = Array.isArray(failures)
      && failures.some(failure => failure?.failure_type === 'goal_plus_pi_session_failed');
    const processFailed = ['actrail', 'mcts-xgovernor'].includes(String(record.framework)) && Array.isArray(failures)
      && failures.some(failure => failure?.failure_type === 'agent-process-exit');
    const workbuddyFailed = record.framework === 'workbuddy' && Array.isArray(failures)
      && failures.some(failure => failure?.failure_type === 'workbuddy-root-span-error');
    // 适配器已经显式把根 span 失败标为 failed 时，lifecycle 直接尊重，不再反洗成 success。
    const explicitlyFailed = String(record.trace_status ?? record.traceStatus).toLowerCase() === 'failed';
    return {
      traceStatus: (explicitlyFailed || opencodeFailed || goalPlusFailed || processFailed || workbuddyFailed ? 'failed' : 'success') as TraceLifecycleStatus,
      traceCompletedAt: new Date(completedMs).toISOString(),
      traceStatusReason: explicitlyFailed ? 'root-span-error'
        : opencodeFailed ? 'opencode-session-error'
        : goalPlusFailed ? 'goal-plus-session-failed'
        : processFailed ? 'agent-process-exit'
        : workbuddyFailed ? 'workbuddy-root-span-error'
        : 'session-ended',
      traceLastReceivedAt,
    };
  }
  // 没有 Session.endTime 不等于「还在跑」：适配器可能已经把这一轮判成 failed
  // （根 span 报错但没收尾）或明确标成 running。持久化的 traceStatus 优先于时间推断，
  // 否则失败信号会在「读路径只认 endTime」这一步被丢掉，列表又显示成 running/success。
  const persisted = String(record.trace_status ?? record.traceStatus ?? '').toLowerCase();
  const timedOut = lastReceivedMs !== null && now - lastReceivedMs >= TRACE_INACTIVITY_TIMEOUT_MS;
  if (persisted === 'failed') {
    return {
      traceStatus: 'failed' as TraceLifecycleStatus,
      traceCompletedAt: null,
      traceStatusReason: String(record.trace_status_reason ?? record.traceStatusReason ?? 'root-span-error'),
      traceLastReceivedAt,
    };
  }
  return {
    traceStatus: (timedOut ? 'timed_out' : 'running') as TraceLifecycleStatus,
    traceCompletedAt: null,
    traceStatusReason: timedOut ? 'inactivity-timeout' : 'missing-completion-signal',
    traceLastReceivedAt,
  };
}
