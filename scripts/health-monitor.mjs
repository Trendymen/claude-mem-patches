#!/usr/bin/env node
/**
 * 定时巡检 claude-mem 观察链路与主 API，并在异常或恢复时发出通知。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOsascriptArgs,
  isMainModule,
  rotateLogIfNeeded,
  sendNotification,
  writeJsonAtomic,
} from "./lib/platform.mjs";
import { parseRelayPolicy } from "./lib/relay-policy.mjs";
import { readAutoPatchControl, reconcileWorkerPatches } from "./patch-worker-cache-key.mjs";

export { buildOsascriptArgs };

const DEFAULT_DATA_DIR = path.join(os.homedir(), ".claude-mem");
const DEFAULT_THRESHOLDS = Object.freeze({
  consecutiveFailuresThreshold: 3,
  recentErrorWindowMs: 10 * 60 * 1000,
  recentErrorCountThreshold: 3,
  recentErrorDedupeWindowMs: 1500,
  prolongedFailureMs: 15 * 60 * 1000,
  prolongedQueueStallMs: 15 * 60 * 1000,
  heartbeatStaleMs: 3 * 60 * 1000,
  endpointProbeFailureThreshold: 2,
  repeatNotifyIntervalMs: 30 * 60 * 1000,
  escalationCooldownMs: 5 * 60 * 1000,
  patchErrorCooldownMs: 30 * 60 * 1000,
  httpTimeoutMs: 4000,
  logTailMaxBytes: 256 * 1024,
});

const LOG_LINE_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\] \[(ERROR|WARN |INFO |DEBUG)\] \[([^\]]+)\] (.*)$/;
const SESSION_TAG_RE = /\[(session-\d+)\]/;
const EMPTY_RESPONSE_RE = /^Empty response from (.+?) \{([^}]*)\}$/;
const FINISH_REASON_STOP_RE = /(?:^|,\s*)finishReason=stop(?=,|$)/;
const SDK_API_USAGE_RE = /^(.+?) API usage \{([^}]*)\}$/;
const SINGLE_TURN_CONTEXT_RE = /(?:^|,\s*)messagesInContext=1(?=,|$)/;
const CACHED_INPUT_TOKENS_RE = /(?:^|,\s*)cachedInputTokens=([^,]*)/;
const HARMLESS_EMPTY_USAGE_MAX_GAP_MS = 1000;
const API_FAILURE_LOG_PATTERNS = [
  /\[ERROR\] \[SDK\s*\] .*(?:failed|empty response|reply was empty|usage limit|rate limit|auth|timeout)/i,
  /\[ERROR\] \[SESSION\] .*(?:Observer failed|Generator failed|Batch parked:)/i,
  /\[WARN \] \[SESSION\] .*(?:Generator paused for transport|Primary .* cannot serve|Provider unavailable after its retries|Observer went unanswered)/i,
];

// 脱敏错误信息中的 Bearer、常见密钥和已知密钥原文。
export function redactSecrets(text, extraSecrets = []) {
  if (typeof text !== "string") return "";
  let out = text;
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.trim().length >= 6) {
      out = out.split(secret.trim()).join("***");
    }
  }
  return out
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 ***")
    .replace(/\b(?:ocx_data_|sk[-_]|AIza)[A-Za-z0-9_-]{8,}\b/g, "***")
    .replace(/(["']?)\b(api[_-]?key|token|secret|password)\1(\s*[:=]\s*)(["']?)[^\s"',;&}]+\4/gi, "$1$2$1$3$4***$4")
    .replace(/\s+/g, " ")
    .trim();
}

// 格式化异常信息，保留 Node fetch 的底层 cause 错误码。
export function formatErrorMessage(err, extraSecrets = []) {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : null;
  let detail = "";
  if (cause && typeof cause === "object") {
    const code = typeof cause.code === "string" && cause.code ? cause.code : "";
    const msg = typeof cause.message === "string" && cause.message ? cause.message : "";
    detail = code || msg;
  } else if (typeof cause === "string" && cause) {
    detail = cause;
  }
  const combined = detail && !base.includes(detail) ? `${base} (${detail})` : base;
  return redactSecrets(combined, extraSecrets).slice(0, 120);
}

// 从 base URL 推导 /models 探活地址。
export function buildModelsProbeUrl(baseUrl) {
  const trimmed = String(baseUrl ?? "").trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const cleanPath = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
    url.pathname = `${cleanPath}/models`;
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

// 解析 claude-mem 日志里的本地时间戳。
export function parseLogTimestampMs(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(text);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss, ms] = match;
  const date = new Date(
    Number(y),
    Number(m) - 1,
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss),
    Number(ms),
  );
  const ts = date.getTime();
  return Number.isFinite(ts) ? ts : null;
}

// 读取文件末尾指定字节并丢弃截断首行，避免大日志占内存。
export function readFileTail(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  if (size <= 0) return "";
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl === -1 ? "" : text.slice(firstNl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

// 判断当前行是否为单轮对话观察器的无害空响应。
function isHarmlessSingleTurnEmptyResponse(match, ts, nextLine) {
  if (match[2].trim() !== "ERROR" || match[3].trim() !== "SDK") return false;
  const emptyMatch = EMPTY_RESPONSE_RE.exec(match[4]);
  if (!emptyMatch || !FINISH_REASON_STOP_RE.test(emptyMatch[2]) || typeof nextLine !== "string") return false;

  const nextMatch = LOG_LINE_RE.exec(nextLine);
  if (!nextMatch || nextMatch[2].trim() !== "INFO" || nextMatch[3].trim() !== "SDK") return false;

  const nextTs = parseLogTimestampMs(nextMatch[1]);
  if (nextTs === null || nextTs < ts || nextTs - ts > HARMLESS_EMPTY_USAGE_MAX_GAP_MS) return false;

  const usageMatch = SDK_API_USAGE_RE.exec(nextMatch[4]);
  if (!usageMatch || usageMatch[1] !== emptyMatch[1]) return false;

  const usageMeta = usageMatch[2];
  if (!SINGLE_TURN_CONTEXT_RE.test(usageMeta)) return false;

  const cachedMatch = CACHED_INPUT_TOKENS_RE.exec(usageMeta);
  return !cachedMatch || cachedMatch[1].trim() === "0";
}

// 统计日志文本中时间窗口内的 API 异常条数，并合并同会话短窗重复行。
export function countRecentApiErrorsInText(
  text,
  nowMs,
  windowMs,
  dedupeWindowMs = DEFAULT_THRESHOLDS.recentErrorDedupeWindowMs,
  extraSecrets = [],
) {
  const cutoff = nowMs - windowMs;
  const events = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = LOG_LINE_RE.exec(line);
    if (!match) continue;
    const ts = parseLogTimestampMs(match[1]);
    if (ts === null || ts < cutoff || ts > nowMs + 60_000) continue;
    if (isHarmlessSingleTurnEmptyResponse(match, ts, lines[i + 1])) continue;
    if (!API_FAILURE_LOG_PATTERNS.some((re) => re.test(line))) continue;
    const sessionKey = SESSION_TAG_RE.exec(match[4])?.[1] ?? "global";
    events.push({ ts, sessionKey, message: redactSecrets(match[4], extraSecrets).slice(0, 140) });
  }
  events.sort((a, b) => a.ts - b.ts);

  const lastTsBySession = new Map();
  let count = 0;
  let latestError = null;
  for (const ev of events) {
    const prevTs = lastTsBySession.get(ev.sessionKey);
    if (prevTs !== undefined && ev.ts - prevTs <= dedupeWindowMs) {
      latestError = { ts: ev.ts, message: ev.message };
      continue;
    }
    lastTsBySession.set(ev.sessionKey, ev.ts);
    count += 1;
    latestError = { ts: ev.ts, message: ev.message };
  }
  return { count, latestError };
}

// 扫描最近修改的 1 到 2 份 claude-mem 日志。
function scanRecentLogErrors(logsDir, nowMs, thresholds, extraSecrets = []) {
  if (!fs.existsSync(logsDir)) return { count: 0, latestError: null };
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(logsDir);
  } catch {
    return { count: 0, latestError: null };
  }
  const files = dirEntries
    .filter((name) => /^claude-mem-\d{4}-\d{2}-\d{2}\.log$/.test(name))
    .map((name) => {
      const fullPath = path.join(logsDir, name);
      try {
        return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 2);

  let totalCount = 0;
  let latestError = null;
  for (const file of files) {
    if (nowMs - file.mtimeMs > thresholds.recentErrorWindowMs + 60_000) continue;
    try {
      const tail = readFileTail(file.fullPath, thresholds.logTailMaxBytes);
      const res = countRecentApiErrorsInText(
        tail,
        nowMs,
        thresholds.recentErrorWindowMs,
        thresholds.recentErrorDedupeWindowMs,
        extraSecrets,
      );
      totalCount += res.count;
      if (res.latestError && (!latestError || res.latestError.ts > latestError.ts)) {
        latestError = res.latestError;
      }
    } catch {
      // 忽略日志轮转时的瞬时读取失败。
    }
  }
  return { count: totalCount, latestError };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function fetchJsonWithTimeout(url, headers, timeoutMs, extraSecrets = []) {
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 非 JSON 响应按原状态处理。
    }
    return { ok: res.ok, status: res.status, json, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, status: null, json: null, error: formatErrorMessage(err, extraSecrets) };
  }
}

/**
 * 评估当前健康快照，生成告警动作和下一轮状态。
 * @param {object} snapshot 本轮采集的健康数据。
 * @param {object|null} prevState 上一轮保存的监控状态。
 * @param {object} [options] 阈值配置覆盖项。
 * @returns {{issues: Array<{key: string, severity: string, summary: string}>, nextState: object, action: {type: string, title?: string, subtitle?: string, body?: string, sound?: string}}}
 */
export function evaluateHealth(snapshot, prevState, options = {}) {
  const cfg = { ...DEFAULT_THRESHOLDS, ...options };
  const now = snapshot.nowMs;
  const prev = prevState && typeof prevState === "object" ? prevState : {};
  const issues = [];

  const observerHealth = snapshot.observerHealth ?? null;
  const processing = snapshot.processingStatus ?? null;
  const workerHealth = snapshot.workerHealth ?? null;
  const heartbeat = snapshot.workerHeartbeat ?? null;
  const recentLogErrors = snapshot.recentLogErrors ?? { count: 0, latestError: null };
  const endpointProbe = snapshot.endpointProbe ?? null;

  const hasValidQueueDepth = processing !== null
    && processing.queueDepth !== undefined
    && processing.queueDepth !== null
    && Number.isFinite(Number(processing.queueDepth));
  const queueDepth = hasValidQueueDepth ? Number(processing.queueDepth) : null;

  // 1. Worker 进程与心跳状态。
  const heartbeatStale = heartbeat && typeof heartbeat.beatAtMs === "number"
    && now - heartbeat.beatAtMs >= cfg.heartbeatStaleMs;
  if (!workerHealth?.ok) {
    const reason = workerHealth?.error || "无响应";
    issues.push({
      key: "worker_unreachable",
      severity: "critical",
      summary: `Worker 不可达（${reason}${heartbeatStale ? "，心跳超时" : ""}）`,
    });
  } else if (heartbeatStale) {
    const staleMin = Math.round((now - heartbeat.beatAtMs) / 60_000);
    issues.push({
      key: "worker_heartbeat_stale",
      severity: "warn",
      summary: `Worker 心跳已停滞 ${staleMin} 分钟`,
    });
  }

  // 2. 主 API 端点探活（连续失败达到阈值再报，避免单次瞬断噪音）。
  let consecutiveProbeFailures = Number.isInteger(prev.consecutiveProbeFailures)
    ? prev.consecutiveProbeFailures
    : 0;
  if (endpointProbe?.checked) {
    if (endpointProbe.ok) {
      consecutiveProbeFailures = 0;
    } else {
      consecutiveProbeFailures += 1;
      if (consecutiveProbeFailures >= cfg.endpointProbeFailureThreshold) {
        issues.push({
          key: "endpoint_unreachable",
          severity: "critical",
          summary: `主 API 端点连续 ${consecutiveProbeFailures} 次探活失败（${endpointProbe.error || "连接异常"}）`,
        });
      }
    }
  } else {
    consecutiveProbeFailures = 0;
  }

  // 3. 观察者连续失败、鉴权拦截与长时间持续失败。
  if (observerHealth) {
    const consecutiveFailures = Number(observerHealth.consecutiveFailures ?? 0);
    const lastErrorAt = typeof observerHealth.lastErrorAt === "number" ? observerHealth.lastErrorAt : 0;
    const lastSuccessAt = typeof observerHealth.lastSuccessAt === "number" ? observerHealth.lastSuccessAt : 0;
    const failingSinceAt = typeof observerHealth.failingSinceAt === "number" ? observerHealth.failingSinceAt : null;
    const isCurrentlyFailing = consecutiveFailures > 0 && lastErrorAt >= lastSuccessAt;

    if (isCurrentlyFailing && (observerHealth.lastErrorKind === "auth_invalid" || observerHealth.lastErrorKind === "setup_required")) {
      const detail = redactSecrets(observerHealth.lastErrorMessage || observerHealth.lastErrorKind).slice(0, 90);
      issues.push({
        key: "observer_auth_or_setup_blocked",
        severity: "critical",
        summary: `观察链路触发鉴权/配置拦截（已暂停捕获）：${detail}`,
      });
    }

    if (isCurrentlyFailing && consecutiveFailures >= cfg.consecutiveFailuresThreshold) {
      const detail = redactSecrets(observerHealth.lastErrorMessage || observerHealth.lastErrorKind || "请求失败").slice(0, 90);
      issues.push({
        key: "observer_consecutive_failures",
        severity: "critical",
        summary: `观察链路已连续失败 ${consecutiveFailures} 次：${detail}`,
      });
    }

    const hasProlongedActivity = failingSinceAt !== null
      && consecutiveFailures >= 2
      && (
        lastErrorAt - failingSinceAt >= cfg.prolongedFailureMs
        || (queueDepth !== null && queueDepth > 0 && now - failingSinceAt >= cfg.prolongedFailureMs)
      );
    if (isCurrentlyFailing && hasProlongedActivity) {
      const mins = Math.round((now - failingSinceAt) / 60_000);
      issues.push({
        key: "observer_prolonged_failure",
        severity: "critical",
        summary: `观察链路已持续失败 ${mins} 分钟仍未跑通`,
      });
    }

    const cooldown = observerHealth.quotaCooldown;
    if (cooldown?.active && typeof cooldown.until === "number" && cooldown.until > now) {
      const remainMin = Math.max(1, Math.round((cooldown.until - now) / 60_000));
      const serving = cooldown.servingProvider ? `，当前由 ${cooldown.servingProvider} 兜底` : "，当前已暂停记录";
      issues.push({
        key: "quota_cooldown",
        severity: "warn",
        summary: `主路 ${cooldown.provider || "provider"} 进入冷却（余约 ${remainMin} 分钟${serving}）`,
      });
    }
  }

  // 4. 短时间窗口日志报错激增。
  if (recentLogErrors.count >= cfg.recentErrorCountThreshold) {
    const winMin = Math.round(cfg.recentErrorWindowMs / 60_000);
    const detail = recentLogErrors.latestError?.message ? `，最近：${recentLogErrors.latestError.message.slice(0, 70)}` : "";
    issues.push({
      key: "recent_error_burst",
      severity: "warn",
      summary: `近 ${winMin} 分钟内 API/观察报错 ${recentLogErrors.count} 次${detail}`,
    });
  }

  // 5. 队列积压长时间未推进。
  const latestSuccessAt = Math.max(
    typeof processing?.lastSuccessfulStoreAt === "number" ? processing.lastSuccessfulStoreAt : 0,
    typeof observerHealth?.lastSuccessAt === "number" ? observerHealth.lastSuccessAt : 0,
  );
  const abandonedCount = Array.isArray(processing?.abandonedStallSessions)
    ? processing.abandonedStallSessions.length
    : 0;

  let queueNonEmptySinceAt = typeof prev.queueNonEmptySinceAt === "number" ? prev.queueNonEmptySinceAt : null;
  const prevLastSuccessAt = typeof prev.lastObservedSuccessAt === "number" ? prev.lastObservedSuccessAt : 0;

  if (queueDepth !== null) {
    if (queueDepth > 0) {
      if (queueNonEmptySinceAt === null || latestSuccessAt > prevLastSuccessAt) {
        queueNonEmptySinceAt = now;
      }
      const stuckAnchor = Math.max(queueNonEmptySinceAt, latestSuccessAt);
      if (now - stuckAnchor >= cfg.prolongedQueueStallMs) {
        const stuckMin = Math.round((now - stuckAnchor) / 60_000);
        issues.push({
          key: "queue_prolonged_stall",
          severity: "critical",
          summary: `队列积压 ${queueDepth} 条且已 ${stuckMin} 分钟无成功入库`,
        });
      }
    } else {
      queueNonEmptySinceAt = null;
    }
  } else if (queueNonEmptySinceAt !== null && latestSuccessAt > prevLastSuccessAt) {
    queueNonEmptySinceAt = now;
  }

  if (abandonedCount > 0) {
    issues.push({
      key: "sessions_stalled_abandoned",
      severity: "critical",
      summary: `有 ${abandonedCount} 个会话因响应卡死被丢弃`,
    });
  }

  // 6. 状态流转与通知去重。
  const signature = issues.map((item) => item.key).sort().join(",");
  const wasAlerting = prev.status === "alerting";
  const lastAlertAt = typeof prev.lastAlertAt === "number" ? prev.lastAlertAt : 0;
  const lastSignature = typeof prev.lastAlertSignature === "string" ? prev.lastAlertSignature : "";

  let action = { type: "none" };
  const nextStatus = issues.length > 0 ? "alerting" : "ok";
  let nextLastAlertAt = lastAlertAt;
  let nextLastSignature = lastSignature;

  if (issues.length > 0) {
    const prevKeySet = new Set(lastSignature ? lastSignature.split(",") : []);
    const hasNewIssue = issues.some((item) => !prevKeySet.has(item.key));
    const shouldNotify = !wasAlerting
      || (hasNewIssue && now - lastAlertAt >= cfg.escalationCooldownMs)
      || (now - lastAlertAt >= cfg.repeatNotifyIntervalMs);

    if (shouldNotify) {
      const modelLabel = snapshot.configuredModel || snapshot.configuredProvider || "claude-mem";
      const hasCritical = issues.some((item) => item.severity === "critical");
      action = {
        type: "alert",
        title: hasCritical ? "claude-mem API 异常预警" : "claude-mem API 抖动/降级提醒",
        subtitle: `当前模型：${modelLabel}`,
        body: issues.map((item) => item.summary).slice(0, 3).join("；"),
        sound: hasCritical ? "Basso" : "Funk",
      };
      nextLastAlertAt = now;
      nextLastSignature = signature;
    }
  } else if (wasAlerting) {
    const modelLabel = snapshot.configuredModel || snapshot.configuredProvider || "claude-mem";
    action = {
      type: "recovery",
      title: "claude-mem API 已恢复正常",
      subtitle: `当前模型：${modelLabel}`,
      body: "主端点与观察链路巡检通过，此前告警已解除。",
      sound: "Glass",
    };
    nextLastAlertAt = 0;
    nextLastSignature = "";
  }

  const nextState = {
    status: nextStatus,
    activeIssueKeys: issues.map((item) => item.key).sort(),
    lastIssues: issues.map((item) => item.summary),
    lastAlertAt: nextLastAlertAt,
    lastAlertSignature: nextLastSignature,
    queueNonEmptySinceAt,
    lastObservedSuccessAt: Math.max(prevLastSuccessAt, latestSuccessAt),
    consecutiveProbeFailures,
    lastCheckedAt: now,
  };

  return { issues, nextState, action };
}

// 通过 AppleScript argv 安全发送 macOS 通知，保留兼容导出。
export function sendMacNotification(payload, execFile = execFileSync) {
  execFile("/usr/bin/osascript", buildOsascriptArgs(payload), { stdio: "pipe", timeout: 5000 });
}

function saveStateAtomic(statePath, state, platform = process.platform) {
  writeJsonAtomic(statePath, state, { platform });
}

// 将单行文本追加写入日志文件；日志文件不可写时兜底输出到 stderr。
function writeLogLineWithFallback(logFile, line) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    console.error(line);
  }
}

// 采集本机 claude-mem 运行态与端点探活结果。
export async function collectSnapshot(dataDir = DEFAULT_DATA_DIR, thresholds = DEFAULT_THRESHOLDS) {
  const cfg = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const nowMs = Date.now();
  const settings = readJsonSafe(path.join(dataDir, "settings.json")) ?? {};
  const observerHealth = readJsonSafe(path.join(dataDir, "observer-health.json"));
  const workerHeartbeat = readJsonSafe(path.join(dataDir, "worker-heartbeat.json"));

  const knownSecrets = [
    settings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY,
    settings.CLAUDE_MEM_GEMINI_API_KEY,
    settings.CLAUDE_MEM_OPENROUTER_API_KEY,
  ].filter((v) => typeof v === "string" && v.trim().length >= 6);

  const host = settings.CLAUDE_MEM_WORKER_HOST === "localhost" || !settings.CLAUDE_MEM_WORKER_HOST
    ? "127.0.0.1"
    : settings.CLAUDE_MEM_WORKER_HOST;
  const port = settings.CLAUDE_MEM_WORKER_PORT || "37777";
  const workerBase = `http://${host}:${port}`;

  const [workerHealthRes, processingRes] = await Promise.all([
    fetchJsonWithTimeout(`${workerBase}/api/health`, {}, cfg.httpTimeoutMs, knownSecrets),
    fetchJsonWithTimeout(`${workerBase}/api/processing-status`, {}, cfg.httpTimeoutMs, knownSecrets),
  ]);

  let endpointProbe = { checked: false, ok: true, status: null, error: null };
  const provider = String(settings.CLAUDE_MEM_PROVIDER ?? "").trim();
  if (provider === "openai-compatible") {
    const probeUrl = buildModelsProbeUrl(settings.CLAUDE_MEM_OPENAI_COMPAT_BASE_URL);
    if (probeUrl) {
      const apiKey = String(settings.CLAUDE_MEM_OPENAI_COMPAT_API_KEY ?? "").trim();
      const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
      const res = await fetchJsonWithTimeout(probeUrl, headers, cfg.httpTimeoutMs, knownSecrets);
      endpointProbe = { checked: true, ok: res.ok, status: res.status, error: res.error };
    }
  }

  const recentLogErrors = scanRecentLogErrors(path.join(dataDir, "logs"), nowMs, cfg, knownSecrets);
  const sanitizedObserverHealth = observerHealth && typeof observerHealth === "object"
    ? {
      ...observerHealth,
      ...(typeof observerHealth.lastErrorMessage === "string"
        ? { lastErrorMessage: redactSecrets(observerHealth.lastErrorMessage, knownSecrets) }
        : {}),
    }
    : observerHealth;

  return {
    nowMs,
    configuredProvider: provider || "unknown",
    configuredModel: provider === "openai-compatible"
      ? String(settings.CLAUDE_MEM_OPENAI_COMPAT_MODEL ?? "").trim()
      : provider === "gemini"
        ? String(settings.CLAUDE_MEM_GEMINI_MODEL ?? "").trim()
        : "",
    observerHealth: sanitizedObserverHealth,
    workerHeartbeat,
    workerHealth: {
      ok: workerHealthRes.ok && workerHealthRes.json?.status === "ok",
      status: workerHealthRes.status,
      error: workerHealthRes.error,
    },
    processingStatus: processingRes.ok ? processingRes.json : null,
    endpointProbe,
    recentLogErrors,
  };
}

/**
 * 根据自动补丁结果生成待发送的通知列表和去重标记。
 * @param {object} patchResult reconcileWorkerPatches 返回的结果对象。
 * @param {number} nowMs 当前时间戳（毫秒）。
 * @param {object} [options] 阈值配置覆盖项。
 * @returns {Array<{kind: string, payload: object, markIncompatibleHashes?: string[], markErrorAt?: number}>}
 */
export function buildPatchNotifications(patchResult, nowMs, options = {}) {
  if (!patchResult || typeof patchResult !== "object") return [];
  const cfg = { ...DEFAULT_THRESHOLDS, ...options };
  const notifications = [];

  const patchedFiles = Array.isArray(patchResult.patchedFiles) ? patchResult.patchedFiles : [];
  const patchedCount = patchedFiles.length;
  const hasPolicyChange = patchedFiles.some((item) => Boolean(item?.changedPolicyFrom));
  const restart = patchResult.restartResult ?? null;

  if (patchedCount > 0) {
    if (restart?.ok) {
      const pidText = restart.newPid ? `新 PID: ${restart.newPid}` : "健康检查通过";
      notifications.push({
        kind: "patch_applied_restarted",
        payload: {
          title: hasPolicyChange ? "claude-mem Relay 补丁策略已更新" : "claude-mem 缓存补丁已自动重打",
          subtitle: `已重启 Worker（${pidText}）`,
          body: hasPolicyChange
            ? `检测到 Relay 策略变更，已重新为 ${patchedCount} 份 worker-service.cjs 应用补丁并重启生效。`
            : `检测到升级或原版文件，已为 ${patchedCount} 份 worker-service.cjs 补上本机缓存粘性键并重启生效。`,
          sound: "Glass",
        },
      });
    } else if (restart && !restart.ok && !restart.skipped) {
      notifications.push({
        kind: "patch_applied_restart_failed",
        payload: {
          title: hasPolicyChange
            ? "claude-mem Relay 补丁策略已更新，但重启失败"
            : "claude-mem 缓存补丁已重打，但重启失败",
          subtitle: "请人工检查 Worker 状态",
          body: `已更新 ${patchedCount} 份文件，自动重启失败：${redactSecrets(restart.error || "未知错误").slice(0, 90)}`,
          sound: "Basso",
        },
      });
    } else if (restart?.skipped) {
      notifications.push({
        kind: "patch_applied_restart_deferred",
        payload: {
          title: hasPolicyChange
            ? "claude-mem Relay 补丁策略已更新（待重启）"
            : "claude-mem 缓存补丁已重打（待重启）",
          subtitle: "处于重启防风暴冷却期",
          body: `已更新 ${patchedCount} 份文件，冷却结束后会自动补重启 Worker。`,
          sound: "Funk",
        },
      });
    } else {
      notifications.push({
        kind: "patch_applied_no_restart",
        payload: {
          title: hasPolicyChange ? "claude-mem Relay 补丁策略已同步" : "claude-mem 缓存补丁已自动同步",
          subtitle: "运行中 Worker 无需重启",
          body: hasPolicyChange
            ? `检测到 Relay 策略变更，已同步更新 ${patchedCount} 份非运行中的 worker-service.cjs。`
            : `已为 ${patchedCount} 份非运行中的 worker-service.cjs 补上本机缓存粘性键。`,
          sound: "Glass",
        },
      });
    }
  } else if (restart && !restart.skipped) {
    if (restart.ok) {
      const pidText = restart.newPid ? `新 PID: ${restart.newPid}` : "健康检查通过";
      notifications.push({
        kind: "patch_deferred_restart_ok",
        payload: {
          title: "claude-mem 延迟重启已完成",
          subtitle: `Worker 已生效（${pidText}）`,
          body: "此前冷却期跳过的缓存补丁重启已自动补齐，新代码已加载。",
          sound: "Glass",
        },
      });
    } else {
      notifications.push({
        kind: "patch_deferred_restart_failed",
        payload: {
          title: "claude-mem 补丁重启失败",
          subtitle: "请人工检查 Worker 状态",
          body: `自动补重启失败：${redactSecrets(restart.error || "未知错误").slice(0, 90)}`,
          sound: "Basso",
        },
      });
    }
  }

  const freshIncompatible = (patchResult.incompatibleFiles ?? []).filter((item) => !item.alreadyNotified);
  if (freshIncompatible.length > 0) {
    const uniqueHashes = [...new Set(freshIncompatible.map((item) => item.sha256).filter(Boolean))];
    const reason = redactSecrets(freshIncompatible[0].reason || "代码结构变化").slice(0, 90);
    notifications.push({
      kind: "patch_incompatible",
      payload: {
        title: "claude-mem 升级后缓存补丁未自动应用",
        subtitle: "代码结构已大变，已安全跳过修改",
        body: `检测到 ${freshIncompatible.length} 份文件锚点不匹配（${reason}），请人工核查补丁脚本。`,
        sound: "Basso",
      },
      markIncompatibleHashes: uniqueHashes,
    });
  }

  const errors = Array.isArray(patchResult.errors) ? patchResult.errors : [];
  const lastErrNotifyAt = Number(patchResult.nextPatchState?.lastPatchErrorNotifyAt ?? 0);
  if (errors.length > 0 && nowMs - lastErrNotifyAt >= cfg.patchErrorCooldownMs) {
    const firstErr = redactSecrets(errors[0].error || "补丁执行异常").slice(0, 90);
    notifications.push({
      kind: "patch_error",
      payload: {
        title: "claude-mem 自动补丁巡检出错",
        subtitle: `共 ${errors.length} 处异常`,
        body: `自动检查或写入缓存补丁失败：${firstErr}`,
        sound: "Basso",
      },
      markErrorAt: nowMs,
    });
  }

  return notifications;
}

// 在通知降级或回退到 osascript 时记录告警，未安装 terminal-notifier 时不打告警。
function logNotificationWarning(logError, ts, title, notifyRes) {
  if (!notifyRes) return;
  if (notifyRes.degraded === true) {
    logError(
      `[${new Date(ts).toISOString()}] [WARN] 通知降级为仅日志（${notifyRes.reason || "无桌面通道"}）: ${title}`,
    );
    return;
  }
  if (notifyRes.channel === "osascript" && notifyRes.fallbackReason) {
    logError(
      `[${new Date(ts).toISOString()}] [WARN] terminal-notifier 失败已回退 osascript（${notifyRes.fallbackReason}）: ${title}`,
    );
  }
}

/**
 * 执行一轮巡检，先检查升级补丁再采集健康状态并落盘。
 * 补丁异常与健康巡检互相隔离，通知失败时不覆盖原始异常。
 * @param {object} [deps] 可注入的配置项与依赖实现。
 * @returns {Promise<{issues: Array<object>, nextState: object, action: object, patchResult: object|null}>}
 */
export async function runMonitorOnce(deps = {}) {
  const platform = deps.platform ?? process.platform;
  const homeDir = deps.homeDir;
  const envDataDir = String(process.env.CLAUDE_MEM_DATA_DIR ?? "").trim();
  const rawDataDir = deps.dataDir ?? (envDataDir || DEFAULT_DATA_DIR);
  const dataDir = path.isAbsolute(rawDataDir) || (platform === "win32" && /^[A-Za-z]:[\\/]/.test(rawDataDir))
    ? rawDataDir
    : path.resolve(rawDataDir);
  const claudeDir = deps.claudeDir
    ? (path.isAbsolute(deps.claudeDir) || (platform === "win32" && /^[A-Za-z]:[\\/]/.test(deps.claudeDir))
      ? deps.claudeDir
      : path.resolve(deps.claudeDir))
    : undefined;
  const relayPolicy = deps.relayPolicy;
  const notifyMode = deps.notifyMode ?? (String(process.env.CLAUDE_MEM_NOTIFY ?? "").trim() || "auto");
  if (notifyMode !== "auto" && notifyMode !== "none") {
    throw new Error(`notifyMode 仅支持 auto 或 none，收到: ${notifyMode}`);
  }
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const rawLogFile = typeof deps.logFile === "string" && deps.logFile.trim() ? deps.logFile.trim() : null;
  const logFile = rawLogFile
    ? (pathMod.isAbsolute(rawLogFile) || path.isAbsolute(rawLogFile) || (platform === "win32" && /^[A-Za-z]:[\\/]/.test(rawLogFile))
      ? rawLogFile
      : path.resolve(rawLogFile))
    : null;
  const notifyOpenPath = logFile || pathMod.join(dataDir, "logs", "health-monitor.log");
  const statePath = deps.statePath ?? pathMod.join(dataDir, "state", "health-monitor-state.json");
  const readState = deps.readState ?? readJsonSafe;
  const saveState = deps.saveState ?? ((p, st) => saveStateAtomic(p, st, platform));
  const collect = deps.collect ?? collectSnapshot;
  const sendNotify = deps.sendNotification ?? sendNotification;
  const notify = deps.notify ?? ((payload, extraOpts = {}) => sendNotify(payload, {
    notifyMode,
    strict: false,
    platform,
    openPath: notifyOpenPath,
    ...extraOpts,
  }));

  let defaultLog = console.log;
  let defaultLogError = console.error;
  let rotateErrorMsg = null;
  if (logFile) {
    const rotateRes = rotateLogIfNeeded(logFile, {
      platform,
      ...(deps.logMaxBytes !== undefined ? { maxBytes: deps.logMaxBytes } : {}),
      ...(deps.logKeepFiles !== undefined ? { keepFiles: deps.logKeepFiles } : {}),
    });
    const writeFileLine = (line) => writeLogLineWithFallback(logFile, line);
    defaultLog = writeFileLine;
    defaultLogError = writeFileLine;
    if (rotateRes.error) {
      rotateErrorMsg = rotateRes.error;
    }
  }

  const log = deps.log ?? defaultLog;
  const logError = deps.logError ?? defaultLogError;
  if (rotateErrorMsg) {
    logError(`[${new Date(deps.nowMs ?? Date.now()).toISOString()}] [WARN] 日志轮转失败，继续写入: ${rotateErrorMsg}`);
  }
  const readPatchControl = deps.readAutoPatchControl ?? readAutoPatchControl;
  const patchControl = readPatchControl(dataDir);
  const enableAutoPatch = (deps.enableAutoPatch ?? (process.env.CLAUDE_MEM_AUTO_PATCH !== "false"))
    && !patchControl?.paused;
  const reconcilePatch = deps.reconcilePatch ?? reconcileWorkerPatches;

  const prevState = readState(statePath);
  let nextWorkerPatchState = prevState?.workerPatch ?? null;
  let patchResult = null;

  if (enableAutoPatch) {
    const patchNowMs = deps.nowMs ?? Date.now();
    try {
      patchResult = await reconcilePatch({
        platform,
        ...(homeDir ? { homeDir } : {}),
        dataDir,
        ...(claudeDir ? { claudeDir } : {}),
        ...(relayPolicy ? { relayPolicy } : {}),
        dryRun: false,
        restartIfNeeded: true,
        nowMs: patchNowMs,
        prevPatchState: prevState?.workerPatch,
      });
      if (patchResult?.nextPatchState) {
        nextWorkerPatchState = {
          ...patchResult.nextPatchState,
          notifiedIncompatibleHashes: { ...(patchResult.nextPatchState.notifiedIncompatibleHashes ?? {}) },
        };
      }

      const patchNotifications = buildPatchNotifications(patchResult, patchNowMs, deps.thresholds);
      for (const item of patchNotifications) {
        let notifyRes = null;
        try {
          notifyRes = notify(item.payload, { group: "com.claude-mem.health-monitor.patch" });
        } catch (patchNotifyErr) {
          logError(`[${new Date(patchNowMs).toISOString()}] [WARN] 发送补丁通知失败: ${formatErrorMessage(patchNotifyErr)}`);
          continue;
        }
        logNotificationWarning(logError, patchNowMs, item.payload.title, notifyRes);
        if (nextWorkerPatchState && item.markIncompatibleHashes) {
          for (const hash of item.markIncompatibleHashes) {
            nextWorkerPatchState.notifiedIncompatibleHashes[hash] = patchNowMs;
          }
        }
        if (nextWorkerPatchState && item.markErrorAt) {
          nextWorkerPatchState.lastPatchErrorNotifyAt = item.markErrorAt;
        }
        log(`[${new Date(patchNowMs).toISOString()}] [PATCH:${item.kind}] ${item.payload.title}: ${item.payload.body}`);
      }
    } catch (patchErr) {
      logError(`[${new Date(patchNowMs).toISOString()}] [WARN] 自动补丁巡检异常: ${formatErrorMessage(patchErr)}`);
    }
  }

  const snapshot = await collect(dataDir);
  const { issues, nextState, action } = evaluateHealth(snapshot, prevState, deps.thresholds);
  const mergedNextState = nextWorkerPatchState
    ? { ...nextState, workerPatch: nextWorkerPatchState }
    : nextState;

  if (action.type === "alert" || action.type === "recovery") {
    let notifyRes = null;
    try {
      notifyRes = notify(action, { group: "com.claude-mem.health-monitor.health" });
    } catch (notifyErr) {
      const fallbackState = {
        ...mergedNextState,
        status: prevState?.status ?? "ok",
        lastAlertAt: prevState?.lastAlertAt ?? 0,
        lastAlertSignature: prevState?.lastAlertSignature ?? "",
      };
      try {
        saveState(statePath, fallbackState);
      } catch (saveErr) {
        logError(`[${new Date(snapshot.nowMs).toISOString()}] [WARN] 保存回退状态失败: ${formatErrorMessage(saveErr)}`);
      }
      throw notifyErr;
    }
    logNotificationWarning(logError, snapshot.nowMs, action.title, notifyRes);
    saveState(statePath, mergedNextState);
    log(`[${new Date(snapshot.nowMs).toISOString()}] [${action.type.toUpperCase()}] ${action.title}: ${action.body}`);
    return { issues, nextState: mergedNextState, action, patchResult };
  }

  saveState(statePath, mergedNextState);
  return { issues, nextState: mergedNextState, action, patchResult };
}

const MONITOR_VALUE_FLAGS = new Set(["--relay", "--notify", "--log-file", "--data-dir", "--claude-dir"]);
const MONITOR_ALL_FLAGS = new Set([
  ...MONITOR_VALUE_FLAGS,
  "--status",
  "--dry-run",
  "--test-notify",
  "--no-auto-patch",
]);

// 判断 token 是否是已知命令行选项（防止分离式参数误吞下一个选项）。
function isOptionToken(token) {
  if (typeof token !== "string") return false;
  if (MONITOR_ALL_FLAGS.has(token)) return true;
  return token.startsWith("--") && token.length > 2;
}

// 预读命令行中最后一个有效的 --log-file 参数，跳过其他带值选项。
function peekLogFileFromArgv(argv) {
  let lastLogFile = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--log-file") {
      if (i + 1 < argv.length && !isOptionToken(argv[i + 1])) {
        const val = argv[i + 1].trim();
        if (val) lastLogFile = val;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--log-file=")) {
      const val = arg.slice("--log-file=".length).trim();
      if (val && !isOptionToken(val)) lastLogFile = val;
      continue;
    }
    if (MONITOR_VALUE_FLAGS.has(arg)) {
      if (i + 1 < argv.length) {
        i += 1;
      }
    }
  }
  return lastLogFile;
}

// 解析直调健康监控脚本的命令行参数。
function parseMonitorCliArgs(argv) {
  const opts = {
    status: false,
    dryRun: false,
    testNotify: false,
    noAutoPatch: false,
    relayArgs: [],
    hasRelayFlag: false,
    notifyMode: null,
    logFile: null,
    dataDir: null,
    claudeDir: null,
  };

  const readSeparatedValue = (flag, nextIndex) => {
    if (nextIndex >= argv.length || isOptionToken(argv[nextIndex])) {
      throw new Error(`${flag} 缺少参数值`);
    }
    return argv[nextIndex];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--status") opts.status = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--test-notify") opts.testNotify = true;
    else if (arg === "--no-auto-patch") opts.noAutoPatch = true;
    else if (arg === "--relay") {
      opts.hasRelayFlag = true;
      opts.relayArgs.push(readSeparatedValue("--relay", ++i));
    } else if (arg.startsWith("--relay=")) {
      opts.hasRelayFlag = true;
      opts.relayArgs.push(arg.slice("--relay=".length));
    } else if (arg === "--notify") {
      opts.notifyMode = readSeparatedValue("--notify", ++i).trim();
    } else if (arg.startsWith("--notify=")) {
      opts.notifyMode = arg.slice("--notify=".length).trim();
    } else if (arg === "--log-file") {
      const val = readSeparatedValue("--log-file", ++i).trim();
      if (!val) throw new Error("--log-file 不能为空");
      opts.logFile = val;
    } else if (arg.startsWith("--log-file=")) {
      const val = arg.slice("--log-file=".length).trim();
      if (!val) throw new Error("--log-file 不能为空");
      opts.logFile = val;
    } else if (arg === "--data-dir") {
      const val = readSeparatedValue("--data-dir", ++i).trim();
      if (!val) throw new Error("--data-dir 不能为空");
      opts.dataDir = val;
    } else if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (!val) throw new Error("--data-dir 不能为空");
      opts.dataDir = val;
    } else if (arg === "--claude-dir") {
      const val = readSeparatedValue("--claude-dir", ++i).trim();
      if (!val) throw new Error("--claude-dir 不能为空");
      opts.claudeDir = val;
    } else if (arg.startsWith("--claude-dir=")) {
      const val = arg.slice("--claude-dir=".length).trim();
      if (!val) throw new Error("--claude-dir 不能为空");
      opts.claudeDir = val;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  if (opts.notifyMode !== null && opts.notifyMode !== "auto" && opts.notifyMode !== "none") {
    throw new Error(`--notify 仅支持 auto 或 none，收到: ${opts.notifyMode}`);
  }
  return opts;
}

async function main() {
  const cli = parseMonitorCliArgs(process.argv.slice(2));
  const envDataDir = String(process.env.CLAUDE_MEM_DATA_DIR ?? "").trim();
  const envClaudeDir = String(process.env.CLAUDE_CONFIG_DIR ?? "").trim();
  const envNotify = String(process.env.CLAUDE_MEM_NOTIFY ?? "").trim();
  if (!cli.notifyMode && envNotify && envNotify !== "auto" && envNotify !== "none") {
    throw new Error(`CLAUDE_MEM_NOTIFY 仅支持 auto 或 none，收到: ${envNotify}`);
  }

  const dataDir = path.resolve(cli.dataDir || envDataDir || DEFAULT_DATA_DIR);
  const claudeDir = path.resolve(cli.claudeDir || envClaudeDir || path.join(os.homedir(), ".claude"));
  const logFile = cli.logFile ? path.resolve(cli.logFile) : null;
  const notifyMode = cli.notifyMode || envNotify || "auto";
  const statePath = path.join(dataDir, "state", "health-monitor-state.json");

  if (cli.testNotify) {
    const res = sendNotification(
      {
        title: "claude-mem 预警测试通知",
        subtitle: "系统通知通道正常",
        body: "如果看到这条弹窗，说明 API 异常和恢复预警都能正常送达。",
        sound: "Glass",
      },
      {
        notifyMode,
        strict: notifyMode !== "none",
        openPath: logFile || path.join(dataDir, "logs", "health-monitor.log"),
        group: "com.claude-mem.health-monitor.test",
      },
    );
    console.log(JSON.stringify({ ok: true, tested: true, ...res }));
    return;
  }

  const relayPolicy = parseRelayPolicy(
    cli.hasRelayFlag ? cli.relayArgs : undefined,
    { explicit: cli.hasRelayFlag, envValue: process.env.CLAUDE_MEM_RELAY_ORIGINS },
  );

  if (cli.status || cli.dryRun) {
    const prevState = readJsonSafe(statePath);
    const patchControl = readAutoPatchControl(dataDir);
    const [snapshot, patchStatus] = await Promise.all([
      collectSnapshot(dataDir),
      reconcileWorkerPatches({
        dataDir,
        claudeDir,
        relayPolicy,
        dryRun: true,
        ignoreCache: true,
      }),
    ]);
    const { issues, nextState, action } = evaluateHealth(snapshot, prevState);
    const autoPatchFlag = !cli.noAutoPatch && process.env.CLAUDE_MEM_AUTO_PATCH !== "false";
    console.log(JSON.stringify({
      checkedAt: new Date(snapshot.nowMs).toISOString(),
      provider: snapshot.configuredProvider,
      model: snapshot.configuredModel,
      workerOk: snapshot.workerHealth.ok,
      endpointProbe: snapshot.endpointProbe,
      recentLogErrorCount: snapshot.recentLogErrors.count,
      queueDepth: snapshot.processingStatus?.queueDepth ?? null,
      workerPatch: {
        autoPatchEnabled: autoPatchFlag && !patchControl.paused,
        autoPatchPaused: patchControl.paused,
        autoPatchPauseReason: patchControl.reason,
        policyFingerprint: relayPolicy.fingerprint,
        relayOrigins: [...relayPolicy.origins],
        activeDaemonPath: patchStatus.activeDaemonPath,
        targets: patchStatus.targets.map((t) => ({
          path: t.path,
          status: t.status,
          isActiveDaemon: t.isActiveDaemon,
          reason: t.reason,
        })),
      },
      issues,
      plannedAction: action,
      state: nextState,
    }, null, 2));
    return;
  }

  await runMonitorOnce({
    dataDir,
    claudeDir,
    statePath,
    relayPolicy,
    notifyMode,
    logFile,
    enableAutoPatch: cli.noAutoPatch ? false : undefined,
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    const line = `[${new Date().toISOString()}] [ERROR] ${formatErrorMessage(err)}`;
    const logFile = peekLogFileFromArgv(process.argv.slice(2));
    if (logFile) {
      rotateLogIfNeeded(logFile);
      writeLogLineWithFallback(logFile, line);
    } else {
      console.error(line);
    }
    process.exitCode = 1;
  });
}
