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
import { createRequire, Module } from 'node:module';
import test from 'node:test';

const load = createRequire(__filename);
let save: (json: string) => void;

// Exercise the actual route and proxy store without a model or a database.
function loadProxy() {
    const db = {
        findSessionByTaskId: async () => ({ taskId: 'task', startTime: new Date(), interactions: '[]' }),
        updateSession: async (_id: string, row: { interactions: string }) => save(row.interactions),
    };
    const stubs = new Map<string, object>([
        [load.resolve('../src/lib/storage/prisma'), { db }],
        [load.resolve('../src/lib/storage/server-config'), { getActiveConfig: async () => ({ apiKey: 'test' }) }],
    ] as const);
    const previous = new Map<string, NodeModule | undefined>();
    const proxyKeys = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];
    const environment = proxyKeys.map((key) => [key, process.env[key]] as const);
    try {
        for (const key of proxyKeys) delete process.env[key];
        for (const [id, exports] of stubs) {
            previous.set(id, load.cache[id]);
            const stub = new Module(id);
            stub.exports = exports;
            stub.loaded = true;
            load.cache[id] = stub;
        }
        return load('../src/app/api/ingest/proxy/[taskId]/[...path]/route') as typeof import('../src/app/api/ingest/proxy/[taskId]/[...path]/route');
    } finally {
        for (const [key, value] of environment) if (value !== undefined) process.env[key] = value;
        for (const [id, entry] of previous) {
            if (entry) load.cache[id] = entry;
            else delete load.cache[id];
        }
    }
}

const { POST } = loadProxy();

for (const size of [1024, 1, 13]) {
    test(`proxy logs complete SSE lines with ${size}-byte chunks`, { timeout: 5000 }, async (t) => {
        const bytes = new TextEncoder().encode([
            ': heartbeat',
            'data: {"choices":[{"delta":{"content":"你好","reasoning_content":"思考"}}]}',
            '',
            'data: invalid',
            'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read","arguments":"{}"}}]},"finish_reason":"stop"}]}',
            '',
            'data: {"usage":{"input_tokens":17,"output_tokens":11}}',
        ].join('\r\n'));
        const saved = new Promise<string>((resolve) => { save = resolve; });
        t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
            start(controller) {
                for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
                controller.close();
            },
        }), { headers: { 'Content-Type': 'text/event-stream' } }));

        const response = await POST(new Request('http://localhost/api/ingest/proxy/task/chat/completions', {
            method: 'POST', body: JSON.stringify({ stream: true }),
        }), { params: Promise.resolve({ taskId: 'task', path: ['chat', 'completions'] }) });

        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
        const interactions = JSON.parse(await saved);
        assert.equal(interactions.length, 1);
        const [row] = interactions;
        assert.equal(row.responseMessage.content, '你好');
        assert.equal(row.responseMessage.reasoning_content, '思考');
        assert.deepEqual(row.toolCalls[0].function, { name: 'read', arguments: '{}' });
        assert.equal(row.finish_reason, 'stop');
        assert.equal(row.usage.total_tokens, 28);
    });
}
