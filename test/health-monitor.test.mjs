import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildModelsProbeUrl,
  buildOsascriptArgs,
  buildPatchNotifications,
  collectSnapshot,
  countRecentApiErrorsInText,
  evaluateHealth,
  formatErrorMessage,
  parseLogTimestampMs,
  readFileTail,
  redactSecrets,
  runMonitorOnce,
  sendMacNotification,
} from "../scripts/health-monitor.mjs";
import { parseRelayPolicy } from "../scripts/lib/relay-policy.mjs";
import {
  PATCH_MARKER,
  reconcileWorkerPatches,
  restoreWorkerPatches,
  writeAutoPatchControl,
} from "../scripts/patch-worker-cache-key.mjs";

const MONITOR_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/health-monitor.mjs",
);

const BASE_NOW = new Date(2026, 11, 10, 12, 0, 0, 0).getTime();

function healthySnapshot(overrides = {}) {
  return {
    nowMs: BASE_NOW,
    configuredProvider: "openai-compatible",
    configuredModel: "example-model",
    observerHealth: {
      consecutiveFailures: 0,
      failingSinceAt: null,
      lastErrorAt: BASE_NOW - 3600_000,
      lastSuccessAt: BASE_NOW - 60_000,
      quotaCooldown: null,
    },
    workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW - 10_000 },
    workerHealth: { ok: true, status: 200, error: null },
    processingStatus: {
      queueDepth: 0,
      parkedSessions: 0,
      abandonedStallSessions: [],
      lastSuccessfulStoreAt: BASE_NOW - 60_000,
    },
    endpointProbe: { checked: true, ok: true, status: 200, error: null },
    recentLogErrors: { count: 0, latestError: null },
    ...overrides,
  };
}

test("正常健康状态不告警", () => {
  const { issues, action, nextState } = evaluateHealth(healthySnapshot(), null);
  assert.equal(issues.length, 0);
  assert.equal(action.type, "none");
  assert.equal(nextState.status, "ok");
});

test("单次偶发失败后队列清空闲置超过 15 分钟不误报", () => {
  const snap = healthySnapshot({
    observerHealth: {
      consecutiveFailures: 1,
      failingSinceAt: BASE_NOW - 25 * 60_000,
      lastErrorAt: BASE_NOW - 25 * 60_000,
      lastErrorKind: "transient",
      lastErrorMessage: "temporary 502",
      lastSuccessAt: BASE_NOW - 60 * 60_000,
      quotaCooldown: null,
    },
    processingStatus: {
      queueDepth: 0,
      parkedSessions: 0,
      abandonedStallSessions: [],
      lastSuccessfulStoreAt: BASE_NOW - 60 * 60_000,
    },
  });
  const { issues, action } = evaluateHealth(snap, null);
  assert.equal(issues.length, 0);
  assert.equal(action.type, "none");
});

test("长时间闲置后刚入队一条新消息不误报，积压持续 15 分钟才报", () => {
  const eightHoursAgo = BASE_NOW - 8 * 3600_000;
  const snap = healthySnapshot({
    observerHealth: {
      consecutiveFailures: 0,
      failingSinceAt: null,
      lastErrorAt: 0,
      lastSuccessAt: eightHoursAgo,
      quotaCooldown: null,
    },
    processingStatus: {
      queueDepth: 1,
      parkedSessions: 0,
      abandonedStallSessions: [],
      lastSuccessfulStoreAt: eightHoursAgo,
    },
  });
  const first = evaluateHealth(snap, null);
  assert.equal(first.issues.length, 0);
  assert.equal(first.action.type, "none");
  assert.equal(first.nextState.queueNonEmptySinceAt, BASE_NOW);

  // 中间如果 processingStatus 单次采集失败（null），不应清零已开始的积压计时。
  const glitchSnap = healthySnapshot({
    ...snap,
    nowMs: BASE_NOW + 5 * 60_000,
    workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 5 * 60_000 - 5000 },
    processingStatus: null,
  });
  const mid = evaluateHealth(glitchSnap, first.nextState);
  assert.equal(mid.nextState.queueNonEmptySinceAt, BASE_NOW);

  // 16 分钟后依然没成功落库才触发长时间卡死告警。
  const laterSnap = healthySnapshot({
    ...snap,
    nowMs: BASE_NOW + 16 * 60_000,
    workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 16 * 60_000 - 5000 },
  });
  const second = evaluateHealth(laterSnap, mid.nextState);
  assert.ok(second.issues.some((i) => i.key === "queue_prolonged_stall"));
  assert.equal(second.action.type, "alert");
});

test("队列持续非空但不断有新成功入库时重置计时不误报", () => {
  const first = evaluateHealth(
    healthySnapshot({
      processingStatus: {
        queueDepth: 2,
        parkedSessions: 0,
        abandonedStallSessions: [],
        lastSuccessfulStoreAt: BASE_NOW - 60_000,
      },
    }),
    null,
  );
  assert.equal(first.nextState.queueNonEmptySinceAt, BASE_NOW);

  const progressing = evaluateHealth(
    healthySnapshot({
      nowMs: BASE_NOW + 16 * 60_000,
      workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 16 * 60_000 - 5000 },
      observerHealth: {
        consecutiveFailures: 0,
        failingSinceAt: null,
        lastErrorAt: 0,
        lastSuccessAt: BASE_NOW + 15 * 60_000,
        quotaCooldown: null,
      },
      processingStatus: {
        queueDepth: 2,
        parkedSessions: 0,
        abandonedStallSessions: [],
        lastSuccessfulStoreAt: BASE_NOW + 15 * 60_000,
      },
    }),
    first.nextState,
  );
  assert.equal(progressing.issues.length, 0);
  assert.equal(progressing.nextState.queueNonEmptySinceAt, BASE_NOW + 16 * 60_000);
});

test("连续失败 3 次且持续跨度超过 15 分钟触发告警，含防刷屏、升级与恢复通知", () => {
  const mockToken = ["ocx_data", "secret1234567890"].join("_");
  const failSnap = healthySnapshot({
    observerHealth: {
      consecutiveFailures: 3,
      failingSinceAt: BASE_NOW - 20 * 60_000,
      lastErrorAt: BASE_NOW - 5000,
      lastErrorMessage: ["Bearer ", mockToken, " upstream 502"].join(""),
      lastSuccessAt: BASE_NOW - 25 * 60_000,
      quotaCooldown: null,
    },
  });
  const r1 = evaluateHealth(failSnap, null);
  assert.equal(r1.action.type, "alert");
  assert.ok(r1.issues.some((i) => i.key === "observer_consecutive_failures"));
  assert.ok(r1.issues.some((i) => i.key === "observer_prolonged_failure"));
  assert.ok(!r1.action.body.includes(mockToken));

  // 2 分钟内即使新增故障，受 5 分钟防风暴冷却抑制不立即补弹。
  const escalatedTooSoon = evaluateHealth(
    {
      ...failSnap,
      nowMs: BASE_NOW + 2 * 60_000,
      workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 2 * 60_000 },
      workerHealth: { ok: false, status: null, error: "ECONNREFUSED" },
    },
    r1.nextState,
  );
  assert.equal(escalatedTooSoon.action.type, "none");

  // 超过 5 分钟出现新增故障，触发升级告警。
  const escalated = evaluateHealth(
    {
      ...failSnap,
      nowMs: BASE_NOW + 6 * 60_000,
      workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 6 * 60_000 },
      workerHealth: { ok: false, status: null, error: "ECONNREFUSED" },
    },
    escalatedTooSoon.nextState,
  );
  assert.equal(escalated.action.type, "alert");
  assert.ok(escalated.issues.some((i) => i.key === "worker_unreachable"));

  // 超过 30 分钟仍在故障，触发周期提醒。
  const r3 = evaluateHealth(
    { ...failSnap, nowMs: BASE_NOW + 37 * 60_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 37 * 60_000 } },
    escalated.nextState,
  );
  assert.equal(r3.action.type, "alert");

  // 恢复正常后发恢复通知。
  const okSnap = healthySnapshot({
    nowMs: BASE_NOW + 38 * 60_000,
    workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 38 * 60_000 },
  });
  const r4 = evaluateHealth(okSnap, r3.nextState);
  assert.equal(r4.action.type, "recovery");
  assert.equal(r4.nextState.status, "ok");
});

test("主端点探活连续失败 2 次才报警，单次抖动不误报", () => {
  const downSnap = healthySnapshot({
    endpointProbe: { checked: true, ok: false, status: 502, error: "HTTP 502" },
  });
  const r1 = evaluateHealth(downSnap, null);
  assert.equal(r1.issues.length, 0);
  assert.equal(r1.nextState.consecutiveProbeFailures, 1);

  const r2 = evaluateHealth(downSnap, r1.nextState);
  assert.ok(r2.issues.some((i) => i.key === "endpoint_unreachable"));
  assert.equal(r2.action.type, "alert");
});

test("主路进入冷却降级到备胎时给出提醒", () => {
  const snap = healthySnapshot({
    observerHealth: {
      consecutiveFailures: 0,
      failingSinceAt: null,
      lastErrorAt: BASE_NOW - 30_000,
      lastSuccessAt: BASE_NOW - 10_000,
      quotaCooldown: {
        active: true,
        provider: "openai-compatible",
        until: BASE_NOW + 12 * 60_000,
        servingProvider: "gemini",
      },
    },
  });
  const res = evaluateHealth(snap, null);
  assert.ok(res.issues.some((i) => i.key === "quota_cooldown"));
  assert.equal(res.action.type, "alert");
  assert.match(res.action.body, /gemini/);
});

test("auth_invalid 单次触发即刻预警并在恢复后解除", () => {
  const snap = healthySnapshot({
    observerHealth: {
      consecutiveFailures: 1,
      failingSinceAt: BASE_NOW - 10_000,
      lastErrorAt: BASE_NOW - 10_000,
      lastErrorKind: "auth_invalid",
      lastErrorMessage: "Custom OpenAI-compatible endpoint auth error (status 401): Selected Codex account needs reauthentication",
      lastSuccessAt: BASE_NOW - 60_000,
      quotaCooldown: null,
    },
  });
  const r1 = evaluateHealth(snap, null);
  assert.ok(r1.issues.some((i) => i.key === "observer_auth_or_setup_blocked"));
  assert.equal(r1.action.type, "alert");

  const r2 = evaluateHealth(healthySnapshot({ nowMs: BASE_NOW + 60_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 60_000 } }), r1.nextState);
  assert.equal(r2.action.type, "recovery");
});

test("Worker 不可达、心跳停滞、短时日志突发与卡死丢弃会话分别触发对应告警，parkedSessions 不误报", () => {
  const parkedOnly = evaluateHealth(
    healthySnapshot({
      processingStatus: {
        queueDepth: 0,
        parkedSessions: 2,
        abandonedStallSessions: [],
        lastSuccessfulStoreAt: BASE_NOW - 30_000,
      },
    }),
    null,
  );
  assert.equal(parkedOnly.issues.length, 0);

  const staleAndBurst = evaluateHealth(
    healthySnapshot({
      workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW - 5 * 60_000 },
      recentLogErrors: { count: 3, latestError: { ts: BASE_NOW - 1000, message: "Generator paused for transport" } },
      processingStatus: {
        queueDepth: 0,
        parkedSessions: 0,
        abandonedStallSessions: [99],
        lastSuccessfulStoreAt: BASE_NOW - 30_000,
      },
    }),
    null,
  );
  assert.ok(staleAndBurst.issues.some((i) => i.key === "worker_heartbeat_stale"));
  assert.ok(staleAndBurst.issues.some((i) => i.key === "recent_error_burst"));
  assert.ok(staleAndBurst.issues.some((i) => i.key === "sessions_stalled_abandoned"));
  assert.equal(staleAndBurst.action.type, "alert");
});

test("日志窗口捕获传输层瞬断并对同会话短窗重复日志去重", () => {
  const logText = [
    "[2026-12-10 11:40:00.000] [ERROR] [SESSION] [session-1] Batch parked: its paid-send budget is spent",
    "[2026-12-10 11:55:00.000] [WARN ] [SESSION] Discarding stale memory_session_id from previous worker instance",
    "[2026-12-10 11:55:10.000] [ERROR] [CHROMA_SYNC] Backfill failed for project: personal",
    "[2026-12-10 11:56:00.000] [WARN ] [SESSION] [session-2] Generator paused for transport; preserving buffered work",
    "[2026-12-10 11:56:00.400] [ERROR] [SESSION] [session-2] Batch parked: its paid-send budget is spent",
    "[2026-12-10 11:57:00.000] [WARN ] [SDK   ] [session-3] OpenAI-compatible paused on auth_invalid; preserving buffered work",
    "[2026-12-10 11:57:00.001] [ERROR] [SESSION] [session-3] Observer failed {provider=openai-compatible}",
    "[2026-12-10 11:58:00.000] [WARN ] [SESSION] [session-4] Generator paused for transport; preserving buffered work",
  ].join("\n");
  const { count } = countRecentApiErrorsInText(logText, BASE_NOW, 10 * 60_000);
  assert.equal(count, 3);
  assert.ok(parseLogTimestampMs("2026-12-10 11:58:00.000") !== null);
});

test("日志窗口过滤单轮对话观察器的正常空响应（含别名模型与省略 cachedInputTokens）", () => {
  const harmlessLog = [
    // 同毫秒、带 cachedInputTokens=0。
    "[2026-12-10 11:55:00.100] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
    "[2026-12-10 11:55:00.100] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=40, totalTokens=1240, messagesInContext=1, clientAttemptId=attempt-1}",
    // 服务端返回模型别名不同、不含 cachedInputTokens 字段、时间差恰好 1000ms。
    "[2026-12-10 11:56:00.000] [ERROR] [SDK   ] Empty response from Custom OpenAI {model=gpt-4.1-mini, finishReason=stop}",
    "[2026-12-10 11:56:01.000] [INFO ] [SDK   ] Custom OpenAI API usage {model=example-model-served, inputTokens=980, outputTokens=18, totalTokens=998, messagesInContext=1, clientAttemptId=attempt-2}",
    // 第三条同样为正常跳过，即使超过告警阈值 3 次也不应触发。
    "[2026-12-10 11:57:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=gpt-4.1-pro, finishReason=stop}",
    "[2026-12-10 11:57:00.050] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model-alias, inputTokens=500, cachedInputTokens=0, outputTokens=12, totalTokens=512, messagesInContext=1}",
  ].join("\r\n");

  const harmlessRes = countRecentApiErrorsInText(harmlessLog, BASE_NOW, 10 * 60_000);
  assert.equal(harmlessRes.count, 0);
  assert.equal(harmlessRes.latestError, null);

  // 混入一条真实异常时，只保留真实异常计数与最近错误信息。
  const mixedLog = [
    harmlessLog,
    "[2026-12-10 11:58:00.000] [ERROR] [SDK   ] OpenAI-compatible request failed: HTTP 502 Bad Gateway",
  ].join("\n");
  const mixedRes = countRecentApiErrorsInText(mixedLog, BASE_NOW, 10 * 60_000);
  assert.equal(mixedRes.count, 1);
  assert.match(mixedRes.latestError.message, /HTTP 502/);
});

test("日志窗口保留真实空响应与各类 API 异常计数", () => {
  const cases = [
    {
      name: "多轮上下文 messagesInContext=2",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=2400, cachedInputTokens=0, outputTokens=30, messagesInContext=2}",
      ],
    },
    {
      name: "多轮上下文 messagesInContext=10 不误匹配 1",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=5400, cachedInputTokens=0, outputTokens=30, messagesInContext=10}",
      ],
    },
    {
      name: "非法小数 messagesInContext=1.5 不误匹配 1",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=30, messagesInContext=1.5}",
      ],
    },
    {
      name: "finishReason=stop-timeout 异常复合值不误匹配 stop",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop-timeout}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "finishReason=length 截断空响应",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=length}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=4096, messagesInContext=1}",
      ],
    },
    {
      name: "finishReason=error 异常空响应",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=error}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=0, messagesInContext=1}",
      ],
    },
    {
      name: "缺少 finishReason 字段",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=0, messagesInContext=1}",
      ],
    },
    {
      name: "缺少紧邻的 API usage 行（文件末尾）",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
      ],
    },
    {
      name: "中间插入其他日志导致不紧邻",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SESSION] [session-9] Unrelated info line",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "下一行级别不是 INFO",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [DEBUG] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "下一行组件不是 SDK",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SESSION] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "下一行 label 不一致",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenRouter API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "时间差超过 1000ms",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:01.001] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "下一行时间戳倒退小于当前行",
      lines: [
        "[2026-12-10 11:55:00.500] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.499] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=0, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "cachedInputTokens 非 0",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=5200, cachedInputTokens=4096, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "cachedInputTokens=NaN 非法值不按缺失放行",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=NaN, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "cachedInputTokens=-1 负数不按缺失放行",
      lines: [
        "[2026-12-10 11:55:00.000] [ERROR] [SDK   ] Empty response from OpenAI-compatible {model=example-model, finishReason=stop}",
        "[2026-12-10 11:55:00.000] [INFO ] [SDK   ] OpenAI-compatible API usage {model=example-model, inputTokens=1200, cachedInputTokens=-1, outputTokens=10, messagesInContext=1}",
      ],
    },
    {
      name: "其他 SDK/SESSION 报错（Gemini/OpenRouter/HTTP 502/timeout/auth）",
      expectedCount: 5,
      lines: [
        "[2026-12-10 11:51:00.000] [ERROR] [SDK   ] Gemini request failed: User location is not supported",
        "[2026-12-10 11:52:00.000] [ERROR] [SDK   ] OpenRouter request failed: rate limit exceeded",
        "[2026-12-10 11:53:00.000] [ERROR] [SDK   ] OpenAI-compatible request failed: HTTP 502",
        "[2026-12-10 11:54:00.000] [ERROR] [SDK   ] OpenAI-compatible request timeout after 30000ms",
        "[2026-12-10 11:55:00.000] [ERROR] [SESSION] [session-5] Observer failed {error=auth invalid}",
      ],
    },
  ];

  for (const item of cases) {
    const { count } = countRecentApiErrorsInText(item.lines.join("\n"), BASE_NOW, 10 * 60_000);
    assert.equal(count, item.expectedCount ?? 1, `场景应保留报警计数: ${item.name}`);
  }
});

test("sendMacNotification 使用 -- 隔离参数防止选项注入", () => {
  const args = buildOsascriptArgs({ title: "-e", subtitle: "sub", body: "body", sound: "Basso" });
  assert.equal(args[0], "-e");
  assert.equal(args[2], "--");
  assert.equal(args[3], "-e");

  let captured = null;
  sendMacNotification({ title: "-e", subtitle: "s", body: "b", sound: "Glass" }, (cmd, argv) => {
    captured = { cmd, argv };
  });
  assert.equal(captured.cmd, "/usr/bin/osascript");
  assert.equal(captured.argv[2], "--");
  assert.equal(captured.argv[3], "-e");
});

test("runMonitorOnce 通知失败时保留旧告警时间戳且不掩盖原始异常", async () => {
  const saved = [];
  const errors = [];
  const failSnap = healthySnapshot({
    workerHealth: { ok: false, status: null, error: "fetch failed (ECONNREFUSED)" },
  });
  await assert.rejects(
    () => runMonitorOnce({
      dataDir: "/tmp/unused",
      statePath: "/tmp/unused/state.json",
      enableAutoPatch: false,
      readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
      collect: async () => failSnap,
      notify: () => { throw new Error("osascript unavailable"); },
      saveState: (_path, st) => { saved.push(st); throw new Error("disk full"); },
      logError: (msg) => errors.push(msg),
    }),
    /osascript unavailable/,
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "ok");
  assert.equal(saved[0].lastAlertAt, 0);
  assert.equal(errors.length, 1);
});

test("readFileTail 超出字节上限时丢弃截断首行并只保留完整尾行", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-tail-test-"));
  const filePath = path.join(tmpDir, "sample.log");
  try {
    fs.writeFileSync(filePath, "line-1-aaaa\nline-2-bbbb\nline-3-cccc\n", "utf8");
    const tail = readFileTail(filePath, 18);
    assert.equal(tail, "line-3-cccc\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("工具函数正确拼接探活地址、提取 cause 错误码并脱敏各类密钥", () => {
  assert.equal(buildModelsProbeUrl("http://localhost:10100/v1"), "http://localhost:10100/v1/models");
  assert.equal(buildModelsProbeUrl("http://localhost:10100/v1/chat/completions"), "http://localhost:10100/v1/models");
  const sampleAuthLine = [
    "Authorization: ",
    "Bearer ",
    "abc1234567890",
    " key=",
    ["ocx_data", "1234567890abcdef"].join("_"),
    " token=custom_secret_val",
  ].join("");
  assert.equal(
    redactSecrets(sampleAuthLine, ["my-raw-key-9999"]),
    "Authorization: Bearer *** key=*** token=***",
  );
  assert.equal(
    redactSecrets('{"api_key": "plain_custom_123", "note": "skipped_job sketchbook"}'),
    '{"api_key": "***", "note": "skipped_job sketchbook"}',
  );
  assert.equal(redactSecrets("echo my-raw-key-9999 failed", ["my-raw-key-9999"]), "echo *** failed");

  const fetchErr = new TypeError("fetch failed");
  fetchErr.cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  assert.equal(formatErrorMessage(fetchErr), "fetch failed (ECONNREFUSED)");
});

test("buildPatchNotifications 准确区分自动重打重启、策略切换、延迟重启、结构大变与执行出错", () => {
  const n1 = buildPatchNotifications({
    patchedFiles: [{ path: "/a/worker-service.cjs" }],
    restartResult: { ok: true, newPid: 8888 },
    incompatibleFiles: [],
    errors: [],
    nextPatchState: {},
  }, BASE_NOW);
  assert.equal(n1.length, 1);
  assert.equal(n1[0].kind, "patch_applied_restarted");
  assert.match(n1[0].payload.subtitle, /8888/);

  // Relay 策略切换重打应输出策略更新通知文案。
  const nPolicy = buildPatchNotifications({
    patchedFiles: [{ path: "/a/worker-service.cjs", changedPolicyFrom: "default", changedPolicyTo: "a1b2c3d4" }],
    restartResult: { ok: true, newPid: 7777 },
    incompatibleFiles: [],
    errors: [],
    nextPatchState: {},
  }, BASE_NOW);
  assert.equal(nPolicy.length, 1);
  assert.equal(nPolicy[0].kind, "patch_applied_restarted");
  assert.match(nPolicy[0].payload.title, /策略/);
  assert.match(nPolicy[0].payload.body, /Relay 策略/);

  const n2 = buildPatchNotifications({
    patchedFiles: [],
    restartResult: { ok: true, newPid: 9999 },
    incompatibleFiles: [{ path: "/b/worker-service.cjs", sha256: "sha-new", reason: "尾参变化", alreadyNotified: false }],
    errors: [{ path: "/d/worker-service.cjs", error: "EACCES" }],
    nextPatchState: { lastPatchErrorNotifyAt: 0 },
  }, BASE_NOW);
  assert.deepEqual(n2.map((item) => item.kind), [
    "patch_deferred_restart_ok",
    "patch_incompatible",
    "patch_error",
  ]);
  assert.deepEqual(n2[1].markIncompatibleHashes, ["sha-new"]);
  assert.equal(n2[2].markErrorAt, BASE_NOW);
});

test("runMonitorOnce 联动自动补丁：同不兼容哈希只通知一次，且补丁异常不阻断健康告警", async () => {
  let savedState = null;
  const notices = [];
  const logs = [];

  await runMonitorOnce({
    dataDir: "/tmp/unused",
    statePath: "/tmp/unused/state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: true,
    readState: () => savedState,
    saveState: (_p, st) => { savedState = st; },
    collect: async () => healthySnapshot(),
    notify: (payload) => notices.push(payload),
    log: (line) => logs.push(line),
    reconcilePatch: async ({ prevPatchState }) => ({
      patchedFiles: [],
      restartResult: null,
      incompatibleFiles: [{
        path: "/mock/worker-service.cjs",
        sha256: "deadbeef1234",
        reason: "requestChatCompletion 结构变化",
        alreadyNotified: Boolean(prevPatchState?.notifiedIncompatibleHashes?.deadbeef1234),
      }],
      errors: [],
      nextPatchState: {
        files: {},
        lastRestartAt: 0,
        lastRestartAttemptAt: 0,
        pendingRestart: false,
        pendingRestartOldPid: null,
        lastPatchErrorNotifyAt: 0,
        notifiedIncompatibleHashes: { ...(prevPatchState?.notifiedIncompatibleHashes ?? {}) },
        lastCheckedAt: BASE_NOW,
      },
    }),
  });

  assert.equal(notices.length, 1);
  assert.match(notices[0].title, /未自动应用/);
  assert.equal(savedState.workerPatch.notifiedIncompatibleHashes.deadbeef1234, BASE_NOW);

  // 第二轮面对同一个不兼容 SHA-256 不再重复弹窗。
  await runMonitorOnce({
    dataDir: "/tmp/unused",
    statePath: "/tmp/unused/state.json",
    nowMs: BASE_NOW + 60_000,
    enableAutoPatch: true,
    readState: () => savedState,
    saveState: (_p, st) => { savedState = st; },
    collect: async () => healthySnapshot({ nowMs: BASE_NOW + 60_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 50_000 } }),
    notify: (payload) => notices.push(payload),
    log: (line) => logs.push(line),
    reconcilePatch: async ({ prevPatchState }) => ({
      patchedFiles: [],
      restartResult: null,
      incompatibleFiles: [{
        path: "/mock/worker-service.cjs",
        sha256: "deadbeef1234",
        reason: "requestChatCompletion 结构变化",
        alreadyNotified: Boolean(prevPatchState?.notifiedIncompatibleHashes?.deadbeef1234),
      }],
      errors: [],
      nextPatchState: prevPatchState,
    }),
  });
  assert.equal(notices.length, 1);

  // 补丁模块抛出意外异常时，不能阻断主健康巡检告警。
  const errLogs = [];
  const healthNotices = [];
  await runMonitorOnce({
    dataDir: "/tmp/unused",
    statePath: "/tmp/unused/state.json",
    nowMs: BASE_NOW + 120_000,
    enableAutoPatch: true,
    readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
    saveState: () => {},
    collect: async () => healthySnapshot({
      nowMs: BASE_NOW + 120_000,
      workerHealth: { ok: false, status: null, error: "ECONNREFUSED" },
    }),
    notify: (payload) => healthNotices.push(payload),
    log: () => {},
    logError: (msg) => errLogs.push(msg),
    reconcilePatch: async () => { throw new Error("unexpected fs error"); },
  });
  assert.equal(errLogs.length, 1);
  assert.equal(healthNotices.length, 1);
  assert.match(healthNotices[0].title, /异常预警/);
});

test("CLAUDE_MEM_AUTO_PATCH=false 与 --restore 暂停标记均跳过自动重打，通知失败不提前写去重哈希", async () => {
  const prevEnv = process.env.CLAUDE_MEM_AUTO_PATCH;
  let patchCalled = 0;
  try {
    process.env.CLAUDE_MEM_AUTO_PATCH = "false";
    await runMonitorOnce({
      dataDir: "/tmp/unused",
      statePath: "/tmp/unused/state.json",
      readState: () => null,
      saveState: () => {},
      readAutoPatchControl: () => ({ paused: false }),
      collect: async () => healthySnapshot(),
      notify: () => {},
      reconcilePatch: async () => {
        patchCalled += 1;
        return { patchedFiles: [], incompatibleFiles: [], errors: [], nextPatchState: {} };
      },
    });
    assert.equal(patchCalled, 0);
  } finally {
    if (prevEnv === undefined) delete process.env.CLAUDE_MEM_AUTO_PATCH;
    else process.env.CLAUDE_MEM_AUTO_PATCH = prevEnv;
  }

  let savedState = null;
  let shouldFailNotify = true;
  const errLogs = [];
  const makeReconcile = async ({ prevPatchState }) => ({
    patchedFiles: [],
    restartResult: null,
    incompatibleFiles: [{
      path: "/mock/worker-service.cjs",
      sha256: "retry-hash-99",
      reason: "锚点不匹配",
      alreadyNotified: Boolean(prevPatchState?.notifiedIncompatibleHashes?.["retry-hash-99"]),
    }],
    errors: [],
    nextPatchState: {
      files: {},
      lastRestartAt: 0,
      lastRestartAttemptAt: 0,
      pendingRestart: false,
      pendingRestartOldPid: null,
      lastPatchErrorNotifyAt: 0,
      notifiedIncompatibleHashes: { ...(prevPatchState?.notifiedIncompatibleHashes ?? {}) },
      lastCheckedAt: BASE_NOW,
    },
  });

  await runMonitorOnce({
    dataDir: "/tmp/unused",
    statePath: "/tmp/unused/state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: true,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => savedState,
    saveState: (_p, st) => { savedState = st; },
    collect: async () => healthySnapshot(),
    notify: () => { if (shouldFailNotify) throw new Error("osascript transient fail"); },
    logError: (msg) => errLogs.push(msg),
    reconcilePatch: makeReconcile,
  });
  assert.equal(errLogs.length, 1);
  assert.equal(savedState.workerPatch.notifiedIncompatibleHashes["retry-hash-99"], undefined);

  shouldFailNotify = false;
  const retryNotices = [];
  await runMonitorOnce({
    dataDir: "/tmp/unused",
    statePath: "/tmp/unused/state.json",
    nowMs: BASE_NOW + 60_000,
    enableAutoPatch: true,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => savedState,
    saveState: (_p, st) => { savedState = st; },
    collect: async () => healthySnapshot({ nowMs: BASE_NOW + 60_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 50_000 } }),
    notify: (payload) => retryNotices.push(payload),
    log: () => {},
    reconcilePatch: makeReconcile,
  });
  assert.equal(retryNotices.length, 1);
  assert.equal(savedState.workerPatch.notifiedIncompatibleHashes["retry-hash-99"], BASE_NOW + 60_000);

  // 真实 reconcileWorkerPatches + restoreWorkerPatches 暂停联动与自定义密钥脱敏。
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hm-int-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });

    const sampleWorker = [
      "var P = class {",
      '  providerName="OpenAI-compatible";',
      "  missingApiKeyError(){ return new Error('m'); }",
      "  async query(e,r,n,o,i,s){ if(!r.apiUrl||!r.model)throw this.missingApiKeyError(); return this.queryChatCompletions(e,'k',1,r,n,o,i,s?.sessionId); }",
      "  async requestChatCompletion(e,r,n,o,i,s,a,l,c){ let u=e.preset.label,d=e.preset.sessionHeader; return send({headers:{'Content-Type':'application/json','x-client-request-id':i,...d&&l?{[d]:l}:{}},body:{model:e.model,messages:n}}); }",
      "};",
    ].join("\n");
    const workerFile = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerFile, sampleWorker, "utf8");

    const statePath = path.join(dataDir, "state/health-monitor-state.json");
    const realReconcile = (opts) => reconcileWorkerPatches({ ...opts, homeDir: tmpHome, claudeDir });
    await runMonitorOnce({
      dataDir,
      statePath,
      nowMs: BASE_NOW,
      collect: async () => healthySnapshot(),
      notify: () => {},
      log: () => {},
      reconcilePatch: realReconcile,
    });
    assert.ok(fs.readFileSync(workerFile, "utf8").includes(PATCH_MARKER));

    const restoreRes = await restoreWorkerPatches({ homeDir: tmpHome, dataDir, claudeDir });
    assert.equal(restoreRes.restored.length, 1);
    assert.equal(restoreRes.autoPatchPaused, true);
    assert.equal(fs.readFileSync(workerFile, "utf8"), sampleWorker);

    await runMonitorOnce({
      dataDir,
      statePath,
      nowMs: BASE_NOW + 60_000,
      collect: async () => healthySnapshot({ nowMs: BASE_NOW + 60_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 50_000 } }),
      notify: () => {},
      log: () => {},
      reconcilePatch: realReconcile,
    });
    assert.equal(fs.readFileSync(workerFile, "utf8"), sampleWorker);

    writeAutoPatchControl(dataDir, { paused: false, reason: "applied_by_user" });
    await runMonitorOnce({
      dataDir,
      statePath,
      nowMs: BASE_NOW + 120_000,
      collect: async () => healthySnapshot({ nowMs: BASE_NOW + 120_000, workerHeartbeat: { pid: 1234, beatAtMs: BASE_NOW + 110_000 } }),
      notify: () => {},
      log: () => {},
      reconcilePatch: realReconcile,
    });
    assert.ok(fs.readFileSync(workerFile, "utf8").includes(PATCH_MARKER));

    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({
        CLAUDE_MEM_PROVIDER: "openai-compatible",
        CLAUDE_MEM_OPENAI_COMPAT_API_KEY: "plain_custom_relay_secret_987654",
        CLAUDE_MEM_WORKER_HOST: "127.0.0.1",
        CLAUDE_MEM_WORKER_PORT: "1",
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, "observer-health.json"),
      JSON.stringify({
        consecutiveFailures: 2,
        lastErrorMessage: "upstream rejected plain_custom_relay_secret_987654 directly",
      }),
    );
    const snap = await collectSnapshot(dataDir, { httpTimeoutMs: 200, recentErrorWindowMs: 60_000, recentErrorDedupeWindowMs: 1500, logTailMaxBytes: 1024 });
    assert.equal(snap.observerHealth.lastErrorMessage.includes("plain_custom_relay_secret_987654"), false);
    assert.ok(snap.observerHealth.lastErrorMessage.includes("***"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runMonitorOnce 转发 claudeDir 与 relayPolicy、处理通知降级、--log-file 隔离写入与不可写兜底", async () => {
  const customPolicy = parseRelayPolicy("http://127.0.0.1:20400", { explicit: true });
  let capturedReconcileOpts = null;
  let savedState = null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hm-log-"));
  const origConsoleLog = console.log;
  const origConsoleError = console.error;
  const capturedStdout = [];
  const capturedStderr = [];
  console.log = (...a) => capturedStdout.push(a.join(" "));
  console.error = (...a) => capturedStderr.push(a.join(" "));

  try {
    const logFile = path.join(tmpDir, "logs", "health-monitor.log");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, "old-log-line-exceeding-threshold\n", "utf8");

    const res = await runMonitorOnce({
      dataDir: tmpDir,
      claudeDir: path.join(tmpDir, ".claude-custom"),
      statePath: path.join(tmpDir, "state", "health-monitor-state.json"),
      relayPolicy: customPolicy,
      logFile,
      logMaxBytes: 10,
      nowMs: BASE_NOW,
      enableAutoPatch: true,
      readAutoPatchControl: () => ({ paused: false }),
      readState: () => savedState,
      saveState: (_p, st) => { savedState = st; },
      collect: async () => healthySnapshot({
        workerHealth: { ok: false, status: null, error: "ECONNREFUSED" },
      }),
      notify: () => ({ delivered: false, skipped: false, degraded: true, reason: "headless" }),
      reconcilePatch: async (opts) => {
        capturedReconcileOpts = opts;
        return {
          patchedFiles: [],
          restartResult: null,
          incompatibleFiles: [{ path: "/mock/worker-service.cjs", sha256: "deg-hash-1", reason: "锚点变化", alreadyNotified: false }],
          errors: [],
          nextPatchState: { files: {}, notifiedIncompatibleHashes: {} },
        };
      },
    });

    assert.equal(capturedReconcileOpts.claudeDir, path.join(tmpDir, ".claude-custom"));
    assert.equal(capturedReconcileOpts.relayPolicy, customPolicy);
    assert.equal(res.action.type, "alert");
    assert.equal(savedState.status, "alerting");
    assert.equal(savedState.workerPatch.notifiedIncompatibleHashes["deg-hash-1"], BASE_NOW);
    assert.equal(capturedStdout.length, 0);
    assert.equal(capturedStderr.length, 0);
    assert.equal(fs.existsSync(`${logFile}.1`), true);
    const written = fs.readFileSync(logFile, "utf8");
    assert.match(written, /通知降级为仅日志/);
    assert.match(written, /\[PATCH:patch_incompatible\]/);
    assert.match(written, /\[ALERT\]/);

    // logFile 不可写（指向已有目录）时，日志兜底到 stderr 且不破坏补丁异常隔离与降级状态落盘。
    const unwritableLogDir = path.join(tmpDir, "existing-dir");
    fs.mkdirSync(unwritableLogDir, { recursive: true });
    let unwritableState = null;
    let collectCalled = false;
    await runMonitorOnce({
      dataDir: tmpDir,
      statePath: path.join(tmpDir, "state", "unwritable-state.json"),
      logFile: unwritableLogDir,
      nowMs: BASE_NOW,
      enableAutoPatch: true,
      readAutoPatchControl: () => ({ paused: false }),
      readState: () => unwritableState,
      saveState: (_p, st) => { unwritableState = st; },
      reconcilePatch: async () => { throw new Error("patch boom"); },
      collect: async () => {
        collectCalled = true;
        return healthySnapshot({ workerHealth: { ok: false, status: null, error: "ECONNREFUSED" } });
      },
      notify: () => ({ delivered: false, skipped: false, degraded: true, reason: "headless" }),
    });
    assert.equal(collectCalled, true);
    assert.equal(unwritableState.status, "alerting");
    assert.ok(capturedStderr.some((l) => l.includes("patch boom")));
    assert.ok(capturedStderr.some((l) => l.includes("[ALERT]")));

    // 非法 notifyMode 抛错拒绝。
    await assert.rejects(
      () => runMonitorOnce({ dataDir: tmpDir, notifyMode: "off" }),
      /auto 或 none/,
    );
  } finally {
    console.log = origConsoleLog;
    console.error = origConsoleError;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("直调 scripts/health-monitor.mjs 完整覆盖 --status/--dry-run/--no-auto-patch/--log-file 与参数边界", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-hm-cli-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    const logFile = path.join(dataDir, "logs", "monitor-direct.log");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ CLAUDE_MEM_WORKER_HOST: "127.0.0.1", CLAUDE_MEM_WORKER_PORT: "1" }),
    );
    const sampleWorker = [
      "var P = class {",
      '  providerName="OpenAI-compatible";',
      "  missingApiKeyError(){ return new Error('m'); }",
      "  async query(e,r,n,o,i,s){ if(!r.apiUrl||!r.model)throw this.missingApiKeyError(); return this.queryChatCompletions(e,'k',1,r,n,o,i,s?.sessionId); }",
      "  async requestChatCompletion(e,r,n,o,i,s,a,l,c){ let u=e.preset.label,d=e.preset.sessionHeader; return send({headers:{'Content-Type':'application/json','x-client-request-id':i,...d&&l?{[d]:l}:{}},body:{model:e.model,messages:n}}); }",
      "};",
    ].join("\n");
    const workerFile = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerFile, sampleWorker, "utf8");

    const cleanEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLAUDE_MEM_DATA_DIR: "",
      CLAUDE_CONFIG_DIR: "",
      CLAUDE_MEM_RELAY_ORIGINS: "",
      CLAUDE_MEM_AUTO_PATCH: "",
      CLAUDE_MEM_NOTIFY: "",
    };

    const runSpawn = (args, extraEnv = {}, cwd = tmpHome) => spawnSync(
      process.execPath,
      [MONITOR_SCRIPT_PATH, ...args],
      { cwd, encoding: "utf8", env: { ...cleanEnv, ...extraEnv }, windowsHide: true },
    );

    // 1. --status 与 --dry-run 转发 claudeDir、relayPolicy 且 --no-auto-patch 正确反映状态，不改写磁盘文件。
    const statusRes = runSpawn([
      "--status",
      "--no-auto-patch",
      "--data-dir", dataDir,
      "--claude-dir", claudeDir,
      "--relay", "http://127.0.0.1:20500",
    ]);
    assert.equal(statusRes.status, 0);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.workerPatch.targets.length, 1);
    assert.equal(statusJson.workerPatch.autoPatchEnabled, false);
    assert.equal(statusJson.workerPatch.policyFingerprint, parseRelayPolicy("http://127.0.0.1:20500", { explicit: true }).fingerprint);

    const dryRunRes = runSpawn([
      "--dry-run",
      "--data-dir", dataDir,
      "--claude-dir", claudeDir,
      "--relay", "http://127.0.0.1:20500",
    ]);
    assert.equal(dryRunRes.status, 0);
    assert.equal(JSON.parse(dryRunRes.stdout).workerPatch.targets[0].status, "unpatched");
    assert.equal(fs.readFileSync(workerFile, "utf8"), sampleWorker);

    // 2. --no-auto-patch 巡检不改写 worker-service.cjs，且显式 --notify none 可覆盖脏环境变量 CLAUDE_MEM_NOTIFY。
    const noPatchRun = runSpawn(
      [
        "--no-auto-patch",
        "--data-dir", dataDir,
        "--claude-dir", claudeDir,
        "--notify", "none",
        "--log-file", logFile,
      ],
      { CLAUDE_MEM_NOTIFY: "dirty-invalid" },
    );
    assert.equal(noPatchRun.status, 0);
    assert.equal(noPatchRun.stdout, "");
    assert.equal(noPatchRun.stderr, "");
    assert.equal(fs.readFileSync(workerFile, "utf8"), sampleWorker);

    // 3. 定时任务模式：--log-file + --notify none + --relay 自动打补丁并将日志写入 logFile，stdout/stderr 均为空。
    const runRes = runSpawn([
      "--data-dir", dataDir,
      "--claude-dir", claudeDir,
      "--relay", "http://127.0.0.1:20500",
      "--notify", "none",
      "--log-file", logFile,
    ]);
    assert.equal(runRes.status, 0);
    assert.equal(runRes.stdout, "");
    assert.equal(runRes.stderr, "");
    assert.ok(fs.readFileSync(workerFile, "utf8").includes(parseRelayPolicy("http://127.0.0.1:20500", { explicit: true }).marker));
    assert.ok(fs.readFileSync(logFile, "utf8").includes("[ALERT]"));

    // 4. 重复 --log-file 取最后一个有效值写入顶层错误；--log-file 缺值不误建 ./--relay 文件。
    const logA = path.join(dataDir, "logs", "a.log");
    const logB = path.join(dataDir, "logs", "b.log");
    const multiLogErr = runSpawn(["--log-file", logA, "--log-file", logB, "--relay", ""]);
    assert.equal(multiLogErr.status, 1);
    assert.equal(multiLogErr.stderr, "");
    assert.equal(fs.existsSync(logA), false);
    assert.match(fs.readFileSync(logB, "utf8"), /\[ERROR\].*Relay/);

    const missingValErr = runSpawn(["--log-file", "--relay", ""]);
    assert.equal(missingValErr.status, 1);
    assert.equal(fs.existsSync(path.join(tmpHome, "--relay")), false);
    assert.match(missingValErr.stderr, /--log-file 缺少参数值/);

    const skippedValErr = runSpawn(["--relay", "--log-file", path.join(dataDir, "logs", "c.log")]);
    assert.equal(skippedValErr.status, 1);
    assert.equal(fs.existsSync(path.join(dataDir, "logs", "c.log")), false);

    // 5. --test-notify --notify none 返回成功 JSON，且兼容 --log-file 与 --data-dir。
    const testNotifyNone = JSON.parse(
      execFileSync(
        process.execPath,
        [MONITOR_SCRIPT_PATH, "--test-notify", "--notify", "none", "--data-dir", dataDir, "--log-file", logFile],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: cleanEnv, windowsHide: true },
      ),
    );
    assert.equal(testNotifyNone.ok, true);
    assert.equal(testNotifyNone.skipped, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runMonitorOnce 透传 patch/health 分组并按平台归一化默认与相对 logFile 的通知 openPath", async () => {
  const capturedCalls = [];
  const makePatchResult = () => ({
    patchedFiles: [{ path: "/Users/demo/worker-service.cjs" }],
    restartResult: { ok: true, newPid: 9999 },
    incompatibleFiles: [],
    errors: [],
    nextPatchState: {
      files: {},
      lastRestartAt: BASE_NOW,
      lastRestartAttemptAt: BASE_NOW,
      pendingRestart: false,
      pendingRestartOldPid: null,
      lastPatchErrorNotifyAt: 0,
      notifiedIncompatibleHashes: {},
      lastCheckedAt: BASE_NOW,
    },
  });

  // 1. 未传 logFile 时，使用平台一致路径拼接默认 <dataDir>/logs/health-monitor.log，并区分 patch/health 分组。
  await runMonitorOnce({
    platform: "darwin",
    dataDir: "/Users/demo/.claude-mem",
    statePath: "/Users/demo/.claude-mem/state/health-monitor-state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: true,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
    saveState: () => {},
    reconcilePatch: async () => makePatchResult(),
    collect: async () => healthySnapshot({ workerHealth: { ok: false, status: null, error: "ECONNREFUSED" } }),
    log: () => {},
    logError: () => {},
    sendNotification: (payload, opts) => {
      capturedCalls.push({ payload, opts });
      return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
    },
  });

  assert.equal(capturedCalls.length, 2);
  assert.equal(capturedCalls[0].opts.group, "com.claude-mem.health-monitor.patch");
  assert.equal(capturedCalls[0].opts.openPath, "/Users/demo/.claude-mem/logs/health-monitor.log");
  assert.equal(capturedCalls[1].opts.group, "com.claude-mem.health-monitor.health");
  assert.equal(capturedCalls[1].opts.openPath, "/Users/demo/.claude-mem/logs/health-monitor.log");

  // 2. 显式传入相对 logFile 时，归一化为绝对路径再传入 openPath。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-rel-log-"));
  const origCwd = process.cwd();
  try {
    process.chdir(tmpDir);
    const relCalls = [];
    await runMonitorOnce({
      dataDir: path.join(tmpDir, "data"),
      statePath: path.join(tmpDir, "data", "state", "state.json"),
      logFile: path.join("custom-logs", "monitor.log"),
      nowMs: BASE_NOW,
      enableAutoPatch: false,
      readAutoPatchControl: () => ({ paused: false }),
      readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
      saveState: () => {},
      collect: async () => healthySnapshot({ workerHealth: { ok: false, status: null, error: "ECONNREFUSED" } }),
      sendNotification: (payload, opts) => {
        relCalls.push({ payload, opts });
        return { delivered: true, skipped: false, degraded: false };
      },
    });
    assert.equal(relCalls.length, 1);
    assert.equal(relCalls[0].opts.group, "com.claude-mem.health-monitor.health");
    assert.equal(path.isAbsolute(relCalls[0].opts.openPath), true);
    assert.equal(relCalls[0].opts.openPath, path.resolve("custom-logs", "monitor.log"));
  } finally {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runMonitorOnce 在 terminal-notifier 回退 osascript 时记录 WARN，未安装直走 osascript 不打 WARN", async () => {
  const makePatchResult = () => ({
    patchedFiles: [{ path: "/Users/demo/worker-service.cjs" }],
    restartResult: { ok: true, newPid: 9999 },
    incompatibleFiles: [],
    errors: [],
    nextPatchState: {
      files: {},
      lastRestartAt: BASE_NOW,
      lastRestartAttemptAt: BASE_NOW,
      pendingRestart: false,
      pendingRestartOldPid: null,
      lastPatchErrorNotifyAt: 0,
      notifiedIncompatibleHashes: {},
      lastCheckedAt: BASE_NOW,
    },
  });

  // 1. patch 与 alert 通知回退到 osascript（含 fallbackReason）时，均输出 [WARN]。
  const alertWarns = [];
  await runMonitorOnce({
    platform: "darwin",
    dataDir: "/Users/demo/.claude-mem",
    statePath: "/Users/demo/.claude-mem/state/health-monitor-state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: true,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
    saveState: () => {},
    reconcilePatch: async () => makePatchResult(),
    collect: async () => healthySnapshot({ workerHealth: { ok: false, status: null, error: "ECONNREFUSED" } }),
    log: () => {},
    logError: (line) => alertWarns.push(line),
    sendNotification: () => ({
      delivered: true,
      skipped: false,
      degraded: false,
      channel: "osascript",
      fallbackReason: "exit code 3",
    }),
  });
  assert.equal(alertWarns.length, 2);
  for (const line of alertWarns) {
    assert.match(line, /\[WARN\]/);
    assert.match(line, /terminal-notifier/);
    assert.match(line, /osascript/);
    assert.match(line, /exit code 3/);
  }

  // 2. recovery 通知回退到 osascript（含 fallbackReason）时，输出 [WARN]。
  const recoveryWarns = [];
  await runMonitorOnce({
    platform: "darwin",
    dataDir: "/Users/demo/.claude-mem",
    statePath: "/Users/demo/.claude-mem/state/health-monitor-state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: false,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => ({ status: "alerting", lastAlertAt: BASE_NOW - 60_000, lastAlertSignature: "worker_down" }),
    saveState: () => {},
    collect: async () => healthySnapshot(),
    log: () => {},
    logError: (line) => recoveryWarns.push(line),
    sendNotification: () => ({
      delivered: true,
      skipped: false,
      degraded: false,
      channel: "osascript",
      fallbackReason: "exit code 3",
    }),
  });
  assert.equal(recoveryWarns.length, 1);
  assert.match(recoveryWarns[0], /\[WARN\]/);
  assert.match(recoveryWarns[0], /terminal-notifier/);
  assert.match(recoveryWarns[0], /osascript/);
  assert.match(recoveryWarns[0], /exit code 3/);

  // 3. 未安装 terminal-notifier 直接走 osascript（无 fallbackReason）时，不输出 [WARN]。
  const noFallbackWarns = [];
  await runMonitorOnce({
    platform: "darwin",
    dataDir: "/Users/demo/.claude-mem",
    statePath: "/Users/demo/.claude-mem/state/health-monitor-state.json",
    nowMs: BASE_NOW,
    enableAutoPatch: true,
    readAutoPatchControl: () => ({ paused: false }),
    readState: () => ({ status: "ok", lastAlertAt: 0, lastAlertSignature: "" }),
    saveState: () => {},
    reconcilePatch: async () => makePatchResult(),
    collect: async () => healthySnapshot({ workerHealth: { ok: false, status: null, error: "ECONNREFUSED" } }),
    log: () => {},
    logError: (line) => noFallbackWarns.push(line),
    sendNotification: () => ({
      delivered: true,
      skipped: false,
      degraded: false,
      channel: "osascript",
    }),
  });
  assert.deepEqual(noFallbackWarns, []);
});
