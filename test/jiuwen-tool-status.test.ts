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
import { test } from 'node:test';
import { aggregateJiuwenOtlp } from '@/lib/ingest/otel/jiuwen/aggregate';

function span(name: string, code?: number | string, parentSpanId?: string) {
  return {
    name, traceId: 'trace', spanId: name, parentSpanId,
    startTimeUnixNano: '1000000000', endTimeUnixNano: '2000000000',
    status: code === undefined ? undefined : { code },
  };
}

function checkTools(spans: ReturnType<typeof span>[], states: string[]) {
  const rec = aggregateJiuwenOtlp({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
  assert.ok(rec);
  const turns: { tool_calls?: { state: string }[] }[] = rec.interactions ?? [];
  const calls = turns.flatMap(turn => turn.tool_calls ?? []);
  assert.deepEqual(calls.map(call => call.state), states);
  assert.equal(rec.tool_call_count, states.length);
  assert.equal(rec.tool_call_error_count, states.filter(state => state === 'error').length);
}

test('single agent counts only attached tool errors, not model or orphan errors', () => {
  checkTools([
    span('llm.call', 2),
    span('tool.read', 2, 'llm.call'),
    span('tool.write', 1, 'llm.call'),
    span('tool.legacy', undefined, 'llm.call'),
    span('tool.orphan', 2, 'missing'),
  ], ['error', 'success', 'success']);
});

test('team tool errors retain the OTLP error status', () => {
  checkTools([span('team.demo', 1), span('tool.read', 'STATUS_CODE_ERROR')], ['error']);
});

test('task and coordinator tool errors are both counted', () => {
  checkTools([span('llm.call', 1), span('tool.task_tool', 2), span('tool.read', 2)], ['error', 'error']);
});

test('unset and absent tool statuses keep the previous success fallback', () => {
  checkTools([span('team.demo'), span('tool.read', 0), span('tool.write')], ['success', 'success']);
});
