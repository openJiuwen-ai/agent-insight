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
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// OpenGauss 的 upsertExecution 按 create/update 动态拼列：脚本少一列就会让写入直接报
// 「column does not exist」。这份对照测试把 prisma Execution 的标量列与初始化脚本的
// TABLE_DEFINITIONS 锁在一起，避免 schema 演进而脚本漏同步。
function prismaExecutionColumns(source: string): string[] {
    const start = source.indexOf('model Execution {');
    assert.notEqual(start, -1, 'prisma schema 必须包含 model Execution');
    const next = source.indexOf('\nmodel ', start + 1);
    const body = source.slice(start, next === -1 ? undefined : next);
    const columns: string[] = [];
    for (const raw of body.split(/\r?\n/).slice(1)) {
        const line = raw.trim();
        if (!line || line.startsWith('//') || line.startsWith('}')) continue;
        const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?(\?)?/.exec(line);
        if (!match) continue;
        // 关系字段是数组，不是物理列。
        if (match[3]) continue;
        columns.push(match[1]);
    }
    return columns;
}

function openGaussExecutionColumns(source: string): string[] {
    const start = source.indexOf('"Execution": {');
    assert.notEqual(start, -1, 'init_opengauss.py 必须包含 Execution 表定义');
    const end = source.indexOf('"unique_constraints"', start);
    assert.notEqual(end, -1, 'Execution 表定义必须有 unique_constraints 结束标记');
    const block = source.slice(start, end);
    const columns: string[] = [];
    for (const match of block.matchAll(/^\s*\("([^"]+)",/gm)) columns.push(match[1]);
    return columns;
}

test('OpenGauss 初始化脚本的 Execution 列与 Prisma schema 一致', () => {
    const schema = fs.readFileSync(path.resolve('prisma/schema.prisma'), 'utf8');
    const script = fs.readFileSync(path.resolve('scripts/init_opengauss.py'), 'utf8');

    const expected = prismaExecutionColumns(schema);
    const actual = openGaussExecutionColumns(script);

    // 生命周期三列最容易在 schema 演进时漏同步，单独点名，失败信息更直观。
    for (const column of ['traceStatus', 'traceCompletedAt', 'traceStatusReason']) {
        assert.ok(expected.includes(column), `Prisma Execution 应包含生命周期列 ${column}`);
        assert.ok(actual.includes(column), `init_opengauss.py 的 Execution 缺少生命周期列 ${column}`);
    }

    const duplicated = actual.filter((column, index) => actual.indexOf(column) !== index);
    assert.deepEqual(duplicated, [], `init_opengauss.py 的 Execution 列重复: ${duplicated.join(', ')}`);

    const missing = expected.filter(column => !actual.includes(column));
    assert.deepEqual(missing, [], `init_opengauss.py 的 Execution 缺少 schema 列: ${missing.join(', ')}`);
});
