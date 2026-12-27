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
import { resolveTraceTimeRange, toLocalTraceTime } from '@/lib/client/trace-time-range';
import { buildPrismaWhere } from '@/lib/filters/to-prisma';

test('local time is normalized to UTC with seconds and round trips for editing', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    try {
        const range = resolveTraceTimeRange('2026-11-04T10:00:01', '2026-11-05T11:00:02');
        assert.equal(range.error, null);
        assert.equal(range.from, '2026-11-04T02:00:01.000Z');
        assert.equal(range.to, '2026-11-05T03:00:02.000Z');
        assert.equal(toLocalTraceTime(range.from), '2026-11-04T10:00:01');
    } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
    }
});

test('custom range becomes inclusive database bounds while preserving unrelated clauses', () => {
    const range = resolveTraceTimeRange('2026-11-04T02:00:01.000Z', '2026-11-05T03:00:02.000Z');
    assert.equal(range.error, null);
    const { where } = buildPrismaWhere([
        { column: 'tokens', operator: '>=', value: 100 }, ...range.clauses,
    ]);
    assert.deepEqual(where, { AND: [
        { tokens: { gte: 100 } },
        { timestamp: { gte: new Date(range.from) } },
        { timestamp: { lte: new Date(range.to) } },
    ] });
});

test('open bounds and equal endpoints are supported', () => {
    const time = '2026-11-05T03:00:02.000Z';
    assert.deepEqual(resolveTraceTimeRange(time, '').clauses, [{ column: 'timestamp', operator: '>=', value: time }]);
    assert.deepEqual(resolveTraceTimeRange('', time).clauses, [{ column: 'timestamp', operator: '<=', value: time }]);
    assert.equal(resolveTraceTimeRange(time, time).error, null);
});

test('empty, invalid, impossible and reversed ranges cannot become query clauses', () => {
    for (const [from, to, error] of [
        ['', '', 'empty'],
        ['invalid', '', 'invalid'],
        ['', '2026-02-30T12:00:00', 'invalid'],
        ['2026-11-05T25:00:00', '', 'invalid'],
        ['2026-11-06T00:00:00Z', '2026-11-05T00:00:00Z', 'order'],
    ]) {
        const range = resolveTraceTimeRange(from, to);
        assert.equal(range.error, error);
        assert.deepEqual(range.clauses, []);
    }
    assert.equal(toLocalTraceTime('bad'), '');
    assert.equal(toLocalTraceTime(''), '');
});

test('reapplying local second fields keeps the original millisecond bounds', () => {
    const saved = { from: '2026-01-15T02:00:01.125Z', to: '2026-01-15T02:00:01.875Z' };
    const start = toLocalTraceTime(saved.from);
    const end = toLocalTraceTime(saved.to);
    const range = resolveTraceTimeRange(start, end, saved);
    assert.deepEqual(range, resolveTraceTimeRange(saved.from, saved.to));
    assert.equal(resolveTraceTimeRange('', end, saved).from, '');
    assert.equal(resolveTraceTimeRange('bad', end, saved).error, 'invalid');
    const edited = resolveTraceTimeRange(start, toLocalTraceTime('2026-01-15T02:00:02Z'), saved);
    assert.equal(edited.from, saved.from);
    assert.equal(edited.to, '2026-01-15T02:00:02.000Z');
});

test('an unchanged range across the fall-back hour keeps both UTC instants', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        const saved = { from: '2026-11-01T05:45:00.000Z', to: '2026-11-01T06:15:00.000Z' };
        const start = toLocalTraceTime(saved.from);
        const end = toLocalTraceTime(saved.to);
        assert.equal(start, '2026-11-01T01:45:00');
        assert.equal(end, '2026-11-01T01:15:00');
        assert.deepEqual(resolveTraceTimeRange(start, end, saved), resolveTraceTimeRange(saved.from, saved.to));
    } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
    }
});
