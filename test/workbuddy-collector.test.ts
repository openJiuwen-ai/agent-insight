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

import assert from "node:assert/strict"
import test from "node:test"
import { createRequire } from "node:module"

import { normalizeClaudeOtlpTraces } from "@/lib/ingest/claude-otel/otlp-json"
import { aggregateOtelTraceEvents } from "@/lib/ingest/otel/aggregate"
import { getOtelTraceAdapter } from "@/lib/ingest/otel/adapter-registry"

const require = createRequire(import.meta.url)
const { mapWorkBuddyTrace, normalizeUsage, extractUserQuery } = require("../scripts/workbuddy-collector/mapper.cjs")
const { extractSendPrompts, pickPromptForTrace, parseReqTimeMs } = require("../scripts/workbuddy-collector/sdk-log.cjs")
const { canonicalEventsToOtlp } = require("../scripts/agent-trace-collectors/shared/trace-transport.cjs")

/** 构造一条贴近真实结构的 WorkBuddy trace（trace + agent/generation/function/custom spans）。 */
function workbuddyTrace(overrides: {
  traceId: string
  start: string
  prompt: string
  model?: string
  completion?: string
  usage?: Record<string, unknown>
  tool?: { name: string; input: unknown; output: unknown }
}) {
  const usage = overrides.usage ?? {
    prompt_tokens: 500,
    completion_tokens: 120,
    total_tokens: 620,
    prompt_tokens_details: { cached_tokens: 448 },
    completion_tokens_details: { reasoning_tokens: 88 },
  }
  const spans: any[] = [
    {
      traceId: overrides.traceId,
      spanId: `${overrides.traceId}-agent`,
      parentId: null,
      name: "cli",
      type: "agent",
      startedAt: overrides.start,
      endedAt: overrides.start,
      status: "ok",
      agentName: "cli",
    },
    { traceId: overrides.traceId, spanId: `${overrides.traceId}-mcp1`, parentId: null, name: "mcp_tools", type: "custom", startedAt: overrides.start, endedAt: overrides.start, status: "ok" },
    {
      traceId: overrides.traceId,
      spanId: `${overrides.traceId}-gen`,
      parentId: `${overrides.traceId}-agent`,
      name: "generation",
      type: "generation",
      startedAt: overrides.start,
      endedAt: overrides.start,
      status: "ok",
      toolInput: JSON.stringify([
        { role: "system", content: "system prompt" },
        { role: "user", content: [{ type: "text", text: overrides.prompt }] },
      ]),
      toolOutput: JSON.stringify([
        {
          id: "resp-1",
          model: overrides.model ?? "hy4-preview",
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: overrides.completion ?? "done" } }],
          usage,
        },
      ]),
    },
  ]
  if (overrides.tool) {
    spans.push({
      traceId: overrides.traceId,
      spanId: `${overrides.traceId}-fn`,
      parentId: `${overrides.traceId}-gen`,
      name: overrides.tool.name,
      type: "function",
      startedAt: overrides.start,
      endedAt: overrides.start,
      status: "ok",
      toolName: overrides.tool.name,
      toolInput: JSON.stringify(overrides.tool.input),
      toolOutput: JSON.stringify(overrides.tool.output),
    })
  }
  return {
    trace: {
      traceId: overrides.traceId,
      name: "Agent workflow",
      startedAt: overrides.start,
      endedAt: overrides.start,
      status: "ok",
      spanCount: spans.length,
      totalTokens: 0,
    },
    spans,
  }
}

/** 采集端到服务端全链路：mapper → canonicalEventsToOtlp → normalize → aggregate。 */
function roundTrip(docs: any[], sessionId: string, enrichment: Record<string, unknown> = {}) {
  const canonical = docs.flatMap((doc) => mapWorkBuddyTrace(doc, { sessionId, ...enrichment }))
  // 采集器对 WorkBuddy 关闭本地路径脱敏（保留文件路径这一核心观测信号），此处对齐真实行为。
  const otlp = canonicalEventsToOtlp(canonical, { framework: "workbuddy", redactLocalPaths: false })
  const events = normalizeClaudeOtlpTraces(otlp, { receivedAt: "2026-09-06T00:00:00.000Z" })
  return { canonical, events, record: aggregateOtelTraceEvents(sessionId, events) }
}

test("normalizeUsage: 从模型响应精确提取 input/output/reasoning/cache", () => {
  const usage = normalizeUsage({
    prompt_tokens: 513,
    completion_tokens: 1105,
    total_tokens: 1618,
    prompt_tokens_details: { cached_tokens: 448 },
    completion_tokens_details: { reasoning_tokens: 1087 },
  })
  assert.equal(usage.input, 513)
  assert.equal(usage.output, 1105)
  assert.equal(usage.total, 1618)
  assert.equal(usage.reasoning, 1087)
  assert.equal(usage.cache, 448)
})

test("normalizeUsage: 无 usage 返回 undefined（不编造 0）", () => {
  assert.equal(normalizeUsage(undefined), undefined)
  assert.equal(normalizeUsage({}), undefined)
})

test("extractUserQuery: 剥离注入的 system-reminder，取 <user_query> 真实输入", () => {
  const injected = '<system-reminder data-role="user-context">\n<user_info>OS: win32</user_info>\n(6000 chars of context...)\n</system-reminder>\n<user_query>执行父子Agent协同架构_门店看板实例</user_query>'
  assert.equal(extractUserQuery(injected), "执行父子Agent协同架构_门店看板实例")
  // 无 user_query 标签时，剥掉 system-reminder 块
  assert.equal(extractUserQuery("<system-reminder>ctx</system-reminder>\n真实问题"), "真实问题")
  // 无任何标签时原样返回
  assert.equal(extractUserQuery("你好"), "你好")
})

test("SDK log (D3): 逐轮抽取干净用户输入并按 trace 起始时间关联", () => {
  // 模拟 requests:result 行：req id 前 13 位是该轮起始毫秒时间戳，userContent 是干净文本。
  const log = [
    '2026-09-07T03:46:14Z method:requests:result {"instanceId":"ci-8","state":[{"id":"req-1788752774543004","userMessageState":"completed","userContent":[{"type":"text","text":"跑一遍 parent-child-demo 的父子协同示例"}]}]}',
    '2026-09-07T03:46:17Z method:requests:result {"instanceId":"ci-8","state":[{"id":"req-1788752774543004","userContent":[{"type":"text","text":"跑一遍 parent-child-demo 的父子协同示例"}]}]}',
    '2026-09-07T03:50:09Z method:requests:result {"instanceId":"ci-8","state":[{"id":"req-1788753009104125","userMessageState":"completed","userContent":[{"type":"text","text":"我是谁"}]}]}',
  ].join("\n")
  const prompts = extractSendPrompts(log)
  assert.equal(prompts.length, 2) // 同一 req 的重复行去重
  assert.equal(prompts[0].text, "跑一遍 parent-child-demo 的父子协同示例")
  assert.equal(prompts[1].text, "我是谁")
  assert.equal(parseReqTimeMs("req-1788753009104125"), 1788753009104)
  // 第二轮 trace（03:50:10 起始）应关联到「我是谁」，而不是第一轮
  assert.equal(pickPromptForTrace(prompts, Date.parse("2026-09-07T03:50:10Z")), "我是谁")
  // 第一轮 trace（03:46:20 起始）应关联到第一轮提问
  assert.equal(pickPromptForTrace(prompts, Date.parse("2026-09-07T03:46:20Z")), "跑一遍 parent-child-demo 的父子协同示例")
})

test("WorkBuddy: enrichment.userPrompt（来自 D3）优先于被截断的 toolInput", () => {
  // 模拟 toolInput 被截断到无法解析（长对话丢失当前轮提问）
  const doc = {
    trace: { traceId: "trace-trunc", name: "Agent workflow", startedAt: "2026-09-07T03:50:10.000Z", endedAt: "2026-09-07T03:50:20.000Z", status: "ok" },
    spans: [
      { traceId: "trace-trunc", spanId: "a", parentId: null, name: "cli", type: "agent", startedAt: "2026-09-07T03:50:10.100Z", endedAt: "2026-09-07T03:50:20.000Z", status: "ok", agentName: "cli" },
      {
        traceId: "trace-trunc", spanId: "g", parentId: "a", name: "generation", type: "generation",
        startedAt: "2026-09-07T03:50:11.000Z", endedAt: "2026-09-07T03:50:19.000Z", status: "ok",
        toolInput: '[{"role":"system","content":"...huge..."},{"role":"user","content":[{"type":"text","text":"<user_query>历史轮问题', // 截断的非法 JSON
        toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "你是大大" } }], usage: { prompt_tokens: 90000, completion_tokens: 30, total_tokens: 90030 } }]),
      },
    ],
  }
  const events = mapWorkBuddyTrace(doc, { sessionId: "sess-trunc", userPrompt: "我是谁" })
  const root = events.find((e: any) => e.kind === "chain")
  assert.equal(root.attributes["workbuddy.user_prompt"], "我是谁")
})

test("WorkBuddy round-trip: USER 节点取 <user_query> 内容，不含 system-reminder", () => {
  const doc = workbuddyTrace({
    traceId: "trace-uq",
    start: "2026-09-07T00:00:01.000Z",
    prompt: '<system-reminder data-role="user-context"><user_info>OS: win32</user_info></system-reminder>\n<user_query>门店看板实例</user_query>',
    completion: "好的",
  })
  const { record } = roundTrip([doc], "sess-uq")
  assert.ok(record)
  assert.equal(record.query, "门店看板实例")
  const user = record.interactions?.find((i: any) => i.role === "user")
  assert.equal(user?.content, "门店看板实例")
  assert.ok(!String(user?.content).includes("system-reminder"))
})

test("WorkBuddy round-trip: 单轮 trace 聚合出精确 token 与工具调用", () => {
  const doc = workbuddyTrace({
    traceId: "trace-1",
    start: "2026-09-06T00:00:01.000Z",
    prompt: "你好",
    completion: "你好，有什么可以帮你？",
    tool: { name: "Read", input: { file_path: "README.md" }, output: { title: "Read 3 lines", content: "hello" } },
  })
  const { events, record } = roundTrip([doc], "sess-1", {
    mode: "craft",
    sessionTotals: { used: 620, size: 300000 },
  })

  // 命中 workbuddy adapter（而非 generic 兜底）
  assert.equal(getOtelTraceAdapter(events)?.id, "workbuddy")

  assert.ok(record)
  assert.equal(record.task_id, "sess-1")
  assert.equal(record.framework, "workbuddy")
  assert.equal(record.model, "hy4-preview")
  assert.equal(record.query, "你好")
  assert.equal(record.final_result, "你好，有什么可以帮你？")
  // 精确逐轮 token（来自 generation.toolOutput.usage）
  assert.equal(record.tokens, 620)
  assert.equal(record.input_tokens, 500)
  assert.equal(record.output_tokens, 120)
  assert.equal(record.reasoning_tokens, 88)
  assert.equal(record.cache_read_input_tokens, 448)
  // 会话级上下文占用快照（来自 D4），与逐轮 token 分开表达
  assert.equal(record.context_window_limit, 300000)
  assert.equal(record.workbuddy_session_context_tokens, 620)
  assert.equal(record.context_window_source, "workbuddy_local_sqlite")
  // 交互：user → assistant(带工具调用)
  assert.equal(record.interactions?.[0]?.role, "user")
  assert.equal(record.interactions?.[0]?.content, "你好")
  const assistant = record.interactions?.find((i: any) => i.role === "assistant")
  assert.ok(assistant)
  assert.equal(assistant.tool_calls?.length, 1)
  assert.equal(assistant.tool_calls?.[0]?.function?.name, "Read")
  assert.equal(record.llm_call_count, 1)
  assert.equal(record.tool_call_count, 1) // mcp_tools 噪声 span 不计入
})

test("WorkBuddy round-trip: 保留真实文件路径（不脱敏为 [LOCAL_PATH]），但密钥仍脱敏", () => {
  const doc = workbuddyTrace({
    traceId: "trace-path",
    start: "2026-09-06T00:00:01.000Z",
    prompt: "读文件",
    tool: {
      name: "Read",
      input: { file_path: "C:\\Users\\Administrator\\.workbuddy\\USER.md", api_key: "sk-abcdef1234567890" },
      output: { content: "hi" },
    },
  })
  const { record } = roundTrip([doc], "sess-path")
  const call = record?.interactions?.find((i: any) => i.tool_calls?.length)?.tool_calls?.[0]
  assert.ok(call)
  // 文件路径完整保留（编码 Agent 的核心信号）
  assert.equal(call.function?.arguments?.file_path, "C:\\Users\\Administrator\\.workbuddy\\USER.md")
  // 但密钥仍被脱敏
  assert.equal(call.function?.arguments?.api_key, "[REDACTED]")
})

test("WorkBuddy round-trip: 多条 trace 归并为一个多轮会话", () => {
  const t1 = workbuddyTrace({ traceId: "trace-a", start: "2026-09-06T00:00:01.000Z", prompt: "第一轮问题", completion: "第一轮回答" })
  const t2 = workbuddyTrace({ traceId: "trace-b", start: "2026-09-06T00:01:00.000Z", prompt: "第二轮问题", completion: "第二轮回答", usage: { prompt_tokens: 700, completion_tokens: 80, total_tokens: 780 } })
  const { record } = roundTrip([t1, t2], "sess-multi", { sessionTotals: { used: 780, size: 200000 } })

  assert.ok(record)
  // 首轮用户提问作为会话 query
  assert.equal(record.query, "第一轮问题")
  // 两轮用户 + 两轮 assistant
  const users = record.interactions?.filter((i: any) => i.role === "user") ?? []
  const assistants = record.interactions?.filter((i: any) => i.role === "assistant") ?? []
  assert.equal(users.length, 2)
  assert.equal(assistants.length, 2)
  // token 为两轮精确 usage 汇总
  assert.equal(record.tokens, 620 + 780)
  assert.equal(record.llm_call_count, 2)
})

test("WorkBuddy: 跳过内部标题生成器 trace（不产生 <session> 污染的 USER 节点）", () => {
  // terminalTitleGenerator 是内部标题生成调用，把首条消息包在 <session> 里喂 LLM。
  const titleGenDoc = {
    trace: { traceId: "trace-title", name: "Agent workflow", startedAt: "2026-09-06T00:00:00.000Z", endedAt: "2026-09-06T00:00:08.000Z", status: "ok" },
    spans: [
      { traceId: "trace-title", spanId: "t-agent", parentId: null, name: "terminalTitleGenerator", type: "agent", startedAt: "2026-09-06T00:00:00.100Z", endedAt: "2026-09-06T00:00:08.000Z", status: "ok", agentName: "terminalTitleGenerator" },
      {
        traceId: "trace-title", spanId: "t-gen", parentId: "t-agent", name: "generation", type: "generation",
        startedAt: "2026-09-06T00:00:00.500Z", endedAt: "2026-09-06T00:00:08.000Z", status: "ok",
        toolInput: JSON.stringify([
          { role: "system", content: "Generate a concise title..." },
          { role: "user", content: [{ type: "text", text: "<session>\n执行父子Agent协同架构_门店看板实例\n</session>" }] },
        ]),
        toolOutput: JSON.stringify([{ model: "hy3", choices: [{ message: { role: "assistant", content: "{\"title\":\"门店看板\"}" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }]),
      },
    ],
  }
  // mapper 直接跳过整条内部 trace
  const events = mapWorkBuddyTrace(titleGenDoc, { sessionId: "sess-title" })
  assert.equal(events.length, 0)

  // 端到端：标题生成器 trace 不产生任何 record（更不会有 <session> 的 USER 节点）
  const { record } = roundTrip([titleGenDoc], "sess-title")
  assert.equal(record, null)
})

test("WorkBuddy: 跳过内部 contentAnalyzer trace（无 <user_query> 的内部子调用）", () => {
  const doc = {
    trace: { traceId: "trace-ca", name: "Agent workflow", startedAt: "2026-09-07T00:00:00.000Z", endedAt: "2026-09-07T00:00:05.000Z", status: "ok" },
    spans: [
      { traceId: "trace-ca", spanId: "ca-agent", parentId: null, name: "contentAnalyzer", type: "agent", startedAt: "2026-09-07T00:00:00.100Z", endedAt: "2026-09-07T00:00:05.000Z", status: "ok", agentName: "contentAnalyzer" },
      {
        traceId: "trace-ca", spanId: "ca-gen", parentId: "ca-agent", name: "generation", type: "generation",
        startedAt: "2026-09-07T00:00:01.000Z", endedAt: "2026-09-07T00:00:04.000Z", status: "ok",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "## Web Content to Analyze\n..." }] }]),
        toolOutput: JSON.stringify([{ model: "hy3", choices: [{ message: { role: "assistant", content: "analysis" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }]),
      },
    ],
  }
  assert.equal(mapWorkBuddyTrace(doc, { sessionId: "sess-ca" }).length, 0)
})

test("WorkBuddy round-trip: cli + 内部子 Agent 混合 trace，根提问取真实 <user_query>", () => {
  const traceId = "trace-mixed"
  const doc = {
    trace: { traceId, name: "Agent workflow", startedAt: "2026-09-07T00:00:00.000Z", endedAt: "2026-09-07T00:00:10.000Z", status: "ok" },
    spans: [
      { traceId, spanId: "m-agent", parentId: null, name: "cli", type: "agent", startedAt: "2026-09-07T00:00:00.100Z", endedAt: "2026-09-07T00:00:10.000Z", status: "ok", agentName: "cli" },
      // 内部 contentAnalyzer 子调用先出现（无 <user_query>），不应被当成用户提问
      {
        traceId, spanId: "m-ca", parentId: "m-agent", name: "generation", type: "generation",
        startedAt: "2026-09-07T00:00:01.000Z", endedAt: "2026-09-07T00:00:02.000Z", status: "ok",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "## Web Content to Analyze\n..." }] }]),
        toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "内部分析" } }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }]),
      },
      // 真实用户轮
      {
        traceId, spanId: "m-cli", parentId: "m-agent", name: "generation", type: "generation",
        startedAt: "2026-09-07T00:00:03.000Z", endedAt: "2026-09-07T00:00:04.000Z", status: "ok",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: '<system-reminder>ctx</system-reminder>\n<user_query>真实问题</user_query>' }] }]),
        toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "回答" } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }]),
      },
    ],
  }
  const { record } = roundTrip([doc], "sess-mixed")
  assert.ok(record)
  assert.equal(record.query, "真实问题")
  const users = record.interactions?.filter((i: any) => i.role === "user") ?? []
  assert.equal(users[0]?.content, "真实问题")
})

test("WorkBuddy round-trip: generation 缺失 usage 时不编造 token", () => {
  const doc = workbuddyTrace({ traceId: "trace-nousage", start: "2026-09-06T00:00:01.000Z", prompt: "hi", usage: {} as any })
  // 把 toolOutput 的 usage 清空
  const gen = doc.spans.find((s: any) => s.type === "generation")
  gen.toolOutput = JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "ok" } }] }])
  const { record } = roundTrip([doc], "sess-nousage")
  assert.ok(record)
  assert.equal(record.tokens, undefined)
  assert.equal(record.input_tokens, undefined)
  assert.equal(record.output_tokens, undefined)
})

// 真实 WorkBuddy 结构：function 与 generation 都平级挂在 agent span 之下，
// 工具与其对应的那次 LLM 之间没有父子链——必须按时间就近归属，否则所有工具会挤到最后一个 assistant。
function interleavedTrace() {
  const traceId = "trace-seq"
  const agentId = `${traceId}-agent`
  const gen = (n: number, ms: string) => ({
    traceId, spanId: `${traceId}-gen${n}`, parentId: agentId, name: "generation", type: "generation",
    startedAt: ms, endedAt: ms, status: "ok",
    toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "问题" }] }]),
    toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: `回答${n}` } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }]),
  })
  const fn = (name: string, ms: string) => ({
    traceId, spanId: `${traceId}-fn-${name}`, parentId: agentId, name, type: "function",
    startedAt: ms, endedAt: ms, status: "ok", toolName: name,
    toolInput: JSON.stringify({ x: 1 }), toolOutput: JSON.stringify({ content: "ok" }),
  })
  return {
    trace: { traceId, name: "Agent workflow", startedAt: "2026-09-06T00:00:00.000Z", endedAt: "2026-09-06T00:00:10.000Z", status: "ok" },
    spans: [
      { traceId, spanId: agentId, parentId: null, name: "cli", type: "agent", startedAt: "2026-09-06T00:00:00.500Z", endedAt: "2026-09-06T00:00:10.000Z", status: "ok", agentName: "cli" },
      gen(1, "2026-09-06T00:00:01.000Z"),
      fn("ToolA", "2026-09-06T00:00:02.000Z"),
      gen(2, "2026-09-06T00:00:03.000Z"),
      fn("ToolB", "2026-09-06T00:00:04.000Z"),
    ],
  }
}

test("WorkBuddy round-trip: 工具按时间就近归属到对应的 LLM（不全挤到最后一个）", () => {
  const { record } = roundTrip([interleavedTrace()], "sess-seq", { sessionTotals: { used: 240, size: 200000 } })
  assert.ok(record)
  const assistants = record.interactions?.filter((i: any) => i.role === "assistant") ?? []
  assert.equal(assistants.length, 2)
  // ToolA 挂到第一次 LLM，ToolB 挂到第二次 LLM —— 而不是两个都挂在最后一个
  assert.equal(assistants[0].tool_calls?.length, 1)
  assert.equal(assistants[0].tool_calls?.[0]?.function?.name, "ToolA")
  assert.equal(assistants[1].tool_calls?.length, 1)
  assert.equal(assistants[1].tool_calls?.[0]?.function?.name, "ToolB")
  assert.equal(record.tool_call_count, 2)
  // latency 单位为毫秒（与详情页 formatDurationMs / 链路树根节点同源），trace 跨度 10s = 10000ms
  assert.equal(record.latency, 10000)
})

test("WorkBuddy round-trip: 'Agent' 工具（子 Agent 派发）按普通 TOOL 显示，不特殊处理成子 Agent", () => {
  const traceId = "trace-spawn"
  const agentId = `${traceId}-agent`
  const doc = {
    trace: { traceId, name: "Agent workflow", startedAt: "2026-09-06T00:00:00.000Z", endedAt: "2026-09-06T00:00:10.000Z", status: "ok" },
    spans: [
      { traceId, spanId: agentId, parentId: null, name: "cli", type: "agent", startedAt: "2026-09-06T00:00:00.500Z", endedAt: "2026-09-06T00:00:10.000Z", status: "ok", agentName: "cli" },
      {
        traceId, spanId: `${traceId}-gen`, parentId: agentId, name: "generation", type: "generation",
        startedAt: "2026-09-06T00:00:01.000Z", endedAt: "2026-09-06T00:00:01.500Z", status: "ok",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "<user_query>协同分析</user_query>" }] }]),
        toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "派发子 Agent" } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }]),
      },
      {
        traceId, spanId: "span_b891b13aacfd48f3a7b02963", parentId: agentId, name: "Agent", type: "function",
        startedAt: "2026-09-06T00:00:02.000Z", endedAt: "2026-09-06T00:00:08.000Z", status: "ok", toolName: "Agent",
        toolInput: JSON.stringify({ description: "数据代理", prompt: "严格按契约生成数据", subagent_type: "general-purpose" }),
        toolOutput: JSON.stringify({ content: "已生成并通过校验" }),
      },
    ],
  }
  const { record } = roundTrip([doc], "sess-spawn")
  assert.ok(record)
  const assistant = record.interactions?.find((i: any) => i.role === "assistant" && i.tool_calls?.length)
  assert.ok(assistant)
  const call = assistant.tool_calls[0]
  // 子 Agent 调用本质是普通工具调用：保留原始工具名 "Agent"，不转成 task，也不合成子 Agent 节点
  assert.equal(call.function?.name, "Agent")
  assert.equal(call.original_tool_name, "Agent")
  assert.equal(call.tool_type, "function")
  // 参数与报告输出照常保留，可在 TOOL 节点里查看
  assert.equal(call.function?.arguments?.subagent_type, "general-purpose")
  assert.ok(String(call.result).includes("已生成并通过校验"))
  // 不再产生任何 role='subagent' 的交互
  assert.equal(record.interactions?.some((i: any) => i.role === "subagent"), false)
  assert.equal(record.tool_call_count, 1)
})

test("WorkBuddy round-trip: Agent 名称归一化为 WorkBuddy，状态标记为已完成", () => {
  const { record } = roundTrip([interleavedTrace()], "sess-name")
  assert.ok(record)
  // 内部 root agent 名 'cli' → 展示为 WorkBuddy
  assert.equal(record.agentName, "WorkBuddy")
  assert.equal(record.agent, "WorkBuddy")
  // trace_completed_at / trace_status 已设，界面「执行状态」才会显示已完成
  assert.ok(record.trace_completed_at)
  assert.equal(record.trace_status, "success")
})

test("WorkBuddy round-trip: 同一 session 内旧中断 + 新成功，整体状态按最新成功轮次", () => {
  const t1 = workbuddyTrace({
    traceId: "trace-old-incomplete",
    start: "2026-09-06T00:00:00.000Z",
    prompt: "旧中断问题",
    completion: "",
  })
  // 模拟采集端给旧 trace 打 incomplete 标记
  ;(t1.trace as any).status = "running"
  ;(t1 as any).complete = false

  const t2 = workbuddyTrace({
    traceId: "trace-new-success",
    start: "2026-09-06T00:01:00.000Z",
    prompt: "新成功问题",
    completion: "新成功回答",
  })

  const { record } = roundTrip([t1, t2], "sess-mixed-state")
  assert.ok(record)
  // 最新一轮是成功的，会话整体应显示完成/成功，而不是被旧中断拖成 running
  assert.equal(record.trace_status, "success")
  assert.ok(record.trace_completed_at)
})

test("WorkBuddy round-trip: 根 span 失败时 trace_status 应为 failed", () => {
  const traceId = "trace-err"
  const doc = {
    trace: { traceId, name: "Agent workflow", startedAt: "2026-09-06T00:00:00.000Z", endedAt: "2026-09-06T00:00:05.000Z", status: "error" },
    spans: [
      { traceId, spanId: "e-agent", parentId: null, name: "cli", type: "agent", startedAt: "2026-09-06T00:00:00.100Z", endedAt: "2026-09-06T00:00:05.000Z", status: "ok", agentName: "cli" },
      {
        traceId, spanId: "e-gen", parentId: "e-agent", name: "generation", type: "generation",
        startedAt: "2026-09-06T00:00:01.000Z", endedAt: "2026-09-06T00:00:04.000Z", status: "error", error: "generation failed",
        toolInput: JSON.stringify([{ role: "user", content: [{ type: "text", text: "<user_query>失败场景</user_query>" }] }]),
        toolOutput: JSON.stringify([{ model: "hy4-preview", choices: [{ message: { role: "assistant", content: "" } }], usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 } }]),
      },
    ],
  }
  const { record } = roundTrip([doc], "sess-err")
  assert.ok(record)
  assert.equal(record.trace_status, "failed")
})

test('WorkBuddy collection adds no dataset metadata and generation does not trust synthetic requestMessages', async () => {
  const { normalizeSourceUnits } = await import('../src/server/trace-datasets/trace-analysis');
  const docs = [workbuddyTrace({ traceId: 'first', start: '2026-09-06T01:00:00Z', prompt: '计算 2 + 3', completion: '5' }), workbuddyTrace({ traceId: 'second', start: '2026-09-06T01:01:00Z', prompt: '再乘以 2', completion: '10' })];
  const { canonical, record } = roundTrip(docs, 'existing-session');
  assert.ok(record);
  assert.ok(canonical.every((e: any) => !Object.keys(e.attributes || {}).some(key => key.includes('dataset_boundary'))));
  assert.ok((record.interactions as any[]).every(e => !('traceDatasetBoundary' in e)));
  const before = JSON.stringify(record);
  const result = normalizeSourceUnits({ query: record.query || '', finalResult: record.final_result || '', completed: true, failed: false, isSubagent: false, platform: 'workbuddy', events: record.interactions as any });
  assert.deepEqual(result.units.map(u => [u.input, u.reference_output]), [['计算 2 + 3', '5'], ['再乘以 2', '10']]);
  assert.deepEqual(result.exclusions, []);
  assert.equal(JSON.stringify(record), before);
});

test("WorkBuddy 5.12 JSONL traces: span_start/span_end 按 spanId 合并成 canonical 文档", async () => {
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { record } = roundTrip([doc], "sess-jsonl")
  assert.ok(record)
  assert.equal(record.agentName, "WorkBuddy")
  assert.equal(record.query, "统计目录大小")
})

test("WorkBuddy JSONL traces: 末尾半写入行不丢已完整事件，trace_end 仍是权威收尾标记", async () => {
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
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
  const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
  assert.throws(() => parseJsonlTrace('{"foo":"bar"}\n'), /not a trace event stream/)
})

/**
 * 增量写入回归：直接驱动 _handleTrace，覆盖「文件稳定但流未写完」这条真实路径。
 * 这里必须打桩 writer/uploader/registry —— 目的是验证「未完成不标记 processed」的
 * 数据面行为，而不是走真实 spool 与网络。
 */
test("WorkBuddy JSONL traces: 未写完的文件不标记 processed，写完后再补采且只上报一次", async () => {
  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-jsonl-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "4242")
  const collector = new WorkBuddyCollector({
    homeDir: root,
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
  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-stale-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "5151")
  const collector = new WorkBuddyCollector({
    homeDir: root,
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

    // 端到端：经 mapper → OTLP → adapter 后，record 不能被标成 success
    const { parseJsonlTrace } = await import("../scripts/workbuddy-collector/collector.mjs")
    const parsed = parseJsonlTrace(await fsp.readFile(filePath, "utf8"))
    const { record } = roundTrip([parsed], "sess-crash")
    assert.ok(record)
    assert.equal(record.trace_status, "running", "截断 trace 不能落成 success")
    assert.equal(record.trace_completed_at, null, "未收尾就不能写完成时间")
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy JSONL traces: 中断后追加完整事件可补采并替换中断数据", async () => {  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-resume-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "6161")
  const collector = new WorkBuddyCollector({
    homeDir: root,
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
  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-pin-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "7171")
  const collector = new WorkBuddyCollector({
    homeDir: root,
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
  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-noupgrade-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "8181")
  const collector = new WorkBuddyCollector({
    homeDir: root,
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
  const os = await import("node:os")
  const fsp = await import("node:fs/promises")
  const path = await import("node:path")
  const { WorkBuddyCollector } = await import("../scripts/workbuddy-collector/collector.mjs")

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "wb-pending-pin-"))
  const tracesDir = path.join(root, "workbuddy", "traces", "9191")
  const makeCollector = () => new WorkBuddyCollector({
    homeDir: root,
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
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test("WorkBuddy round-trip: 并行 Trace 的工具仅按本 Trace 内的时间归属", () => {
  const other = workbuddyTrace({
    traceId: "trace-parallel", start: "2026-09-06T00:00:01.500Z", prompt: "并行任务", completion: "并行回答",
  })
  const { record } = roundTrip([interleavedTrace(), other], "sess-parallel")
  assert.ok(record)
  const assistants = record.interactions?.filter((i: any) => i.role === "assistant") ?? []
  assert.deepEqual(assistants.map((i: any) => [i.content, i.tool_calls?.[0]?.function?.name]), [
    ["回答1", "ToolA"], ["并行回答", undefined], ["回答2", "ToolB"],
  ])
  assert.equal(record.tool_call_count, 2)
})

test("WorkBuddy round-trip: 缺少模型调用的 Trace 不把工具挂到另一轮回答", () => {
  const first = workbuddyTrace({ traceId: "trace-first", start: "2026-09-06T00:00:00.000Z", prompt: "第一轮" })
  const partial = interleavedTrace()
  partial.spans = partial.spans.filter(span => span.type !== "generation")
  const { record, events } = roundTrip([first, partial], "sess-partial")
  assert.ok(record)
  const assistants = record.interactions?.filter((i: any) => i.role === "assistant") ?? []
  assert.equal(assistants.find((i: any) => i.content)?.tool_calls?.length ?? 0, 0)
  const toolTrace = events.find(event => event.kind === "tool")?.traceId
  assert.ok(toolTrace)
  const standalone = assistants.filter((i: any) => i.traceId === toolTrace)
  assert.deepEqual(standalone.map((i: any) => i.tool_calls?.[0]?.function?.name), ["ToolA", "ToolB"])
  assert.equal(record.llm_call_count, 1)
})

test("WorkBuddy round-trip: 同一 Trace 内显式父模型优先于较近的模型", () => {
  const doc = interleavedTrace()
  const tool = doc.spans.find(span => span.name === "ToolB")
  assert.ok(tool)
  tool.parentId = "trace-seq-gen1"
  const { record } = roundTrip([doc], "sess-parent")
  assert.ok(record)
  const assistants = record.interactions?.filter((i: any) => i.role === "assistant") ?? []
  assert.deepEqual(assistants[0].tool_calls?.map((call: any) => call.function.name), ["ToolA", "ToolB"])
  assert.equal(assistants[1].tool_calls?.length ?? 0, 0)
})
