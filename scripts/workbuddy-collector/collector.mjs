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
 * WorkBuddy Trace Collector —— 独立常驻进程。
 *
 * 职责：监听 ~/.workbuddy/traces/<pid>/trace_*.json 新文件 → 关联 sessionId（Session
 * Registry）→ 只读查询 workbuddy.db 补全 mode/model/会话级 token 快照 → 映射为 canonical
 * events → 写入共享 spool → 触发上传。与 WorkBuddy 进程完全解耦，互不影响。
 *
 * 运行：node collector.mjs   （由 workbuddy_setup.mjs 注册的计划任务在登录时自动拉起）
 * 配置优先级：CLI/env > ~/.agent-insight/otel_data/workbuddy/config.json
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

import { SessionRegistry, defaultSessionsDir } from "./session-registry.mjs";

const require = createRequire(import.meta.url);
const {
  DurableTraceWriter,
  DurableTraceUploader,
  acquireProcessLock,
  releaseProcessLock,
  apiKeyHash,
} = require("../agent-trace-collectors/shared/trace-transport.cjs");
const { FRAMEWORK, mapWorkBuddyTrace } = require("./mapper.cjs");
const { extractSendPrompts, pickPromptForTrace } = require("./sdk-log.cjs");

const logger = console;

/**
 * 从 SDK 会话日志（D3）读取该轮真实用户输入（干净、未截断）。
 * trace 的 toolInput 会被 WorkBuddy 截断在 ~100KB，长对话时当前轮提问会丢失，
 * 因此优先用 D3 的 userContent，按 trace 起始时间关联到对应轮次。
 */
async function readUserPromptFromSdkLog(wbHome, sessionId, traceStartMs) {
  try {
    const logsRoot = path.join(wbHome, "logs");
    const dates = await fsp.readdir(logsRoot).catch(() => []);
    let combined = "";
    for (const date of dates) {
      const p = path.join(logsRoot, date, "sdk", "conversations", `${sessionId}.log`);
      try { combined += await fsp.readFile(p, "utf8"); } catch { /* 该日期下无此会话日志 */ }
    }
    if (!combined) return undefined;
    return pickPromptForTrace(extractSendPrompts(combined), traceStartMs);
  } catch {
    return undefined;
  }
}

function workbuddyHome(homeDir = os.homedir()) {
  return path.join(homeDir, ".workbuddy");
}

function collectorStateRoot(homeDir = os.homedir()) {
  return path.join(homeDir, ".agent-insight", "otel_data", FRAMEWORK);
}

async function loadConfig(homeDir = os.homedir()) {
  const configPath = path.join(collectorStateRoot(homeDir), "config.json");
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(await fsp.readFile(configPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") logger.warn(`[workbuddy] config read failed: ${error?.message}`);
  }
  const endpoint = process.env.AGENT_INSIGHT_OTLP_ENDPOINT || fileConfig.endpoint;
  const apiKey = process.env.AGENT_INSIGHT_API_KEY || fileConfig.apiKey;
  if (!endpoint || !apiKey) {
    throw new Error(
      "缺少 endpoint 或 apiKey。请通过 workbuddy_setup.mjs 安装，或设置 " +
      "AGENT_INSIGHT_OTLP_ENDPOINT / AGENT_INSIGHT_API_KEY 环境变量。",
    );
  }
  return { endpoint, apiKey };
}

/** 只读查询 workbuddy.db（best-effort）：mode / model / session_usage 快照。node:sqlite 不可用时降级为空。 */
async function readSessionEnrichment(dbPath, sessionId) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    return {}; // 运行时无 node:sqlite（Node < 22.5）→ 降级，不阻塞采集
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    logger.warn?.(`[workbuddy] sqlite open failed (skip enrichment): ${error?.message}`);
    return {};
  }
  try {
    const out = {};
    try {
      const row = db.prepare("SELECT used, size FROM session_usage WHERE session_id = ?").get(sessionId);
      if (row) out.sessionTotals = { used: Number(row.used), size: Number(row.size) };
    } catch { /* schema 变化 → 该字段缺失即降级 */ }
    try {
      const row = db.prepare("SELECT mode, model FROM sessions WHERE id = ?").get(sessionId);
      if (row) {
        out.mode = row.mode || undefined;
        out.model = row.model || undefined;
      }
    } catch { /* 同上 */ }
    return out;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 等待文件 mtime 静止（防止读到半写文件）。 */
async function waitForStableFile(filePath, { quietMs = 200, maxWaitMs = 5000 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  let lastSize = -1;
  let lastMtime = -1;
  while (Date.now() < deadline) {
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return false;
    }
    if (stat.size === lastSize && stat.mtimeMs === lastMtime && stat.size > 0) return true;
    lastSize = stat.size;
    lastMtime = stat.mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, quietMs));
  }
  return true;
}

function pidFromTracePath(tracePath) {
  const parent = path.basename(path.dirname(tracePath));
  return /^\d+$/.test(parent) ? Number(parent) : null;
}

/**
 * 未收尾 trace 的陈旧阈值：超过该时长没有任何新事件，就认为写入方已中断（进程崩溃 /
 * 被 kill），不再等待 trace_end，按已知 payload 如实上报。取 10 分钟是为了远大于任何
 * 正常的 LLM 生成间隔，又能在崩溃后及时补采。
 */
const STALE_TRACE_MS = 10 * 60 * 1000;

/**
 * traceId → 首次上报时确定的 sessionId 的有界缓存。
 * 已完成 trace 只需保留最近 N 条；待补采的 trace 另用 pendingSessionAssignments 保护，
 * 不会被这里的上限淘汰。
 */
const SESSION_ASSIGNMENT_LIMIT = 5000;
const PENDING_ASSIGNMENT_LIMIT = 5000;
/** 待补采归属的兜底有效期，防止 trace_end 永远不来时状态目录无界增长。 */
const PENDING_ASSIGNMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 与 mapper.cjs 的 toMs() 对齐：接受数字时间戳与可解析字符串，拒绝空值。
 * 这里不能直接用 Date.parse —— 它遇到数字/空串会返回 NaN，而 mapper 是接受的，
 * 两边口径不一致会让时间轴静默错位（mapper 随后用 Date.now() 兜底）。
 */
function toMs(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * WorkBuddy 5.12+ 将 trace 落盘格式从单个 JSON 文档改成 JSONL 事件流：
 *   {"type":"trace_start","trace":{...}}
 *   {"type":"span_start","span":{...}}
 *   {"type":"span_end","span":{...}}
 *   {"type":"trace_end","trace":{...}}
 * 这里按 spanId 聚合回 mapper 期望的 { trace, spans } 结构。
 *
 * 与静态 .json 的关键差别：JSONL 是**追加写入**的事件流，读到的可能只是半截。
 * 因此额外返回 complete：以 trace_end 作为权威收尾标记，只有见到它才认为这条 trace
 * 已经写完。调用方必须据此决定「立即上报」还是「留给下一轮扫描」，否则会把截断数据
 * 当成完整 trace 钉死在 processed 里，后续事件永久丢失。
 */
export function parseJsonlTrace(text) {
  let trace = null;
  const spans = new Map();
  let sawTraceEnd = false;
  const rawLines = String(text).split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      // 末尾半写入的行跳过；是否「写完」由 trace_end 决定，不靠尾行猜测：
      // trace_end 一旦出现就是权威收尾，尾部残字节不该反过来否定它。
      continue;
    }
    if (!event || typeof event !== "object") continue;
    if ((event.type === "trace_start" || event.type === "trace_end") && event.trace) {
      if (event.type === "trace_end") sawTraceEnd = true;
      trace = { ...(trace || {}), ...event.trace };
    } else if ((event.type === "span_start" || event.type === "span_end") && event.span) {
      const span = event.span;
      if (!span.spanId) continue;
      spans.set(span.spanId, { ...(spans.get(span.spanId) || {}), ...span });
    }
  }
  const list = Array.from(spans.values());
  if (!trace && list.length === 0) throw new Error("not a trace event stream");

  // trace_start 里的 startedAt/endedAt/status 多为 null/"running"，span_start 同理；
  // 只有 span_end / trace_end 才带最终值。用事件流自身的终态补全，而不是凭空收敛。
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const span of list) {
    const started = toMs(span?.startedAt);
    const ended = toMs(span?.endedAt);
    if (started !== undefined) minStart = Math.min(minStart, started);
    if (ended !== undefined) maxEnd = Math.max(maxEnd, ended);
  }
  const complete = sawTraceEnd;
  if (!trace) {
    trace = {
      traceId: list[0]?.traceId || null,
      name: "Agent workflow",
      status: complete ? "ok" : "running",
    };
  }
  if (trace.startedAt == null && minStart !== Infinity) trace.startedAt = new Date(minStart).toISOString();
  // 流没写完时不能补 endedAt：用部分 span 的 maxEnd 冒充结束时间，会让截断记录
  // 在 UI 上显示成「已完成、耗时很短」。
  if (complete && trace.endedAt == null && maxEnd !== -Infinity) {
    trace.endedAt = new Date(maxEnd).toISOString();
  }
  if (complete && !trace.duration && trace.startedAt != null && trace.endedAt != null) {
    const duration = toMs(trace.endedAt) - toMs(trace.startedAt);
    if (Number.isFinite(duration)) trace.duration = duration;
  }
  if (complete && (!trace.status || trace.status === "running")) {
    // 与 mapper.cjs L254 保持一致：span 显式标记 error 或带 error 载荷，都算失败，
    // 避免「span 失败但 trace 成功」。
    trace.status = list.some((span) => span && (span.status === "error" || span.error))
      ? "error"
      : "ok";
  }
  trace.spanCount = list.length;
  return { trace, spans: list, complete };
}

export class WorkBuddyCollector {
  constructor(options = {}) {
    this.homeDir = options.homeDir || os.homedir();
    this.wbHome = options.workbuddyHome || workbuddyHome(this.homeDir);
    this.tracesDir = path.join(this.wbHome, "traces");
    this.dbPath = path.join(this.wbHome, "workbuddy.db");
    this.stateRoot = collectorStateRoot(this.homeDir);
    this.endpoint = options.endpoint;
    this.apiKey = options.apiKey;
    this.registry = new SessionRegistry({
      sessionsDir: defaultSessionsDir(this.homeDir),
      cachePath: path.join(this.stateRoot, "session-registry.json"),
      logger,
    });
    // 编码 Agent 的文件路径是观测核心信号（Read/Write/Edit/Bash 的对象），且属自托管自查场景，
    // 关闭本地路径脱敏（密钥/token/邮箱等敏感信息仍照常脱敏）。
    this.writer = new DurableTraceWriter({
      framework: FRAMEWORK,
      apiKey: this.apiKey,
      homeDir: this.homeDir,
      redactLocalPaths: false,
    });
    this.uploader = new DurableTraceUploader({
      framework: FRAMEWORK,
      apiKey: this.apiKey,
      endpoint: this.endpoint,
      homeDir: this.homeDir,
      redactLocalPaths: false,
      fileOrder: "newest-first",
    });
    this.processedPath = path.join(this.stateRoot, apiKeyHash(this.apiKey), "processed-traces.json");
    this.processed = new Set();
    // traceId 级幂等：_scanExisting 会重复入队同一个文件，路径 key 挡不住跨轮重复上报。
    this.seenTraceIds = new Set();
    // 不完整 trace（含陈旧中断）不持久化到 processed，但用内存 map 按文件 mtime 去重，
    // 避免同一进程内重复上报同一份截断数据；文件有新事件（mtime 变化）后自动重采。
    this.reportedIncomplete = new Map();
    // traceId → 首次上报时确定的 sessionId。跨进程重启也要保持，否则重启后补采
    // 会换一个会话归属，平台侧又出现孤儿记录。
    this.sessionAssignmentPath = path.join(this.stateRoot, apiKeyHash(this.apiKey), "trace-sessions.json");
    this.sessionAssignments = new Map();
    // traceId → 钉住时间。只放「上报过中断数据、还在等完整快照」的 trace：它们的归属
    // 必须一直保留到完整快照处理成功，不能被 SESSION_ASSIGNMENT_LIMIT 按新旧淘汰。
    this.pendingSessionAssignments = new Map();
    this.staleTraceMs = options.staleTraceMs ?? STALE_TRACE_MS;
    this.lock = null;
    this.watcher = null;
    this.queue = Promise.resolve();
  }

  async start() {
    this.lock = await acquireProcessLock(path.join(this.stateRoot, "collector.lock"));
    if (!this.lock) {
      logger.info("[workbuddy] 另一个采集器实例已在运行，本进程退出。");
      return false;
    }
    await this._loadProcessed().catch(() => {});
    await this._loadSessionAssignments().catch(() => {});
    await this.registry.start();
    await fsp.mkdir(this.tracesDir, { recursive: true }).catch(() => {});

    // 启动补采：处理已存在但未处理过的 trace 文件。
    await this._scanExisting().catch((error) => logger.warn(`[workbuddy] initial scan failed: ${error?.message}`));

    try {
      this.watcher = fs.watch(this.tracesDir, { persistent: true, recursive: true }, (_type, filename) => {
        if (!filename) return;
        const normalized = String(filename).replace(/\\/g, "/");
        if (!/trace_[^/]+\.jsonl?$/.test(normalized)) return;
        const full = path.join(this.tracesDir, filename);
        this._enqueue(full);
      });
    } catch (error) {
      logger.warn(`[workbuddy] recursive watch unavailable: ${error?.message}; 依赖周期扫描`);
    }
    this.scanTimer = setInterval(() => {
      this._scanExisting().catch(() => {});
    }, 60 * 1000);
    this.scanTimer.unref?.();
    this.uploader.start(5 * 60 * 1000);
    logger.info(`[workbuddy] 采集器已启动，监听 ${this.tracesDir}`);
    return true;
  }

  async stop() {
    this.watcher?.close?.();
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.uploader.stop();
    this.registry.stop();
    await this.writer.flush().catch(() => {});
    await releaseProcessLock(this.lock).catch(() => {});
  }

  _enqueue(tracePath) {
    this.queue = this.queue.then(() => this._handleTrace(tracePath).catch((error) => {
      logger.warn(`[workbuddy] handle ${tracePath} failed: ${error?.message}`);
    }));
    return this.queue;
  }

  async _scanExisting() {
    let pidDirs;
    try {
      pidDirs = await fsp.readdir(this.tracesDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const dir of pidDirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(this.tracesDir, dir.name);
      let files;
      try {
        files = await fsp.readdir(dirPath);
      } catch {
        continue;
      }
      for (const file of files) {
        if (/^trace_.+\.jsonl?$/.test(file)) this._enqueue(path.join(dirPath, file));
      }
    }
  }

  async _handleTrace(tracePath) {
    const key = path.relative(this.tracesDir, tracePath).replace(/\\/g, "/");
    if (this.processed.has(key)) return;
    const stable = await waitForStableFile(tracePath);
    if (!stable) return;
    // 可被测试覆写的陈旧阈值，生产路径固定为 STALE_TRACE_MS。
    const staleMs = this.staleTraceMs ?? STALE_TRACE_MS;

    const isJsonl = tracePath.toLowerCase().endsWith(".jsonl");
    let doc;
    try {
      const raw = await fsp.readFile(tracePath, "utf8");
      doc = isJsonl ? parseJsonlTrace(raw) : JSON.parse(raw);
    } catch (error) {
      logger.warn(`[workbuddy] parse ${key} failed (will retry next scan): ${error?.message}`);
      return; // 不标记 processed，下一轮重试
    }

    // JSONL 是追加写入的事件流，文件稳定 ≠ 写完了（一次 LLM 生成期间事件间隔常超过
    // waitForStableFile 的 200ms 静默窗口）。没见到 trace_end 就先不上报、也不标记
    // processed，等下一轮扫描补采，否则后续 span_end / toolOutput / trace_end 永久丢失。
    let fileMeta;
    try {
      const s = await fsp.stat(tracePath);
      fileMeta = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      fileMeta = { mtimeMs: 0, size: -1 };
    }
    const incomplete = isJsonl && doc.complete === false;
    if (incomplete) {
      // 同一进程内同一截断文件只上报一次，避免无限重报；文件追加新事件后 mtime/size
      // 变化，自动重新走流程。
      const reported = this.reportedIncomplete.get(key);
      if (reported && reported.mtimeMs === fileMeta.mtimeMs && reported.size === fileMeta.size) {
        return;
      }

      // 兜底：进程崩溃时 trace_end 永远不会落盘，无限等待会让这条 trace 永久丢失
      // （比改动前「至少上报截断数据」更差）。因此超过 staleMs 没有新事件即视为中断，
      // 按已知 payload 如实上报，status 保持 running，不伪造 endedAt/duration。
      const idleMs = Date.now() - fileMeta.mtimeMs;
      if (idleMs < staleMs) {
        logger.info(
          `[workbuddy] ${key} not finished yet (${doc.spans.length} spans, no trace_end), retry next scan`,
        );
        return;
      }
      logger.warn(
        `[workbuddy] ${key} 已 ${Math.round(idleMs / 1000)}s 无新事件且未见 trace_end，按中断上报 ${doc.spans.length} spans`,
      );
    }

    const pid = pidFromTracePath(tracePath);
    const resolved = pid !== null ? this.registry.resolve(pid) : undefined;
    let sessionId = resolved?.sessionId;
    let sessionResolution = "exact";
    const traceId = doc?.trace?.traceId;
    if (!sessionId) {
      // 兜底：心跳已失且缓存未命中 —— 用 workerPid+hostname+startedAt 拼降级 key，不丢数据。
      const wp = doc?.trace?.workerPid ?? pid ?? "unknown";
      const host = doc?.trace?.workerHostname || os.hostname();
      sessionId = `wb-degraded-${host}-${wp}-${doc?.trace?.traceId || key}`;
      sessionResolution = "degraded";
    }

    // 同一条 trace 的会话归属必须跨上报保持稳定。否则首次按中断上报时 registry 还没
    // 查到该 PID，数据落进 wb-degraded-*；补采时心跳已恢复，同一个文件又归到真实
    // sessionId —— 平台侧就变成两条记录（一条中断 + 一条成功），而不是一条被替换。
    // 规则：一旦钉住就严格沿用，包括「首次钉的是降级归属」。不能因为后来解析到真实会话
    // 就改用它 —— 中断那条已经带着旧 sessionId 进了平台，换归属只会再插一条孤儿记录，
    // 正是评审要求消除的现象。归属稳定性优先于归属精确性。
    if (traceId) {
      const pinned = this.sessionAssignments.get(traceId);
      if (pinned) {
        sessionId = pinned;
        sessionResolution = pinned.startsWith("wb-degraded-") ? "degraded" : "exact";
        if (incomplete) await this._pinPendingAssignment(traceId).catch(() => {});
      } else {
        this.sessionAssignments.set(traceId, sessionId);
        // 中断数据先钉住「待补采」，保证后续完整快照仍用同一归属（可能仍是降级归属）。
        if (incomplete) this.pendingSessionAssignments.set(traceId, Date.now());
        await this._persistSessionAssignments().catch(() => {});
      }
    }

    // 同一个 traceId 在一次进程生命周期内只上报一次：_scanExisting 会重复入队，
    // 而每轮重试都可能派生出不同的 sessionId（registry 解析结果随时间变化），
    // 单靠 processed 的路径 key 挡不住重复上报。
    if (traceId) {
      if (this.seenTraceIds.has(traceId)) {
        await this._markProcessed(key);
        return;
      }
    }

    const enrichment = await readSessionEnrichment(this.dbPath, sessionId).catch(() => ({}));
    // 优先用 D3（SDK 会话日志）里干净、未截断的用户输入；D3 拿不到时 mapper 回退 toolInput。
    // 复用 toMs() 接受数字/字符串时间戳，避免 Date.parse 遇到数字毫秒时返回 NaN。
    const traceStartMs = toMs(doc?.trace?.startedAt);
    const userPrompt = sessionResolution === "exact"
      ? await readUserPromptFromSdkLog(this.wbHome, sessionId, traceStartMs)
      : undefined;
    const events = mapWorkBuddyTrace(doc, {
      sessionId,
      mode: enrichment.mode || resolved?.mode,
      workbuddyVersion: resolved?.version,
      sessionTotals: enrichment.sessionTotals,
      sessionResolution,
      userPrompt,
    });

    try {
      for (const event of events) await this.writer.append(event);
      await this.writer.flush();
    } catch (error) {
      // 写入失败要撤回 seen 标记，否则这一轮失败之后永远不会再重试。
      if (traceId) this.seenTraceIds.delete(traceId);
      throw error;
    }

    if (incomplete) {
      // 中断数据允许被后续完整数据替换：只记录到内存 map，不写 persistent processed。
      this.reportedIncomplete.set(key, { mtimeMs: fileMeta.mtimeMs, size: fileMeta.size });
    } else {
      // 完整 trace 才落盘 processed 并参与 uploader 触发。
      if (traceId) {
        this.seenTraceIds.add(traceId);
        // 完整快照已落地，待补采归属完成使命，回到普通有界缓存。
        if (this.pendingSessionAssignments.delete(traceId)) {
          await this._persistSessionAssignments().catch(() => {});
        }
      }
      await this._markProcessed(key);
      this.reportedIncomplete.delete(key);
      // trace 落盘即上传，粒度更细更及时。
      await this.uploader.flushOnce().catch((error) => {
        logger.warn(`[workbuddy] upload failed (spooled, will retry): ${error?.message}`);
      });
    }
  }

  async _loadProcessed() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.processedPath, "utf8"));
      if (Array.isArray(parsed?.keys)) for (const k of parsed.keys) this.processed.add(k);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  async _markProcessed(key) {
    this.processed.add(key);
    await fsp.mkdir(path.dirname(this.processedPath), { recursive: true, mode: 0o700 });
    // 只保留最近 5000 条，避免无界增长。
    const keys = Array.from(this.processed).slice(-5000);
    this.processed = new Set(keys);
    const tmp = `${this.processedPath}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, keys }), "utf8");
    await fsp.rename(tmp, this.processedPath);
  }

  async _loadSessionAssignments() {
    try {
      const parsed = JSON.parse(await fsp.readFile(this.sessionAssignmentPath, "utf8"));
      const entries = parsed?.assignments;
      if (entries && typeof entries === "object") {
        for (const [traceId, sessionId] of Object.entries(entries)) {
          if (typeof sessionId === "string" && sessionId) this.sessionAssignments.set(traceId, sessionId);
        }
      }
      // 旧版本只有 assignments；pending 缺失时按「不钉住」兼容，不影响既有归属。
      const pending = parsed?.pending;
      if (Array.isArray(pending)) {
        for (const item of pending) {
          const traceId = Array.isArray(item) ? item[0] : item;
          const pinnedAt = Array.isArray(item) ? Number(item[1]) : NaN;
          if (typeof traceId !== "string" || !this.sessionAssignments.has(traceId)) continue;
          this.pendingSessionAssignments.set(traceId, Number.isFinite(pinnedAt) ? pinnedAt : Date.now());
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  async _pinPendingAssignment(traceId) {
    const known = this.pendingSessionAssignments.has(traceId);
    // 每次中断上报都刷新钉住时间，避免长时间未收尾的 trace 被 TTL 提前释放。
    this.pendingSessionAssignments.set(traceId, Date.now());
    if (known) return;
    await this._persistSessionAssignments();
  }

  async _persistSessionAssignments() {
    await fsp.mkdir(path.dirname(this.sessionAssignmentPath), { recursive: true, mode: 0o700 });
    // 待补采归属先按 TTL / 上限收敛：trace_end 永远不来时也要有界，否则状态目录无界增长。
    const now = Date.now();
    for (const [traceId, pinnedAt] of Array.from(this.pendingSessionAssignments)) {
      if (now - pinnedAt <= PENDING_ASSIGNMENT_TTL_MS) continue;
      this.pendingSessionAssignments.delete(traceId);
      logger.warn(`[workbuddy] 待补采归属 ${traceId} 超过有效期未收尾，释放钉住`);
    }
    while (this.pendingSessionAssignments.size > PENDING_ASSIGNMENT_LIMIT) {
      const oldest = this.pendingSessionAssignments.keys().next().value;
      this.pendingSessionAssignments.delete(oldest);
    }

    // 其余归属与 processed 同为有界集合，防止长期运行无限增长；待补采归属单独保留，
    // 不参与这里的 5000 条淘汰 —— 降级归属一旦被淘汰，补采会改用真实 sessionId，
    // 同一 traceId 在平台侧就变成「中断 + 成功」两条记录。
    const protectedIds = new Set(this.pendingSessionAssignments.keys());
    const pinned = [];
    const rest = [];
    for (const entry of this.sessionAssignments) {
      (protectedIds.has(entry[0]) ? pinned : rest).push(entry);
    }
    const room = Math.max(0, SESSION_ASSIGNMENT_LIMIT - pinned.length);
    const entries = Object.fromEntries([...pinned, ...rest.slice(Math.max(0, rest.length - room))]);
    this.sessionAssignments = new Map(Object.entries(entries));
    const pending = Array.from(this.pendingSessionAssignments).filter(([traceId]) => entries[traceId] !== undefined);
    const tmp = `${this.sessionAssignmentPath}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: 2, assignments: entries, pending }), "utf8");
    await fsp.rename(tmp, this.sessionAssignmentPath);
  }
}

async function main() {
  const { endpoint, apiKey } = await loadConfig();
  const collector = new WorkBuddyCollector({ endpoint, apiKey });
  const started = await collector.start();
  if (!started) process.exit(0);
  const shutdown = async () => {
    await collector.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// 直接运行时启动；被 import 时仅导出类，便于测试。
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("collector.mjs")) {
  main().catch((error) => {
    logger.error(`[workbuddy] 启动失败: ${error?.message}`);
    process.exit(1);
  });
}
