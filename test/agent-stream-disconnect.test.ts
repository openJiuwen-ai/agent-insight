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
import type { ChatHandlers } from '../src/lib/engine/skill-generation/opencode-agent-cli/opencode-client';
import { listPendingForUser, resolveInteraction } from '../src/lib/engine/general-agent/pending-requests';

// Keep the real route, slot and pending registry. Only replace the external agent.
const load = createRequire(__filename);
const runner = load.resolve('../src/lib/engine/general-agent');
const previous = load.cache[runner];
let run: (handlers: ChatHandlers) => Promise<{ output: string }>;
function loadRoute() {
  try {
    const stub = new Module(runner);
    stub.exports = { runGeneralAgent: ({ handlers }: { handlers: ChatHandlers }) => run(handlers) };
    stub.loaded = true;
    load.cache[runner] = stub;
    return load('../src/app/api/agent/stream/route') as typeof import('../src/app/api/agent/stream/route');
  } finally {
    if (previous) load.cache[runner] = previous;
    else delete load.cache[runner];
  }
}
const { POST } = loadRoute();

for (const mode of ['abort', 'cancel', 'connected'] as const) {
  test(`agent stream handles pending and late interactions on ${mode}`, async () => {
    const user = `stream-test-${mode}`;
    const signal = new AbortController();
    let ready!: (handlers: ChatHandlers) => void;
    let finish!: () => void;
    const started = new Promise<ChatHandlers>((resolve) => { ready = resolve; });
    const done = new Promise<void>((resolve) => { finish = resolve; });
    run = async (handlers) => {
      ready(handlers);
      await done;
      return { output: 'ok' };
    };
    const response = await POST(new Request('http://localhost/api/agent/stream', {
      method: 'POST', signal: signal.signal,
      body: JSON.stringify({ user, query: 'test', interactionTimeoutMs: 1000 }),
    }));
    const handlers = await started;
    const ask = (id: string) => ({ id, sessionID: 'session' });
    try {
      const first = handlers.onPermission!(ask('first'));
      assert.equal(listPendingForUser(user).length, 1);
      if (mode === 'abort') signal.abort();
      if (mode === 'cancel') await response.body!.cancel();
      if (mode === 'connected') assert.ok(resolveInteraction('first', user, 'once'));
      assert.equal(await first, mode === 'connected' ? 'once' : 'reject');

      const permission = handlers.onPermission!(ask('next'));
      const question = handlers.onQuestion!(ask('ask'));
      if (mode === 'connected') {
        assert.ok(resolveInteraction('next', user, 'always'));
        assert.ok(resolveInteraction('ask', user, ['ok']));
      }
      assert.deepEqual(listPendingForUser(user), []);
      assert.equal(await permission, mode === 'connected' ? 'always' : 'reject');
      assert.deepEqual(await question, mode === 'connected' ? ['ok'] : null);
    } finally {
      finish();
      if (mode === 'connected') assert.match(await response.text(), /event: done/);
      else await response.body!.cancel();
    }
  });
}

test('a signal already aborted before stream setup does not start the agent', async () => {
  let calls = 0;
  run = async () => { calls++; return { output: 'unused' }; };
  const response = await POST(new Request('http://localhost/api/agent/stream', {
    method: 'POST', signal: AbortSignal.abort(),
    body: JSON.stringify({ user: 'disconnected', query: 'test' }),
  }));
  assert.equal(await response.text(), '');
  assert.equal(calls, 0);
});
