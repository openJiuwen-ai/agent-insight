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

import assert from 'node:assert/strict'
import test from 'node:test'
import * as fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseJsonlTrace, WorkBuddyCollector } from '../../../../../extensions/observation/agent-runtimes/workbuddy/windows/collector.mjs'
import { mapWorkBuddyTrace } from '../../../../../extensions/observation/agent-runtimes/workbuddy/windows/mapper.cjs'
import { canonicalEventsToOtlp } from '../../../../../extensions/observation/agent-runtimes/workbuddy/windows/trace-transport.cjs'
import { createCollectorReplay, replayCollectorTrace } from '../../../../support/observation-collector'

const packet = (events: unknown[]) => canonicalEventsToOtlp(events, { framework: 'workbuddy' })

test("WorkBuddy 5.12 JSONL traces: span_start/span_end 按 spanId 合并成 canonical 文档", async () => {
  const usage = { prompt_tokens: 320, completion_tokens: 64, total_tokens: 384 }
  const lines = [
    { type: "trace_start", trace: { traceId: "jsonl-1", name: "cli", startedAt: "2026-12-05T05:17:00.000Z", status: "running" } },
    { type: "span_start", span: { traceId: "jsonl-1", spanId: "s-agent", parentId: null, name: "cli", type: "agent", agentName: "cli", startedAt: "2026-12-05T05:17:00.000Z", status: "running" } },
    {
      type: "span_start",
      span: {
        traceId: "jsonl-1",
        spanId: "s-gen",
        parentId: "s-agent",
        name: "generation",
        type: "generation",
        startedAt: "2026-12-05T05:17:00.500Z",
        status: "running",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "统计目录大小" }] }]),
        toolOutput: JSON.stringify([{ id: "r1", model: "hy4-preview", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "已统计" } }], usage }]),
      },
    },
    { type: "span_end", span: { spanId: "s-gen", endedAt: "2026-12-05T05:17:02.500Z", status: "ok" } },
    { type: "span_end", span: { spanId: "s-agent", endedAt: "2026-12-05T05:17:03.000Z", status: "ok" } },
    { type: "trace_end", trace: { traceId: "jsonl-1", status: "running" } },
  ].map((event) => JSON.stringify(event))

  // 末尾的换行是 JSONL 追加写入的正常形态，此时流已收尾
  const doc = parseJsonlTrace(lines.join("\n") + "\n")

  assert.equal(doc.complete, true)
  assert.equal(doc.trace.traceId, "jsonl-1")
  assert.equal(doc.spans.length, 2)
  assert.equal(doc.trace.spanCount, 2)
  // trace_end 仍是 running 时按 span 结果补全
  assert.equal(doc.trace.status, "ok")
  assert.equal(doc.trace.startedAt, "2026-12-05T05:17:00.000Z")
  assert.equal(doc.trace.endedAt, "2026-12-05T05:17:03.000Z")
  assert.equal(doc.trace.duration, 3000)
  const generation = doc.spans.find((span: any) => span.spanId === "s-gen")
  assert.ok(generation)
  assert.equal(generation.startedAt, "2026-12-05T05:17:00.500Z")
  assert.equal(generation.endedAt, "2026-12-05T05:17:02.500Z")
  assert.equal(generation.status, "ok")

  // 聚合结果必须能被现有 mapper 消费（端到端不退化）
  const { executions: [record] } = await replayCollectorTrace(packet(mapWorkBuddyTrace(doc, { sessionId: 'sess-jsonl' })))
  assert.equal(record.taskId, 'sess-jsonl')
  assert.equal(record.traceStatus, 'success')
  assert.equal(record.tokens, 384)
  assert.ok(record)
  assert.equal(record.agentName, "WorkBuddy")
  assert.equal(record.input, "统计目录大小")
})

test("WorkBuddy JSONL traces: 末尾半写入行不丢已完整事件，trace_end 仍是权威收尾标记", async () => {
  const lines = [
    { type: "trace_start", trace: { traceId: "jsonl-tail", name: "cli", startedAt: "2026-12-05T05:17:00.000Z", status: "running" } },
    { type: "span_start", span: { traceId: "jsonl-tail", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-05T05:17:00.000Z", status: "running" } },
    { type: "span_end", span: { spanId: "s-agent", endedAt: "2026-12-05T05:17:03.000Z", status: "ok" } },
    { type: "trace_end", trace: { traceId: "jsonl-tail", endedAt: "2026-12-05T05:17:03.000Z", status: "ok" } },
  ].map((event) => JSON.stringify(event))

  // 末行是半写入的（追加过程中被读到）：不能抛错，也不能因此把已完成判成未完成。
  // 已见到 trace_end 就说明这一轮确实收尾了，尾部残字节只是写入方下一次 append 的碎片。
  const doc = parseJsonlTrace(lines.join("\n") + '\n{"type":"span_start","span":{"spanId":"tail')
  assert.equal(doc.complete, true, "trace_end 是权威收尾标记，尾行残字节不该反否它")
  assert.equal(doc.trace.traceId, "jsonl-tail")
  assert.equal(doc.spans.length, 1, "已完整的行仍要解析出来")
  assert.equal(doc.trace.endedAt, "2026-12-05T05:17:03.000Z")
  assert.equal(doc.trace.duration, 3000)
})

test("WorkBuddy JSONL traces: 未见 trace_end 时判为未完成，不补 endedAt/status", async () => {
  const events = [
    { type: "trace_start", trace: { traceId: "jsonl-inc", name: "cli", startedAt: "2026-12-05T07:00:00.000Z", status: "running" } },
    { type: "span_start", span: { traceId: "jsonl-inc", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-05T07:00:00.000Z", status: "running" } },
    { type: "span_end", span: { spanId: "s-agent", endedAt: "2026-12-05T07:00:01.000Z", status: "ok" } },
  ].map((event) => JSON.stringify(event))

  // 末行完整、但流还没收尾（追加写入中途被读到）
  const partial = parseJsonlTrace(events.join("\n") + "\n")
  assert.equal(partial.complete, false)
  // 截断数据不能自称「已完成、耗时很短」
  assert.equal(partial.trace.status, "running")
  assert.equal(partial.trace.endedAt ?? null, null)
  assert.equal(partial.trace.duration ?? null, null)

  // 补上 trace_end 后才算完整，此时才允许用 span 集合补全终态
  const finished = parseJsonlTrace([...events, JSON.stringify({ type: "trace_end", trace: { traceId: "jsonl-inc", status: "running" } })].join("\n") + "\n")
  assert.equal(finished.complete, true)
  assert.equal(finished.trace.status, "ok")
  assert.equal(finished.trace.endedAt, "2026-12-05T07:00:01.000Z")
  assert.equal(finished.trace.duration, 1000)
})

test("WorkBuddy JSONL traces: 数字时间戳与 mapper 的 toMs 口径一致", async () => {
  // mapper.cjs 的 toMs 接受数字时间戳；聚合层若只用 Date.parse 会得到 NaN，
  // 时间轴随后被 mapper 兜底到 Date.now()，产生静默错位。
  const doc = parseJsonlTrace([
    { type: "trace_start", trace: { traceId: "jsonl-num", name: "cli" } },
    { type: "span_start", span: { traceId: "jsonl-num", spanId: "s1", name: "a", type: "agent", startedAt: 1733370000000, status: "running" } },
    { type: "span_end", span: { spanId: "s1", endedAt: 1733370002500, status: "ok" } },
    { type: "trace_end", trace: { traceId: "jsonl-num", status: "ok" } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n")

  assert.equal(doc.trace.startedAt, new Date(1733370000000).toISOString())
  assert.equal(doc.trace.endedAt, new Date(1733370002500).toISOString())
  assert.equal(doc.trace.duration, 2500)
})

test("WorkBuddy JSONL traces: span 带 error 载荷时 trace 收敛为 error", async () => {
  // 与 mapper.cjs L254 的判定对齐：span.status === "error" || span.error
  const doc = parseJsonlTrace([
    { type: "trace_start", trace: { traceId: "jsonl-err", name: "cli", startedAt: "2026-12-05T08:00:00.000Z" } },
    { type: "span_start", span: { traceId: "jsonl-err", spanId: "s1", name: "a", type: "agent", startedAt: "2026-12-05T08:00:00.000Z" } },
    { type: "span_end", span: { spanId: "s1", endedAt: "2026-12-05T08:00:01.000Z", status: "running", error: "boom" } },
    { type: "trace_end", trace: { traceId: "jsonl-err", status: "running" } },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n")

  assert.equal(doc.trace.status, "error")
})

test("WorkBuddy JSONL traces: error span 让 trace 状态收敛为 error", async () => {
  const doc = parseJsonlTrace(
    [
      { type: "trace_start", trace: { traceId: "jsonl-2", name: "cli", startedAt: "2026-12-05T06:00:00.000Z" } },
      { type: "span_start", span: { traceId: "jsonl-2", spanId: "s1", name: "cli", type: "agent", startedAt: "2026-12-05T06:00:00.000Z" } },
      { type: "span_end", span: { spanId: "s1", endedAt: "2026-12-05T06:00:01.000Z", status: "error" } },
      // 收敛只在流收尾后发生，因此必须带上 trace_end 才轮到状态判定
      { type: "trace_end", trace: { traceId: "jsonl-2", status: "running" } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n"
  )

  assert.equal(doc.complete, true)
  assert.equal(doc.trace.status, "error")
  assert.equal(doc.trace.duration, 1000)
})

test("WorkBuddy JSONL traces: 非 trace 事件流直接报错，交给下一轮扫描重试", async () => {
  assert.throws(() => parseJsonlTrace('{"foo":"bar"}\n'), /not a trace event stream/)
})

/**
 * 增量写入回归：直接驱动 _handleTrace，覆盖「文件稳定但流未写完」这条真实路径。
 * 这里必须打桩 writer/uploader/registry —— 目的是验证「未完成不标记 processed」的
 * 数据面行为，而不是走真实 spool 与网络。
 */
test("WorkBuddy JSONL traces: 未写完的文件不标记 processed，写完后再补采且只上报一次", async () => {

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-jsonl-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "4242")
  const collector = new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
  })
  const appended: any[] = []
  let markCount = 0
  collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} } as any
  collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} } as any
  collector.registry = { resolve: () => ({ sessionId: "sess-inc", mode: "cli", version: "5.12.0" }) } as any
  collector._markProcessed = async (key: string) => { collector.processed.add(key); markCount += 1 }

  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  const head = [
    line("trace_start", { traceId: "inc-1", name: "cli", workerPid: 4242, startedAt: "2026-12-07T10:00:00.000Z", status: "running" }),
    line("span_start", { traceId: "inc-1", spanId: "s-agent", parentId: null, name: "cli", type: "agent", agentName: "cli", startedAt: "2026-12-07T10:00:00.000Z", status: "running" }),
    line("span_start", {
      traceId: "inc-1", spanId: "s-gen", parentId: "s-agent", name: "generation", type: "generation",
      startedAt: "2026-12-07T10:00:00.500Z", status: "running",
      toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "统计目录大小" }] }]),
      toolOutput: JSON.stringify([{ id: "r1", model: "hy4-preview", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "已统计" } }], usage: { prompt_tokens: 320, completion_tokens: 64, total_tokens: 384 } }]),
    }),
  ]

  const filePath = path.join(tracesDir, "trace_inc1.jsonl")
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, head.join("\n") + "\n")

    // 第一次：只有 trace_start + span_start，文件已「稳定」但流没写完
    await collector._handleTrace(filePath)
    assert.equal(appended.length, 0, "未写完的 trace 不应上报")
    assert.equal(markCount, 0, "未写完的 trace 不能标记 processed，否则后续事件永久丢失")
    assert.equal(collector.processed.size, 0)

    // 第二次：追加 span_end + trace_end 后重扫，应补采到完整数据
    await fsp.appendFile(filePath, [
      line("span_end", { spanId: "s-gen", endedAt: "2026-12-07T10:00:02.500Z", status: "ok" }),
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T10:00:03.000Z", status: "ok" }),
      line("trace_end", { traceId: "inc-1", endedAt: "2026-12-07T10:00:03.000Z", status: "ok", spanCount: 2 }),
    ].join("\n") + "\n")
    await collector._handleTrace(filePath)
    assert.ok(appended.length > 0, "写完的 trace 必须被补采上报")
    const serialized = JSON.stringify(appended)
    assert.ok(serialized.includes("统计目录大小"), "补采后用户提问不应缺失")
    assert.ok(serialized.includes("384"), "补采后 token usage 不应缺失")
    assert.equal(markCount, 1)

    // 第三次：重复扫描必须幂等，不能重复上报
    const before = appended.length
    await collector._handleTrace(filePath)
    assert.equal(appended.length, before, "重复扫描不应重复上报")
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 崩溃后永无 trace_end 的陈旧文件在阈值后按中断上报", async () => {

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-stale-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "5151")
  const collector = new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
    staleTraceMs: 60 * 1000,
  })
  const appended: any[] = []
  collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} } as any
  collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} } as any
  collector.registry = { resolve: () => ({ sessionId: "sess-crash", mode: "cli", version: "5.12.0" }) } as any
  collector._markProcessed = async (key: string) => { collector.processed.add(key) }

  const filePath = path.join(tracesDir, "trace_crash1.jsonl")
  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, [
      line("trace_start", { traceId: "crash-1", name: "cli", workerPid: 5151, startedAt: "2026-12-07T11:00:00.000Z", status: "running" }),
      line("span_start", { traceId: "crash-1", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-07T11:00:00.000Z", status: "running" }),
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T11:00:02.000Z", status: "ok" }),
    ].join("\n") + "\n")

    // 刚写完、尚未超过陈旧阈值：不能上报，也不能标记 processed
    await collector._handleTrace(filePath)
    assert.equal(appended.length, 0, "未超过陈旧阈值的未收尾 trace 不应上报")
    assert.equal(collector.processed.size, 0)

    // 模拟崩溃：把 mtime 推回到阈值之外（trace_end 永远不会再来）
    const old = new Date(Date.now() - 30 * 60 * 1000)
    await fsp.utimes(filePath, old, old)
    await collector._handleTrace(filePath)
    assert.ok(appended.length > 0, "陈旧未收尾的 trace 必须兜底上报，否则崩溃场景整条丢失")

    // 根 chain 事件必须带「未收尾」标记：adapter 靠它决定不写 trace_completed_at，
    // 否则平台 lifecycle 会把断电中断洗成「已完成」。
    const root = appended.find((event: any) => event.kind === "chain")
    assert.ok(root, "必须上报根 chain 事件")
    assert.equal(root.status, "running", "中断上报的根事件不能自称成功")
    assert.equal(root.attributes["workbuddy.trace.complete"], false)
    // 中断数据不写入 persistent processed，但应记录到内存 reportedIncomplete 避免同进程内重报。
    assert.equal(collector.processed.size, 0, "中断 trace 不应写 persistent processed")
    assert.ok(collector.reportedIncomplete.has("5151/trace_crash1.jsonl"), "应记录到内存去重 map")

    const { detail, executions: [record] } = await replayCollectorTrace(packet(appended))
    assert.equal(record.traceStatus, 'running')
    const turn = detail.spans.find(span => span.attributes['agent_insight.session_turn'])
    assert.ok(turn)
    assert.equal(turn.endTimeUnixNano, undefined)
    const count = appended.length
    await collector._handleTrace(filePath)
    assert.equal(appended.length, count)
    const snapshot = collector.reportedIncomplete.get("5151/trace_crash1.jsonl")
    snapshot.reportedAt -= 600_001
    await collector._handleTrace(filePath)
    const timeout = await replayCollectorTrace(packet(appended.slice(count)))
    assert.equal(timeout.executions[0].traceStatus, 'timed_out')
    assert.equal(timeout.detail.traceId, detail.traceId)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 中断后追加完整事件可补采并替换中断数据", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-resume-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "6161")
  const collector = new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
    staleTraceMs: 60 * 1000,
  })
  const appended: any[] = []
  collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} } as any
  collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} } as any
  collector.registry = { resolve: () => ({ sessionId: "sess-resume", mode: "cli", version: "5.12.0" }) } as any

  const filePath = path.join(tracesDir, "trace_resume1.jsonl")
  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, [
      line("trace_start", { traceId: "resume-1", name: "cli", workerPid: 6161, startedAt: "2026-12-07T12:00:00.000Z", status: "running" }),
      line("span_start", { traceId: "resume-1", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-07T12:00:00.000Z", status: "running" }),
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T12:00:02.000Z", status: "ok" }),
    ].join("\n") + "\n")

    // 模拟崩溃：超过陈旧阈值，按中断上报
    const old = new Date(Date.now() - 30 * 60 * 1000)
    await fsp.utimes(filePath, old, old)
    await collector._handleTrace(filePath)
    assert.ok(appended.length > 0, "陈旧的未收尾 trace 应先按中断上报")
    const firstRoot = appended.find((event: any) => event.kind === "chain")
    assert.equal(firstRoot?.status, "running")
    const firstCount = appended.length

    // 追加完整事件（模拟 WorkBuddy 继续写入或补采到完整数据），mtime 改变
    await fsp.appendFile(filePath, [
      line("span_start", { traceId: "resume-1", spanId: "s-gen", parentId: "s-agent", name: "generation", type: "generation", startedAt: "2026-12-07T12:00:01.000Z", status: "running" }),
      line("span_end", { spanId: "s-gen", endedAt: "2026-12-07T12:00:03.000Z", status: "ok" }),
      line("trace_end", { traceId: "resume-1", endedAt: "2026-12-07T12:00:03.000Z", status: "ok" }),
    ].join("\n") + "\n")
    await collector._handleTrace(filePath)

    assert.ok(appended.length > firstCount, "完整数据应被补采并产生新事件")
    const secondRoot = appended.slice(firstCount).find((event: any) => event.kind === "chain")
    assert.ok(secondRoot, "完整数据应产生新的根 chain 事件")
    assert.equal(secondRoot?.status, "ok", "完整 trace 的根状态应为 ok")
    assert.equal(collector.processed.size, 1, "完整 trace 应标记 processed")
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 补采沿用首次上报的会话归属，降级后恢复心跳也不换会话", async () => {

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-pin-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "7171")
  const collector = new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
    staleTraceMs: 60 * 1000,
  })
  const appended: any[] = []
  collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} } as any
  collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} } as any
  // 首次上报时心跳还没起来 —— registry 查不到该 PID，只能退到降级归属。
  let heartbeatUp = false
  collector.registry = {
    resolve: () => (heartbeatUp ? { sessionId: "sess-real", mode: "cli", version: "5.12.0" } : undefined),
  } as any
  collector._markProcessed = async (key: string) => { collector.processed.add(key) }

  const filePath = path.join(tracesDir, "trace_pin1.jsonl")
  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  const rootSessionOf = (events: any[]) => events.find((event: any) => event.kind === "chain")?.sessionId
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, [
      line("trace_start", { traceId: "pin-1", name: "cli", workerPid: 7171, hostname: "h", startedAt: "2026-12-07T13:00:00.000Z", status: "running" }),
      line("span_start", { traceId: "pin-1", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-07T13:00:00.000Z", status: "running" }),
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T13:00:02.000Z", status: "ok" }),
    ].join("\n") + "\n")

    // ① 心跳未起、文件已陈旧 → 按中断上报，归属只能是降级 key
    const old = new Date(Date.now() - 30 * 60 * 1000)
    await fsp.utimes(filePath, old, old)
    await collector._handleTrace(filePath)
    const degradedSession = rootSessionOf(appended)
    assert.ok(degradedSession, "首次按中断上报必须产生根 chain 事件")
    assert.match(String(degradedSession), /^wb-degraded-/, "心跳未起时应归入降级会话")
    assert.equal(collector.sessionAssignments.get("pin-1"), degradedSession, "首次上报必须钉住归属")

    // ② 心跳恢复 + 文件补全 → 补采必须沿用已钉住的归属，否则平台侧会多出一条记录
    heartbeatUp = true
    const firstCount = appended.length
    await fsp.appendFile(filePath, [
      line("span_start", { traceId: "pin-1", spanId: "s-gen", parentId: "s-agent", name: "generation", type: "generation", startedAt: "2026-12-07T13:00:01.000Z", status: "running" }),
      line("span_end", { spanId: "s-gen", endedAt: "2026-12-07T13:00:03.000Z", status: "ok" }),
      line("trace_end", { traceId: "pin-1", endedAt: "2026-12-07T13:00:03.000Z", status: "ok" }),
    ].join("\n") + "\n")
    await collector._handleTrace(filePath)

    const resumedSession = rootSessionOf(appended.slice(firstCount))
    assert.ok(resumedSession, "补采必须产生新的根 chain 事件")
    // 中断轮已经进过平台，此时若换成真实 sessionId，同一条 trace 就会分裂成两条记录。
    assert.equal(resumedSession, degradedSession, "补采必须沿用首次上报的会话归属，不能换会话")

    // ③ 归属要跨进程重启保持：新 collector 读同一状态目录，仍必须沿用原归属
    const restarted = new WorkBuddyCollector({
      homeDir: root,
      stateDir: path.join(root, "state"),
      workbuddyHome: path.join(root, "workbuddy"),
      endpoint: "http://127.0.0.1:9/not-used",
      apiKey: "test-key",
      staleTraceMs: 60 * 1000,
    })
    await restarted._loadSessionAssignments()
    assert.equal(restarted.sessionAssignments.get("pin-1"), degradedSession, "归属必须持久化，重启后仍沿用")
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 归属只钉不升级 —— 降级归属不会因心跳恢复被改成真实会话", async () => {

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-noupgrade-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "8181")
  const collector = new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
    staleTraceMs: 60 * 1000,
  })
  const appended: any[] = []
  collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} } as any
  collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} } as any
  let heartbeatUp = false
  collector.registry = {
    resolve: () => (heartbeatUp ? { sessionId: "sess-real", mode: "cli", version: "5.12.0" } : undefined),
  } as any
  collector._markProcessed = async (key: string) => { collector.processed.add(key) }

  const filePath = path.join(tracesDir, "trace_noup.jsonl")
  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  const rootEvent = (events: any[]) => events.find((event: any) => event.kind === "chain")
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, [
      line("trace_start", { traceId: "noup-1", name: "cli", workerPid: 8181, hostname: "h", startedAt: "2026-12-07T14:00:00.000Z", status: "running" }),
      line("span_start", { traceId: "noup-1", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-07T14:00:00.000Z", status: "running" }),
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T14:00:02.000Z", status: "ok" }),
    ].join("\n") + "\n")

    const old = new Date(Date.now() - 30 * 60 * 1000)
    await fsp.utimes(filePath, old, old)
    await collector._handleTrace(filePath)
    const degraded = rootEvent(appended)?.sessionId
    assert.match(String(degraded), /^wb-degraded-/, "心跳未起时首次上报应归入降级会话")

    heartbeatUp = true
    const firstCount = appended.length
    await fsp.appendFile(filePath, [
      line("trace_end", { traceId: "noup-1", endedAt: "2026-12-07T14:00:03.000Z", status: "ok" }),
    ].join("\n") + "\n")
    await collector._handleTrace(filePath)

    const resumed = rootEvent(appended.slice(firstCount))
    assert.ok(resumed, "补采必须产生新的根事件")
    // 冒烟断言：补采这次 registry 确实能给出真实会话，否则本用例不成立。
    assert.equal(collector.registry.resolve(8181)?.sessionId, "sess-real")
    // 关键断言：即使真实会话此时可用，也绝不改归属 —— 中断那条已带降级 sessionId
    // 进了平台，换归属只会再插一条孤儿记录。
    assert.equal(resumed.sessionId, degraded, "已钉住的降级归属不得被升级成真实会话")
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 待补采归属不被 5000 条上限淘汰，完整快照处理后才释放", async () => {

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-pending-pin-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "9191")
  const makeCollector = () => new WorkBuddyCollector({
    homeDir: root,
    stateDir: path.join(root, "state"),
    workbuddyHome: path.join(root, "workbuddy"),
    endpoint: "http://127.0.0.1:9/not-used",
    apiKey: "test-key",
    staleTraceMs: 60 * 1000,
  })
  let heartbeatUp = false
  const attach = (collector: any, appended: any[]) => {
    collector.writer = { append: async (event: any) => { appended.push(event) }, flush: async () => {} }
    collector.uploader = { flushOnce: async () => {}, start: () => {}, stop: () => {} }
    collector.registry = {
      resolve: () => (heartbeatUp ? { sessionId: "sess-real", mode: "cli", version: "5.12.0" } : undefined),
    }
    collector._markProcessed = async (key: string) => { collector.processed.add(key) }
    return collector
  }

  const appended: any[] = []
  const collector = attach(makeCollector(), appended)
  const line = (type: string, payload: any) =>
    JSON.stringify({ type, [type.startsWith("trace") ? "trace" : "span"]: payload })
  const rootSessionOf = (events: any[]) => events.find((event: any) => event.kind === "chain")?.sessionId
  const filePath = path.join(tracesDir, "trace_keep1.jsonl")
  try {
    await fsp.mkdir(tracesDir, { recursive: true })
    await fsp.writeFile(filePath, [
      line("trace_start", { traceId: "keep-1", name: "cli", workerPid: 9191, hostname: "h", startedAt: "2026-12-07T15:00:00.000Z", status: "running" }),
      line("span_start", { traceId: "keep-1", spanId: "s-agent", name: "cli", type: "agent", startedAt: "2026-12-07T15:00:00.000Z", status: "running" }),
    ].join("\n") + "\n")

    // ① 心跳未起 + 文件陈旧 → 按中断上报，钉住降级归属并标记为待补采
    const old = new Date(Date.now() - 30 * 60 * 1000)
    await fsp.utimes(filePath, old, old)
    await collector._handleTrace(filePath)
    const degradedSession = rootSessionOf(appended)
    assert.match(String(degradedSession), /^wb-degraded-/, "首次上报应为降级归属")
    assert.equal(collector.sessionAssignments.get("keep-1"), degradedSession)
    assert.ok(collector.pendingSessionAssignments.has("keep-1"), "中断上报的归属必须标记为待补采")

    // ② 长期运行后又钉了 6000 条已完成 trace 的归属 —— 待补采归属不能被上限挤掉
    for (let i = 0; i < 6000; i += 1) collector.sessionAssignments.set(`done-${i}`, `sess-${i}`)
    await collector._persistSessionAssignments()
    assert.equal(collector.sessionAssignments.get("keep-1"), degradedSession, "待补采归属不得被有界上限淘汰")
    assert.equal(collector.sessionAssignments.size, 5000, "其余归属仍按 5000 条上限收敛")

    // ③ 重启后仍要恢复「归属 + 待补采」标记，否则补采会换会话
    const restarted = attach(makeCollector(), appended)
    await restarted._loadSessionAssignments()
    assert.equal(restarted.sessionAssignments.get("keep-1"), degradedSession, "待补采归属必须持久化")
    assert.ok(restarted.pendingSessionAssignments.has("keep-1"), "待补采标记必须持久化")

    const beforeRestart = appended.length
    await restarted._handleTrace(filePath)
    assert.equal(appended.length, beforeRestart, '重启不应重复上报同一中断快照或重置超时')
    const snapshot = restarted.reportedIncomplete.get(path.relative(restarted.tracesDir, filePath).split(path.sep).join('/'))
    snapshot.reportedAt -= 600_001
    await restarted._handleTrace(filePath)
    const timeout = await replayCollectorTrace(packet(appended.slice(beforeRestart)))
    assert.equal(timeout.executions[0].traceStatus, 'timed_out')

    // ④ 完整快照补采成功 → 沿用原归属，并释放待补采标记
    heartbeatUp = true
    const firstCount = appended.length
    await fsp.appendFile(filePath, [
      line("span_end", { spanId: "s-agent", endedAt: "2026-12-07T15:00:02.000Z", status: "ok" }),
      line("trace_end", { traceId: "keep-1", endedAt: "2026-12-07T15:00:02.000Z", status: "ok" }),
    ].join("\n") + "\n")
    await restarted._handleTrace(filePath)
    assert.equal(rootSessionOf(appended.slice(firstCount)), degradedSession, "补采必须沿用待补采期间钉住的归属")
    assert.equal(restarted.pendingSessionAssignments.has("keep-1"), false, "完整快照落地后应释放待补采标记")

    const reloaded = makeCollector()
    await reloaded._loadSessionAssignments()
    assert.equal(reloaded.sessionAssignments.get("keep-1"), degradedSession, "已完成的归属回到普通有界缓存")
    assert.equal(reloaded.pendingSessionAssignments.has("keep-1"), false)
    assert.equal(reloaded.reportedIncomplete.size, 0)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('WorkBuddy JSONL keeps the latest session turn across interruptions, failures and offline replay', async () => {
  const replay = createCollectorReplay()
  function turn(id: string, start: number, status: 'running' | 'error' | 'ok') {
    const trace = { traceId: id, name: 'cli', startedAt: start, status }
    const span = { traceId: id, type: 'generation', name: 'generation', spanId: 'same-native-id', startedAt: start,
      toolInput: JSON.stringify([{ role: 'user', content: id }]) }
    const lines = [{ type: 'trace_start', trace }, { type: 'span_start', span },
      ...(status === 'running' ? [] : [
        { type: 'span_end', span: { ...span, endedAt: start + 200, status } },
        { type: 'trace_end', trace: { ...trace, endedAt: start + 300 } },
      ])]
    const doc = parseJsonlTrace(lines.map(line => JSON.stringify(line)).join('\n'))
    return mapWorkBuddyTrace(doc, { sessionId: 'one-session' })
  }
  const start = Date.parse('2026-12-18T00:00:00Z')
  const first = turn('first', start, 'ok')
  const partial = turn('second', start + 1000, 'running')
  const failed = turn('second', start + 1000, 'error')
  const last = turn('third', start + 2000, 'ok')
  for (const [events, status, calls] of [
    [first, 'success', 1], [partial, 'running', 2], [failed, 'failed', 2],
    [first, 'failed', 2], [last, 'success', 3], [failed, 'success', 3],
  ] as const) {
    await replay.ingest('traces', packet(events))
    const traces = await replay.read()
    assert.equal(traces.length, 1)
    const execution = traces[0].executions[0]
    assert.equal(execution.taskId, 'one-session')
    assert.equal(execution.traceStatus, status)
    assert.equal(execution.llmCalls, calls)
  }
  const retry = await replayCollectorTrace(packet([...partial, ...failed]))
  assert.equal(retry.executions[0].traceStatus, 'failed')
  assert.equal(retry.executions[0].llmCalls, 1)
})
