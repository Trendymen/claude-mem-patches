#!/usr/bin/env node
/**
 * 为 claude-mem 注入本机 Relay 缓存粘性键。
 * 升级后通过结构锚点识别代码变化，安全重打补丁或拒绝修改。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  atomicReplaceFile,
  buildSubprocessEnv,
  getProcessCommandLine,
  isMainModule,
  isPidAlive,
  normalizePathKey,
  parseDaemonCommandLine,
  resolveBunBinary,
  resolveCanonicalPath,
  writeJsonAtomic,
} from "./lib/platform.mjs";
import { DEFAULT_RELAY_POLICY, parseRelayPolicy } from "./lib/relay-policy.mjs";

export { parseDaemonCommandLine, resolveBunBinary };

export const PATCH_VERSION = "v3";
export const PATCH_ENGINE_REV = 5;
export const PATCH_MARKER = `/*cmem-relay-cache-key-${PATCH_VERSION}*/`;
const PATCH_MARKER_PREFIX = "/*cmem-relay-cache-key-";
const CURRENT_PATCH_VERSION_NUM = Number.parseInt(PATCH_VERSION.slice(1), 10);
const ANY_PATCH_MARKER_RE = /\/\*cmem-relay-cache-key-(v\d+)(?::cfg-([a-f0-9]{8}))?\*\//g;
const SESSION_KEY_RE_LITERAL = "/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/";
const DEFAULT_RESTART_COOLDOWN_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 2 * 60 * 1000;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "do",
  "else",
]);

// 计算文本的 SHA-256 十六进制摘要。
export function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// 判断当前 "/" 是否位于可开启正则字面量的语法位置，排除 ++/-- 和成员访问。
function canStartRegex(code, slashIndex) {
  let i = slashIndex - 1;
  while (i >= 0 && /\s/.test(code[i])) i -= 1;
  if (i < 0) return true;
  const ch = code[i];
  if (ch === "+" || ch === "-") {
    if (i > 0 && code[i - 1] === ch) return false;
    return true;
  }
  if ("(,={[!&|?:;~*%^<>".includes(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) start -= 1;
    let prevNonWs = start - 1;
    while (prevNonWs >= 0 && /\s/.test(code[prevNonWs])) prevNonWs -= 1;
    if (prevNonWs >= 0 && code[prevNonWs] === ".") return false;
    const word = code.slice(start, i + 1);
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

// 跳过模板字符串的字面量段落，返回停下时的下标和是否遇到 ${ 插值。
function scanTemplateSegment(code, startIndex, limit) {
  let i = startIndex;
  while (i < limit) {
    if (code[i] === "\\") {
      i += 2;
      continue;
    }
    if (code[i] === "`") {
      return { nextIndex: i + 1, enteredExpr: false };
    }
    if (code[i] === "$" && code[i + 1] === "{") {
      return { nextIndex: i + 2, enteredExpr: true };
    }
    i += 1;
  }
  return { nextIndex: limit, enteredExpr: false };
}

// 尝试跳过当前位置的注释、字符串、模板字面量或正则字面量。
function skipJsTriviaOrLiteral(code, i, limit, templateBraceDepths) {
  const ch = code[i];
  const next = code[i + 1];

  if (ch === "/" && next === "/") {
    let j = i + 2;
    while (j < limit && code[j] !== "\n") j += 1;
    return j;
  }

  if (ch === "/" && next === "*") {
    let j = i + 2;
    while (j < limit && !(code[j] === "*" && code[j + 1] === "/")) j += 1;
    return Math.min(limit, j + 2);
  }

  if (ch === "'" || ch === '"') {
    const quote = ch;
    let j = i + 1;
    while (j < limit) {
      if (code[j] === "\\") {
        j += 2;
        continue;
      }
      if (code[j] === quote) return j + 1;
      j += 1;
    }
    return limit;
  }

  if (ch === "`") {
    const seg = scanTemplateSegment(code, i + 1, limit);
    if (seg.enteredExpr) templateBraceDepths.push(0);
    return seg.nextIndex;
  }

  if (ch === "/" && canStartRegex(code, i)) {
    let j = i + 1;
    let inClass = false;
    while (j < limit) {
      if (code[j] === "\\") {
        j += 2;
        continue;
      }
      if (code[j] === "[") {
        inClass = true;
        j += 1;
        continue;
      }
      if (code[j] === "]") {
        inClass = false;
        j += 1;
        continue;
      }
      if (code[j] === "/" && !inClass) {
        j += 1;
        while (j < limit && /[A-Za-z]/.test(code[j])) j += 1;
        return j;
      }
      if (code[j] === "\n") return j;
      j += 1;
    }
    return limit;
  }

  return -1;
}

// 在 JS 源码中查找与开括号配对的闭括号位置，跳过字符串、注释和正则。
export function findMatchingDelimiter(code, openIndex, openChar, closeChar) {
  if (code[openIndex] !== openChar) return -1;
  let depth = 1;
  const templateBraceDepths = [];
  let i = openIndex + 1;
  const len = code.length;

  while (i < len) {
    const skipped = skipJsTriviaOrLiteral(code, i, len, templateBraceDepths);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = code[i];
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      } else if (ch === "}") {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top === 0) {
          templateBraceDepths.pop();
          const seg = scanTemplateSegment(code, i + 1, len);
          if (seg.enteredExpr) templateBraceDepths.push(0);
          i = seg.nextIndex;
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
    }

    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }

  return -1;
}

// 按顶层逗号拆分函数实参，正确跳过注释、字符串、模板插值和正则。
export function splitTopLevelArguments(code, openParenIndex, closeParenIndex) {
  const args = [];
  const templateBraceDepths = [];
  let start = openParenIndex + 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let i = start;

  while (i < closeParenIndex) {
    const skipped = skipJsTriviaOrLiteral(code, i, closeParenIndex, templateBraceDepths);
    if (skipped !== -1) {
      i = skipped;
      continue;
    }

    const ch = code[i];
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
        i += 1;
        continue;
      }
      if (ch === "}") {
        const top = templateBraceDepths[templateBraceDepths.length - 1];
        if (top === 0) {
          templateBraceDepths.pop();
          const seg = scanTemplateSegment(code, i + 1, closeParenIndex);
          if (seg.enteredExpr) templateBraceDepths.push(0);
          i = seg.nextIndex;
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
        i += 1;
        continue;
      }
    }

    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (
      ch === ","
      && templateBraceDepths.length === 0
      && parenDepth === 0
      && braceDepth === 0
      && bracketDepth === 0
    ) {
      args.push({ start, end: i, text: code.slice(start, i) });
      start = i + 1;
    }
    i += 1;
  }

  if (start < closeParenIndex || args.length > 0) {
    args.push({ start, end: closeParenIndex, text: code.slice(start, closeParenIndex) });
  }
  return args;
}

// 定位 worker-service.cjs 中 OpenAICompatProvider 类体的精确范围。
export function locateOpenAICompatClass(code) {
  const providerMatches = [...code.matchAll(/providerName\s*=\s*["']OpenAI-compatible["']/g)];
  if (providerMatches.length !== 1) {
    return {
      ok: false,
      reason: `providerName="OpenAI-compatible" 命中 ${providerMatches.length} 次（预期 1 次）`,
    };
  }

  const markerIdx = providerMatches[0].index;
  const searchStart = Math.max(0, markerIdx - 200);
  const before = code.slice(searchStart, markerIdx);
  const classMatches = [...before.matchAll(/\bclass\b[^{;]*\{/g)];
  if (classMatches.length === 0) {
    return { ok: false, reason: "未找到 OpenAI-compatible 所属的 class 定义" };
  }

  const lastClass = classMatches[classMatches.length - 1];
  const openBraceIdx = searchStart + lastClass.index + lastClass[0].length - 1;
  const between = code.slice(openBraceIdx + 1, markerIdx);
  if (between.includes("}")) {
    return { ok: false, reason: "OpenAI-compatible 类体起始边界异常" };
  }

  const closeBraceIdx = findMatchingDelimiter(code, openBraceIdx, "{", "}");
  if (closeBraceIdx === -1) {
    return { ok: false, reason: "无法匹配 OpenAI-compatible 类体结束括号" };
  }

  return { ok: true, start: openBraceIdx, end: closeBraceIdx };
}

// 用 V8 vm.Script 校验整份 JS 代码语法是否合法。
export function verifyJavaScriptSyntax(code, filename = "worker-service.cjs") {
  const stripped = code.startsWith("#!") ? code.replace(/^#![^\r\n]*/, "") : code;
  try {
    new vm.Script(stripped, { filename });
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// 转义正则中的特殊字符。
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 在类体范围内定位唯一的 async 方法定义及其参数与方法体边界。
function locateAsyncMethodBody(code, classRange, methodName) {
  const classBody = code.slice(classRange.start, classRange.end + 1);
  const re = new RegExp(`\\basync\\s+${escapeRegex(methodName)}\\s*\\(`, "g");
  const matches = [...classBody.matchAll(re)];
  if (matches.length !== 1) {
    return { ok: false, reason: `async ${methodName} 定义命中 ${matches.length} 次（预期 1 次）` };
  }

  const openParenAbs = classRange.start + matches[0].index + matches[0][0].length - 1;
  const closeParenAbs = findMatchingDelimiter(code, openParenAbs, "(", ")");
  if (closeParenAbs === -1) {
    return { ok: false, reason: `无法定位 ${methodName} 参数结尾` };
  }

  let openBraceAbs = closeParenAbs + 1;
  while (openBraceAbs < classRange.end && /\s/.test(code[openBraceAbs])) openBraceAbs += 1;
  if (code[openBraceAbs] !== "{") {
    return { ok: false, reason: `${methodName} 方法体起始异常` };
  }
  const closeBraceAbs = findMatchingDelimiter(code, openBraceAbs, "{", "}");
  if (closeBraceAbs === -1) {
    return { ok: false, reason: `无法定位 ${methodName} 方法体结尾` };
  }

  return {
    ok: true,
    openParenAbs,
    closeParenAbs,
    openBraceAbs,
    closeBraceAbs,
    body: code.slice(openBraceAbs, closeBraceAbs + 1),
  };
}

// 检查方法体内至少一次 this.requestChatCompletion(...) 调用把指定变量作为独立实参传入。
function hasRequestChatCompletionArg(code, methodLoc, argName) {
  const calls = [...methodLoc.body.matchAll(/\bthis\.requestChatCompletion\s*\(/g)];
  for (const call of calls) {
    const openAbs = methodLoc.openBraceAbs + call.index + call[0].length - 1;
    const closeAbs = findMatchingDelimiter(code, openAbs, "(", ")");
    if (closeAbs === -1) continue;
    const args = splitTopLevelArguments(code, openAbs, closeAbs);
    if (args.some((arg) => arg.text.trim() === argName)) return true;
  }
  return false;
}

// 检查同文件内的辅助函数定义是否已自带 prompt_cache_key。
function helperFunctionHasCacheKey(code, helperVar) {
  const re = new RegExp(`\\bfunction\\s+${escapeRegex(helperVar)}\\s*\\(`, "g");
  for (const match of code.matchAll(re)) {
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingDelimiter(code, openParen, "(", ")");
    if (closeParen === -1) continue;
    let openBrace = closeParen + 1;
    while (openBrace < code.length && /\s/.test(code[openBrace])) openBrace += 1;
    if (code[openBrace] !== "{") continue;
    const closeBrace = findMatchingDelimiter(code, openBrace, "{", "}");
    if (closeBrace === -1) continue;
    if (/\bprompt_cache_key\b/.test(code.slice(openBrace, closeBrace + 1))) return true;
  }
  return false;
}

// 判断对象字面量闭括号前是否已有尾部逗号或为空对象。
function needsLeadingComma(objectTextInsideBraces) {
  const trimmed = objectTextInsideBraces.trimEnd();
  if (!trimmed) return false;
  return !trimmed.endsWith(",");
}

/**
 * 分析源码并生成带缓存粘性键的新代码。
 * 任何结构锚点漂移、残缺标记或语法异常都会拒绝改动。
 * @param {string} code worker-service.cjs 原始源码。
 * @param {object} [relayPolicy] Relay 匹配策略，默认与线上 v3 字节一致。
 * @returns {{status: string, changed: boolean, code: string, reason: string, legacyVersion?: string, currentFingerprint?: string, expectedFingerprint?: string, details?: object}}
 */
export function applyCacheKeyPatch(code, relayPolicy = DEFAULT_RELAY_POLICY) {
  if (typeof code !== "string" || code.length === 0) {
    return { status: "incompatible", changed: false, code: "", reason: "源码为空" };
  }

  const policy = relayPolicy ?? DEFAULT_RELAY_POLICY;
  const targetMarker = policy.marker;
  const targetFingerprint = policy.fingerprint;
  const targetRegexLiteral = policy.urlRegexLiteral;

  const classRange = locateOpenAICompatClass(code);
  if (!classRange.ok) {
    return { status: "incompatible", changed: false, code, reason: classRange.reason };
  }

  const classBody = code.slice(classRange.start, classRange.end + 1);

  // 先识别所有版本的自家补丁标记，同时拦截畸形标记前缀和未来高版本标记。
  const prefixCount = code.split(PATCH_MARKER_PREFIX).length - 1;
  const anyMarkers = [...code.matchAll(ANY_PATCH_MARKER_RE)];
  if (prefixCount > 0 && anyMarkers.length !== prefixCount) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: "检测到畸形或损坏的补丁标记前缀，拒绝自动修改",
    };
  }
  if (anyMarkers.length > 0) {
    const versions = [...new Set(anyMarkers.map((m) => m[1]))];
    if (versions.length === 1 && versions[0] === PATCH_VERSION && anyMarkers.length === 1) {
      const matchedText = anyMarkers[0][0];
      const currentFingerprint = anyMarkers[0][2] || "default";
      const hasMarkerInClass = classBody.includes(matchedText);
      const hasSessionHeaders = classBody.includes('"session_id"')
        && classBody.includes('"session-id"')
        && classBody.includes('"thread-id"');
      const hasCacheKey = classBody.includes("prompt_cache_key");
      if (!hasMarkerInClass || !hasSessionHeaders || !hasCacheKey) {
        return {
          status: "incompatible",
          changed: false,
          code,
          reason: "检测到异常或残缺的补丁标记，拒绝自动修改",
        };
      }
      const syntax = verifyJavaScriptSyntax(code);
      if (!syntax.ok) {
        return {
          status: "incompatible",
          changed: false,
          code,
          reason: `已存在补丁标记但语法校验失败: ${syntax.error}`,
        };
      }
      if (currentFingerprint === targetFingerprint) {
        return { status: "already_patched", changed: false, code, reason: `补丁 ${PATCH_VERSION} 已生效` };
      }
      return {
        status: "policy_changed",
        changed: false,
        code,
        currentFingerprint,
        expectedFingerprint: targetFingerprint,
        reason: `检测到 Relay 策略变更（${currentFingerprint} -> ${targetFingerprint}），需从原版备份重新应用`,
      };
    }

    if (versions.length === 1 && anyMarkers.length === 1 && classBody.includes(anyMarkers[0][0])) {
      const verNum = Number.parseInt(versions[0].slice(1), 10);
      if (Number.isInteger(verNum) && verNum < CURRENT_PATCH_VERSION_NUM) {
        return {
          status: "legacy_patched",
          changed: false,
          code,
          legacyVersion: versions[0],
          reason: `检测到旧版补丁 ${versions[0]}，需从原版备份升级到 ${PATCH_VERSION}`,
        };
      }
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: `检测到高于当前工具的补丁版本 ${versions[0]}（当前支持 ${PATCH_VERSION}），拒绝降级修改`,
      };
    }

    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `检测到异常或混杂的补丁标记（${versions.join(",")}），拒绝自动修改`,
    };
  }

  // 1. 定位 async query(...) 方法体，获取配置实参名和 this.queryChatCompletions(...) 调用。
  const queryLoc = locateAsyncMethodBody(code, classRange, "query");
  if (!queryLoc.ok) {
    return { status: "incompatible", changed: false, code, reason: queryLoc.reason };
  }
  const { openBraceAbs: queryOpenBraceAbs, body: queryBody } = queryLoc;

  const queryCfgMatches = [
    ...queryBody.matchAll(/\bif\s*\(\s*!\s*([A-Za-z_$][\w$]*)\.apiUrl\s*\|\|\s*!\s*\1\.model\s*\)\s*throw\s+this\.missingApiKeyError\s*\(\s*\)/g),
  ];
  if (queryCfgMatches.length !== 1) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `query 内 apiUrl/model 校验锚点命中 ${queryCfgMatches.length} 次（预期 1 次）`,
    };
  }
  const queryConfigVar = queryCfgMatches[0][1];

  const callMatches = [...queryBody.matchAll(/\bthis\.queryChatCompletions\s*\(/g)];
  if (callMatches.length !== 1) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `this.queryChatCompletions 调用命中 ${callMatches.length} 次（预期 1 次）`,
    };
  }

  const callOpenParenAbs = queryOpenBraceAbs + callMatches[0].index + callMatches[0][0].length - 1;
  const callCloseParenAbs = findMatchingDelimiter(code, callOpenParenAbs, "(", ")");
  if (callCloseParenAbs === -1) {
    return { status: "incompatible", changed: false, code, reason: "无法定位 queryChatCompletions 参数结尾" };
  }

  const callArgs = splitTopLevelArguments(code, callOpenParenAbs, callCloseParenAbs);
  if (callArgs.length < 2) {
    return { status: "incompatible", changed: false, code, reason: "queryChatCompletions 参数列表过短" };
  }

  const lastArg = callArgs[callArgs.length - 1];
  const hasDirectQueryConfig = callArgs.some((arg) => arg.text.trim() === queryConfigVar);
  const sessionOnlyMatch = /^(\s*)([A-Za-z_$][\w$]*)\?\.sessionId(\s*)$/.exec(lastArg.text);
  const alreadyGenerationMatch = /\bgenerationId\b/.test(lastArg.text);
  const plainIdentTailMatch = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(lastArg.text);

  let callPatch = null;
  let sessionSource = "query";
  let sessionConfigVar = queryConfigVar;

  if (hasDirectQueryConfig && sessionOnlyMatch) {
    const [, leadWs, ctxVar, trailWs] = sessionOnlyMatch;
    // 仅命中 Relay 且无预设 sessionHeader 时切到 generationId，外部端点与已有预设保持原值。
    const guardedExpr = `((!${queryConfigVar}?.preset?.sessionHeader&&${targetRegexLiteral}.test(${queryConfigVar}?.apiUrl||""))?(${ctxVar}?.generationId||${ctxVar}?.sessionId):${ctxVar}?.sessionId)`;
    callPatch = {
      start: lastArg.start,
      end: lastArg.end,
      replacement: `${leadWs}${guardedExpr}${trailWs}`,
    };
  } else if (hasDirectQueryConfig && alreadyGenerationMatch) {
    callPatch = null;
  } else if (plainIdentTailMatch) {
    // v17.13+：query 经 failover 传入候选配置与完整 label，粘性键在 queryChatCompletions 内解析。
    const qccLoc = locateAsyncMethodBody(code, classRange, "queryChatCompletions");
    if (!qccLoc.ok) {
      return { status: "incompatible", changed: false, code, reason: qccLoc.reason };
    }

    const qccParams = splitTopLevelArguments(code, qccLoc.openParenAbs, qccLoc.closeParenAbs)
      .map((arg) => arg.text.trim().replace(/\s*=[\s\S]*$/, "").trim());
    const qccLastParam = qccParams[qccParams.length - 1] || "";
    if (!/^[A-Za-z_$][\w$]*$/.test(qccLastParam)) {
      return { status: "incompatible", changed: false, code, reason: "无法识别 queryChatCompletions 的 label 尾参名" };
    }

    const qccCfgVars = [...new Set([...qccLoc.body.matchAll(/\b([A-Za-z_$][\w$]*)\.preset\.label\b/g)].map((m) => m[1]))]
      .filter((name) => qccParams.includes(name));
    if (qccCfgVars.length !== 1) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: `queryChatCompletions 内 preset.label 配置变量命中 ${qccCfgVars.length} 个（预期 1 个）`,
      };
    }
    const qccConfigVar = qccCfgVars[0];

    const sessionAssignRe = new RegExp(
      `\\b([A-Za-z_$][\\w$]*)\\s*(?<![=!<>])=(?!=)\\s*(${escapeRegex(qccLastParam)}\\?\\.sessionId)(?=\\s*(?:,|;|\\r|\\n|$))`,
      "g",
    );
    const sessionAssignMatches = [...qccLoc.body.matchAll(sessionAssignRe)];
    const hasGenInQcc = new RegExp(`\\b${escapeRegex(qccLastParam)}\\?\\.generationId\\b`).test(qccLoc.body);

    if (sessionAssignMatches.length === 1) {
      const match = sessionAssignMatches[0];
      const [fullText, localKeyVar, rhsExpr] = match;
      if (!hasRequestChatCompletionArg(code, qccLoc, localKeyVar)) {
        return {
          status: "incompatible",
          changed: false,
          code,
          reason: `queryChatCompletions 中 ${localKeyVar} 未传入 requestChatCompletion`,
        };
      }
      const rhsOffset = fullText.lastIndexOf(rhsExpr);
      const exprStartAbs = qccLoc.openBraceAbs + match.index + rhsOffset;
      const exprEndAbs = exprStartAbs + rhsExpr.length;
      const guardedExpr = `((!${qccConfigVar}?.preset?.sessionHeader&&${targetRegexLiteral}.test(${qccConfigVar}?.apiUrl||""))?(${qccLastParam}?.generationId||${qccLastParam}?.sessionId):${qccLastParam}?.sessionId)`;
      callPatch = {
        start: exprStartAbs,
        end: exprEndAbs,
        replacement: guardedExpr,
      };
      sessionSource = "queryChatCompletions";
      sessionConfigVar = qccConfigVar;
    } else if (sessionAssignMatches.length === 0 && hasGenInQcc) {
      callPatch = null;
      sessionSource = "queryChatCompletions";
      sessionConfigVar = qccConfigVar;
    } else {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: `queryChatCompletions 内 ${qccLastParam}?.sessionId 赋值锚点命中 ${sessionAssignMatches.length} 次（预期 1 次）`,
      };
    }
  } else if (!hasDirectQueryConfig) {
    return { status: "incompatible", changed: false, code, reason: "queryChatCompletions 参数列表与配置变量不匹配" };
  } else {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `queryChatCompletions 尾参结构变化: ${lastArg.text.trim().slice(0, 40)}`,
    };
  }

  // 2. 定位 async requestChatCompletion(...) 方法并动态解析混淆变量名。
  const reqLoc = locateAsyncMethodBody(code, classRange, "requestChatCompletion");
  if (!reqLoc.ok) {
    return { status: "incompatible", changed: false, code, reason: reqLoc.reason };
  }
  const { openBraceAbs: reqOpenBraceAbs, body: methodBody } = reqLoc;

  const sessionHeaderDeclMatches = [...methodBody.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\.preset\.sessionHeader\b/g)];
  if (sessionHeaderDeclMatches.length !== 1) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `preset.sessionHeader 绑定命中 ${sessionHeaderDeclMatches.length} 次（预期 1 次）`,
    };
  }
  const [, sessionHeaderVar, configVar] = sessionHeaderDeclMatches[0];

  const headersKeyMatches = [...methodBody.matchAll(/\bheaders\s*:\s*\{/g)];
  if (headersKeyMatches.length !== 1) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `requestChatCompletion 内 headers 对象命中 ${headersKeyMatches.length} 次（预期 1 次）`,
    };
  }
  const headersOpenAbs = reqOpenBraceAbs + headersKeyMatches[0].index + headersKeyMatches[0][0].length - 1;
  const headersCloseAbs = findMatchingDelimiter(code, headersOpenAbs, "{", "}");
  if (headersCloseAbs === -1) {
    return { status: "incompatible", changed: false, code, reason: "无法定位 headers 对象结尾" };
  }
  const headersInner = code.slice(headersOpenAbs + 1, headersCloseAbs);

  if (!/["']Content-Type["']\s*:\s*["']application\/json["']/.test(headersInner)
    || !/["']x-client-request-id["']\s*:/.test(headersInner)) {
    return { status: "incompatible", changed: false, code, reason: "headers 缺少 Content-Type 或 x-client-request-id 锚点" };
  }

  const hdrSpreadRe = new RegExp(
    `\\.\\.\\.${escapeRegex(sessionHeaderVar)}\\s*&&\\s*([A-Za-z_$][\\w$]*)\\s*\\?\\s*\\{\\s*\\[${escapeRegex(sessionHeaderVar)}\\]\\s*:\\s*\\1\\s*\\}\\s*:\\s*\\{\\s*\\}`,
    "g",
  );
  const hdrSpreadMatches = [...headersInner.matchAll(hdrSpreadRe)];
  if (hdrSpreadMatches.length !== 1) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `headers 内动态 sessionHeader 展开命中 ${hdrSpreadMatches.length} 次（预期 1 次）`,
    };
  }
  const sessionKeyVar = hdrSpreadMatches[0][1];

  const relayCondition = `!${sessionHeaderVar}&&typeof ${sessionKeyVar}==="string"&&${SESSION_KEY_RE_LITERAL}.test(${sessionKeyVar})&&${targetRegexLiteral}.test(${configVar}.apiUrl||"")`;
  const headerComma = needsLeadingComma(headersInner) ? "," : "";
  const headerInsert = `${headerComma}...${targetMarker}${relayCondition}?{"session_id":${sessionKeyVar},"session-id":${sessionKeyVar},"thread-id":${sessionKeyVar}}:{}`;

  // 严格校验 model 字段边界，拒绝 model: e.model.trim() 等复合表达式被截断。
  const modelPropRe = new RegExp(`\\bmodel\\s*:\\s*${escapeRegex(configVar)}\\.model(?=\\s*(?:,|\\}|$))`, "g");
  const apiUrlPropRe = new RegExp(`\\bapiUrl\\s*:\\s*${escapeRegex(configVar)}\\.apiUrl(?=\\s*(?:,|\\}|$))`, "g");

  let bodyEdit = null;
  let bodyMode = "inline";

  const bodyKeyMatches = [...methodBody.matchAll(/\bbody\s*:\s*\{/g)];
  if (bodyKeyMatches.length === 1) {
    const bodyOpenAbs = reqOpenBraceAbs + bodyKeyMatches[0].index + bodyKeyMatches[0][0].length - 1;
    const bodyCloseAbs = findMatchingDelimiter(code, bodyOpenAbs, "{", "}");
    if (bodyCloseAbs === -1) {
      return { status: "incompatible", changed: false, code, reason: "无法定位 body 对象结尾" };
    }
    const bodyInner = code.slice(bodyOpenAbs + 1, bodyCloseAbs);

    // 若上游自身已写入 prompt_cache_key，直接跳过并提醒人工核对。
    if (/\bprompt_cache_key\b/.test(bodyInner)) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: "上游已自带 prompt_cache_key，已自动跳过，请人工核对是否还需要本地补丁",
      };
    }

    const modelPropMatches = [...bodyInner.matchAll(modelPropRe)];
    if (modelPropMatches.length !== 1 || !/\bmessages\s*:/.test(bodyInner)) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: "body 缺少唯一的简单 model:<cfg>.model 或 messages 字段锚点",
      };
    }

    const bodyComma = needsLeadingComma(bodyInner) ? "," : "";
    bodyEdit = {
      start: bodyCloseAbs,
      end: bodyCloseAbs,
      replacement: `${bodyComma}...${relayCondition}?{prompt_cache_key:${sessionKeyVar}}:{}`,
    };
  } else if (bodyKeyMatches.length === 0) {
    // v17.13+：body 由闭包构建器 y=(A,T)=>buildBody({model:e.model,messages:n,apiUrl:e.apiUrl,...}) 生成。
    const builderRe = /\b([A-Za-z_$][\w$]*)\s*(?<![=!<>])=(?!=)\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*([A-Za-z_$][\w$]*)\s*\(\s*\{/g;
    const validBuilders = [];
    for (const bm of methodBody.matchAll(builderRe)) {
      const argOpenAbs = reqOpenBraceAbs + bm.index + bm[0].length - 1;
      const argCloseAbs = findMatchingDelimiter(code, argOpenAbs, "{", "}");
      if (argCloseAbs === -1) continue;
      const argInner = code.slice(argOpenAbs + 1, argCloseAbs);
      if (/\bprompt_cache_key\b/.test(argInner)) {
        return {
          status: "incompatible",
          changed: false,
          code,
          reason: "上游已自带 prompt_cache_key，已自动跳过，请人工核对是否还需要本地补丁",
        };
      }
      if (
        [...argInner.matchAll(modelPropRe)].length === 1
        && [...argInner.matchAll(apiUrlPropRe)].length === 1
        && /\bmessages\s*:/.test(argInner)
      ) {
        validBuilders.push({ fnVar: bm[1], helperVar: bm[2] });
      }
    }
    if (validBuilders.length !== 1) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: `requestChatCompletion 内 body 构建器命中 ${validBuilders.length} 次（预期 1 次）`,
      };
    }

    const { fnVar, helperVar } = validBuilders[0];
    if (helperFunctionHasCacheKey(code, helperVar)) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: "上游已自带 prompt_cache_key，已自动跳过，请人工核对是否还需要本地补丁",
      };
    }

    const bodyCallRe = new RegExp(`\\bbody\\s*:\\s*(${escapeRegex(fnVar)}\\s*\\()`, "g");
    const bodyCallMatches = [...methodBody.matchAll(bodyCallRe)];
    if (bodyCallMatches.length !== 1) {
      return {
        status: "incompatible",
        changed: false,
        code,
        reason: `requestChatCompletion 内 body:${fnVar}(...) 调用命中 ${bodyCallMatches.length} 次（预期 1 次）`,
      };
    }

    const callMatch = bodyCallMatches[0];
    const callExprStartAbs = reqOpenBraceAbs + callMatch.index + callMatch[0].length - callMatch[1].length;
    const bodyCallOpenParenAbs = reqOpenBraceAbs + callMatch.index + callMatch[0].length - 1;
    const bodyCallCloseParenAbs = findMatchingDelimiter(code, bodyCallOpenParenAbs, "(", ")");
    if (bodyCallCloseParenAbs === -1) {
      return { status: "incompatible", changed: false, code, reason: "无法定位 body 构建器调用结尾" };
    }

    let afterCallIdx = bodyCallCloseParenAbs + 1;
    while (afterCallIdx < code.length && /\s/.test(code[afterCallIdx])) afterCallIdx += 1;
    if (code[afterCallIdx] !== "," && code[afterCallIdx] !== "}") {
      return { status: "incompatible", changed: false, code, reason: "body 构建器调用后存在复合表达式，拒绝自动修改" };
    }

    const origBodyExpr = code.slice(callExprStartAbs, bodyCallCloseParenAbs + 1);
    bodyEdit = {
      start: callExprStartAbs,
      end: bodyCallCloseParenAbs + 1,
      replacement: `{...${origBodyExpr},...${relayCondition}?{prompt_cache_key:${sessionKeyVar}}:{}}`,
    };
    bodyMode = "builder";
  } else {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `requestChatCompletion 内 body 对象命中 ${bodyKeyMatches.length} 次（预期 1 次）`,
    };
  }

  // 收集所有替换点并按起点倒序切片拼接，保证下标不串位且不受 $ 特殊替换语法影响。
  const edits = [
    { start: headersCloseAbs, end: headersCloseAbs, replacement: headerInsert },
    bodyEdit,
  ];
  if (callPatch) edits.push(callPatch);
  edits.sort((a, b) => b.start - a.start);

  let patched = code;
  for (const edit of edits) {
    patched = patched.slice(0, edit.start) + edit.replacement + patched.slice(edit.end);
  }

  const syntax = verifyJavaScriptSyntax(patched);
  if (!syntax.ok) {
    return {
      status: "incompatible",
      changed: false,
      code,
      reason: `生成补丁后语法校验失败: ${syntax.error}`,
    };
  }

  return {
    status: "patchable",
    changed: true,
    code: patched,
    reason: "锚点匹配完整且语法校验通过",
    details: {
      queryConfigVar,
      sessionConfigVar,
      sessionSource,
      bodyMode,
      configVar,
      sessionHeaderVar,
      sessionKeyVar,
      callPatched: Boolean(callPatch),
      hasGenerationIdInSource: code.includes("observerGenerationId"),
    },
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// 读取自动补丁暂停控制状态，供定时巡检判断是否跳过自动重打。
export function readAutoPatchControl(dataDir = path.join(os.homedir(), ".claude-mem")) {
  const controlPath = path.join(dataDir, "state", "auto-patch-control.json");
  const raw = readJsonSafe(controlPath);
  if (!raw || typeof raw !== "object") {
    return { paused: false, reason: null, updatedAt: null, controlPath };
  }
  return {
    paused: raw.paused === true,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    controlPath,
  };
}

// 写入自动补丁暂停控制状态。
export function writeAutoPatchControl(dataDir, { paused, reason = null, nowMs = Date.now(), platform = process.platform }) {
  const controlPath = path.join(dataDir, "state", "auto-patch-control.json");
  const payload = {
    paused: Boolean(paused),
    reason: reason ?? null,
    updatedAt: new Date(nowMs).toISOString(),
  };
  writeJsonAtomic(controlPath, payload, { platform });
  return { ...payload, controlPath };
}

// 获取进程级文件互斥锁，防止定时巡检与手动命令并发修改补丁和清单。
function acquirePatchLock(dataDir, nowMs = Date.now()) {
  const lockPath = path.join(dataDir, "state", "worker-patch.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(8).toString("hex");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: nowMs }) + "\n");
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略关闭异常。
        }
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // 忽略空锁清理异常。
        }
        throw writeErr;
      }
      fs.closeSync(fd);
      return { acquired: true, lockPath, token };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = readJsonSafe(lockPath);
      let isStale = false;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
        const holderDead = existing && Number.isInteger(existing.pid) && !isPidAlive(existing.pid);
        if (holderDead || ageMs > LOCK_STALE_MS) {
          isStale = true;
        }
      } catch {
        isStale = true;
      }
      if (!isStale) {
        return { acquired: false, lockPath, holderPid: existing?.pid ?? null };
      }
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // 清理竞态时进入下一轮判断。
      }
    }
  }
  return { acquired: false, lockPath, holderPid: null };
}

function releasePatchLock(lockPath, token) {
  if (!lockPath) return;
  try {
    if (token) {
      const current = readJsonSafe(lockPath);
      if (current && current.token && current.token !== token) {
        return;
      }
    }
    fs.rmSync(lockPath, { force: true });
  } catch {
    // 忽略锁文件清理失败。
  }
}

// 按 semver 降序比较目录版本号。
function compareSemverDesc(a, b) {
  const parse = (ver) => {
    const [main, pre] = ver.split("-", 2);
    const nums = main.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] || 0, minor: nums[1] || 0, patch: nums[2] || 0, isStable: pre ? 0 : 1 };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.isStable !== pb.isStable) return pb.isStable - pa.isStable;
  return b.localeCompare(a);
}

// 按平台路径键查找映射对象中的既有键名（兼容 Windows 大小写差异）。
function findObjectKeyByPath(obj, targetPath, platform) {
  if (!obj || typeof obj !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(obj, targetPath)) return targetPath;
  const wanted = normalizePathKey(targetPath, platform);
  if (!wanted) return null;
  for (const key of Object.keys(obj)) {
    if (normalizePathKey(key, platform) === wanted) return key;
  }
  return null;
}

// 自动发现本机所有生效的 worker-service.cjs 路径，并标记当前运行中的进程文件。
export function discoverWorkerTargets(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const dataDir = options.dataDir ?? path.join(homeDir, ".claude-mem");
  const claudeDir = options.claudeDir ?? path.join(homeDir, ".claude");
  const execFile = options.execFile ?? execFileSync;

  const byNormKey = new Map();
  const addTarget = (candidatePath, source) => {
    if (typeof candidatePath !== "string" || !candidatePath.trim()) return null;
    if (!fs.existsSync(candidatePath)) return null;
    let realPath;
    try {
      realPath = resolveCanonicalPath(candidatePath);
    } catch {
      return null;
    }
    const normKey = normalizePathKey(realPath, platform);
    if (!byNormKey.has(normKey)) {
      byNormKey.set(normKey, {
        path: candidatePath,
        realPath,
        sources: [],
        isActiveDaemon: false,
      });
    }
    const entry = byNormKey.get(normKey);
    if (!entry.sources.includes(source)) entry.sources.push(source);
    return entry;
  };

  // 1. 当前运行的 daemon 进程实际执行的 worker-service.cjs（防 PID 复用误认无关进程）。
  let activeDaemonPath = null;
  let activeBunPath = null;
  let runningPid = null;
  let workerPid = null;
  let pidProbeFailed = false;
  let pidAlive = false;

  const pidInfo = readJsonSafe(path.join(dataDir, "worker.pid"));
  const pid = Number.isInteger(options.runningPid) ? options.runningPid : pidInfo?.pid;
  if (Number.isSafeInteger(pid) && pid > 0) {
    workerPid = pid;
    pidAlive = isPidAlive(pid);
    const probe = getProcessCommandLine(pid, { platform, execFile });
    pidProbeFailed = probe.probeFailed;
    if (probe.ok && probe.commandLine) {
      const parsed = parseDaemonCommandLine(probe.commandLine);
      if (parsed.workerPath) {
        runningPid = pid;
        activeBunPath = parsed.bunPath;
        const entry = addTarget(parsed.workerPath, "active-daemon");
        if (entry) {
          entry.isActiveDaemon = true;
          activeDaemonPath = entry.realPath;
        }
      }
    }
  }

  // 2. installed_plugins.json 记录的安装路径。
  const installedPlugins = readJsonSafe(path.join(claudeDir, "plugins", "installed_plugins.json"));
  const pluginEntries = installedPlugins?.plugins?.["claude-mem@thedotmack"];
  if (Array.isArray(pluginEntries)) {
    for (const item of pluginEntries) {
      if (typeof item?.installPath === "string" && item.installPath) {
        addTarget(path.join(item.installPath, "scripts", "worker-service.cjs"), "installed-plugins");
      }
    }
  }

  // 3. cache 目录下所有未标记 .orphaned_at 的版本目录（按版本倒序）。
  const cacheRoot = path.join(claudeDir, "plugins", "cache", "thedotmack", "claude-mem");
  if (fs.existsSync(cacheRoot)) {
    try {
      const versions = fs.readdirSync(cacheRoot)
        .filter((name) => /^\d+/.test(name))
        .filter((name) => !fs.existsSync(path.join(cacheRoot, name, ".orphaned_at")))
        .sort(compareSemverDesc);
      for (const ver of versions) {
        addTarget(path.join(cacheRoot, ver, "scripts", "worker-service.cjs"), `plugin-cache:${ver}`);
      }
    } catch {
      // 忽略目录读取失败。
    }
  }

  // 4. marketplace 插件目录。
  addTarget(
    path.join(claudeDir, "plugins", "marketplaces", "thedotmack", "plugin", "scripts", "worker-service.cjs"),
    "marketplace",
  );

  return {
    targets: [...byNormKey.values()],
    activeDaemonPath,
    activeBunPath,
    runningPid,
    workerPid,
    pidProbeFailed,
    pidAlive,
  };
}

// 调用当前 Node 二进制对临时文件做语法检查。
function verifyFileWithNodeCheck(filePath, execFile = execFileSync) {
  execFile(process.execPath, ["--check", filePath], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
    windowsHide: true,
  });
}

function normalizeAbsoluteDir(rawPath, platform = process.platform) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return rawPath;
  if (platform === "win32" && /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+[\\/][^\\/]+)/.test(rawPath)) {
    return rawPath;
  }
  if (path.isAbsolute(rawPath)) {
    return rawPath;
  }
  return path.resolve(rawPath);
}

// 在写入补丁前备份未修改的原版文件，并校验已有备份完整性。
function ensureBackup(backupDir, origSha256, origContent, platform = process.platform) {
  const absBackupDir = normalizeAbsoluteDir(backupDir, platform);
  fs.mkdirSync(absBackupDir, { recursive: true, mode: 0o700 });
  const backupFileName = `${origSha256.slice(0, 16)}.worker-service.cjs.bak`;
  const backupPath = path.join(absBackupDir, backupFileName);
  if (fs.existsSync(backupPath)) {
    try {
      const existing = fs.readFileSync(backupPath, "utf8");
      if (sha256Text(existing) === origSha256) {
        return backupPath;
      }
    } catch {
      // 已有备份不可读时重写干净备份。
    }
  }
  const tmpBackup = `${backupPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpBackup, origContent, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    try {
      fs.rmSync(tmpBackup, { force: true });
    } catch {
      // 忽略临时文件清理失败。
    }
    throw err;
  }
  atomicReplaceFile(tmpBackup, backupPath, { platform });
  return backupPath;
}

// 读取补丁清单。
function readPatchManifest(backupDir) {
  const manifestPath = path.join(backupDir, "manifest.json");
  const manifest = readJsonSafe(manifestPath);
  if (!manifest || typeof manifest !== "object" || typeof manifest.entries !== "object" || manifest.entries === null) {
    return { version: 1, entries: {} };
  }
  return manifest;
}

// 写入补丁清单，保留规范路径键并清理 Windows 大小写重复项。
function recordPatchManifest(backupDir, record, platform = process.platform) {
  const manifestPath = path.join(backupDir, "manifest.json");
  const manifest = readPatchManifest(backupDir);
  const wantedNorm = normalizePathKey(record.targetPath, platform);
  for (const existingKey of Object.keys(manifest.entries)) {
    if (existingKey !== record.targetPath && normalizePathKey(existingKey, platform) === wantedNorm) {
      delete manifest.entries[existingKey];
    }
  }
  manifest.entries[record.targetPath] = record;
  writeJsonAtomic(manifestPath, manifest, { platform });
}

// 原子替换目标文件，替换前先对保留原后缀的临时文件跑 node --check。
function writePatchedFileAtomic(targetPath, patchedContent, mode, execFile = execFileSync, platform = process.platform) {
  const rawExt = path.extname(targetPath);
  const checkExt = rawExt || ".cjs";
  const stem = rawExt ? targetPath.slice(0, -rawExt.length) : targetPath;
  const tmpPath = `${stem}.patch-tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}${checkExt}`;
  try {
    fs.writeFileSync(tmpPath, patchedContent, { encoding: "utf8", mode });
    verifyFileWithNodeCheck(tmpPath, execFile);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略清理失败。
    }
    throw err;
  }
  atomicReplaceFile(tmpPath, targetPath, { platform });
}

/**
 * 重启 claude-mem Worker 守护进程并核验新 PID 与健康接口。
 * @param {object} [options] 路径与依赖覆盖项。
 * @returns {Promise<{ok: boolean, oldPid: number|null, newPid: number|null, version: string|null, error?: string}>}
 */
export async function restartWorkerDaemon(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const dataDir = options.dataDir ?? path.join(homeDir, ".claude-mem");
  const execFile = options.execFile ?? execFileSync;
  const fetchFn = options.fetch ?? fetch;
  const oldPid = Number.isInteger(options.oldPid) ? options.oldPid : null;
  const bunPath = options.bunPath ?? resolveBunBinary({
    platform,
    homeDir,
    activeBunPath: options.activeBunPath,
  });

  if (!bunPath) {
    return { ok: false, oldPid, newPid: null, version: null, error: "未找到 bun 可执行文件" };
  }
  const workerScript = options.workerScript;
  if (!workerScript || !fs.existsSync(workerScript)) {
    return { ok: false, oldPid, newPid: null, version: null, error: "未找到可用于重启的 worker-service.cjs" };
  }

  const settings = readJsonSafe(path.join(dataDir, "settings.json")) ?? {};
  const host = settings.CLAUDE_MEM_WORKER_HOST === "localhost" || !settings.CLAUDE_MEM_WORKER_HOST
    ? "127.0.0.1"
    : settings.CLAUDE_MEM_WORKER_HOST;
  const port = settings.CLAUDE_MEM_WORKER_PORT || "37777";
  const healthUrl = `http://${host}:${port}/api/health`;

  const env = buildSubprocessEnv({
    platform,
    homeDir,
    env: process.env,
    extraPaths: [path.dirname(bunPath), path.dirname(process.execPath)],
  });

  try {
    execFile(bunPath, ["--no-install", workerScript, "restart"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: options.restartTimeoutMs ?? 45_000,
      windowsHide: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, oldPid, newPid: null, version: null, error: msg.slice(0, 180) };
  }

  try {
    const res = await fetchFn(healthUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      return { ok: false, oldPid, newPid: null, version: null, error: `重启后健康检查异常 HTTP ${res.status}` };
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, oldPid, newPid: null, version: null, error: "重启后健康检查返回非 JSON 响应" };
    }
    if (json?.status !== "ok") {
      return { ok: false, oldPid, newPid: null, version: null, error: `重启后健康状态异常: ${String(json?.status ?? "unknown")}` };
    }
    const newPid = typeof json.pid === "number" ? json.pid : null;
    const version = typeof json.version === "string" ? json.version : null;
    if (oldPid !== null && newPid !== null && newPid === oldPid) {
      return {
        ok: false,
        oldPid,
        newPid,
        version,
        error: `重启后 Worker PID 未变化（仍为 ${oldPid}），旧进程仍在运行`,
      };
    }
    return { ok: true, oldPid, newPid, version };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, oldPid, newPid: null, version: null, error: `重启后健康检查失败: ${msg.slice(0, 120)}` };
  }
}

// 尝试为旧版补丁或策略切换找到双哈希匹配的原版备份。
function loadVerifiedBackup(backupDir, targetPath, currentSha256, platform = process.platform) {
  const manifest = readPatchManifest(backupDir);
  const entryKey = findObjectKeyByPath(manifest.entries, targetPath, platform);
  const record = entryKey ? manifest.entries[entryKey] : null;
  if (!record || record.patchedSha256 !== currentSha256 || !record.backupPath || !fs.existsSync(record.backupPath)) {
    return null;
  }
  try {
    const backupCode = fs.readFileSync(record.backupPath, "utf8");
    if (sha256Text(backupCode) !== record.origSha256) return null;
    return { origCode: backupCode, origSha256: record.origSha256, backupPath: record.backupPath };
  } catch {
    return null;
  }
}

/**
 * 检查并根据模式为所有已发现的 worker-service.cjs 应用补丁。
 * 巡检模式会利用 mtime、size、补丁版本与策略指纹缓存跳过未变化文件。
 * @param {object} [options] 运行模式、目录、Relay 策略、缓存状态与依赖覆盖。
 * @returns {Promise<object>}
 */
export async function reconcileWorkerPatches(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = normalizeAbsoluteDir(options.homeDir ?? os.homedir(), platform);
  const dataDir = normalizeAbsoluteDir(options.dataDir ?? path.join(homeDir, ".claude-mem"), platform);
  const claudeDir = normalizeAbsoluteDir(options.claudeDir ?? path.join(homeDir, ".claude"), platform);
  const backupDir = normalizeAbsoluteDir(options.backupDir ?? path.join(dataDir, "backups", "worker-patches"), platform);
  const policy = options.relayPolicy ?? DEFAULT_RELAY_POLICY;
  const dryRun = options.dryRun !== false;
  const ignoreCache = options.ignoreCache === true;
  const restartIfNeeded = options.restartIfNeeded === true && !dryRun;
  const forceRestart = options.forceRestart === true && !dryRun;
  const nowMs = options.nowMs ?? Date.now();
  const restartCooldownMs = options.restartCooldownMs ?? DEFAULT_RESTART_COOLDOWN_MS;
  const execFile = options.execFile ?? execFileSync;
  const restartFn = options.restartWorker ?? restartWorkerDaemon;

  const prev = options.prevPatchState && typeof options.prevPatchState === "object"
    ? options.prevPatchState
    : {};
  const prevFiles = prev.files && typeof prev.files === "object" ? prev.files : {};
  const notifiedIncompatibleHashes = {
    ...(prev.notifiedIncompatibleHashes && typeof prev.notifiedIncompatibleHashes === "object"
      ? prev.notifiedIncompatibleHashes
      : {}),
  };
  let lastRestartAttemptAt = typeof prev.lastRestartAttemptAt === "number"
    ? prev.lastRestartAttemptAt
    : (typeof prev.lastRestartAt === "number" ? prev.lastRestartAt : 0);
  let lastRestartAt = typeof prev.lastRestartAt === "number" ? prev.lastRestartAt : 0;
  let pendingRestart = prev.pendingRestart === true;
  let pendingRestartOldPid = Number.isInteger(prev.pendingRestartOldPid) ? prev.pendingRestartOldPid : null;
  const lastPatchErrorNotifyAt = typeof prev.lastPatchErrorNotifyAt === "number" ? prev.lastPatchErrorNotifyAt : 0;

  let lockInfo = null;
  if (!dryRun && options.skipLock !== true) {
    lockInfo = acquirePatchLock(dataDir, nowMs);
    if (!lockInfo.acquired) {
      return {
        checkedAt: new Date(nowMs).toISOString(),
        patchVersion: PATCH_VERSION,
        policyFingerprint: policy.fingerprint,
        relayOrigins: [...policy.origins],
        dryRun,
        skippedBecauseLocked: true,
        lockHolderPid: lockInfo.holderPid ?? null,
        activeDaemonPath: null,
        runningPid: null,
        targets: [],
        patchedFiles: [],
        incompatibleFiles: [],
        errors: [],
        restartResult: null,
        nextPatchState: {
          files: prevFiles,
          lastRestartAt,
          lastRestartAttemptAt,
          pendingRestart,
          pendingRestartOldPid,
          lastPatchErrorNotifyAt,
          notifiedIncompatibleHashes,
          lastCheckedAt: prev.lastCheckedAt ?? nowMs,
        },
      };
    }
  }

  try {
    const discovered = options.discovered ?? discoverWorkerTargets({
      platform,
      homeDir,
      dataDir,
      claudeDir,
      execFile,
    });
    // 进程探查超时且旧 PID 仍存活时不得误清 pendingRestart。
    const pidUncertain = discovered.pidProbeFailed === true && discovered.pidAlive === true;
    if (
      pendingRestart
      && !pidUncertain
      && (
        discovered.runningPid === null
        || (pendingRestartOldPid !== null && discovered.runningPid !== pendingRestartOldPid)
      )
    ) {
      pendingRestart = false;
      pendingRestartOldPid = null;
    }

    const nextFiles = {};
    const results = [];
    const patchedFiles = [];
    const incompatibleFiles = [];
    const errors = [];
    let activeDaemonPatched = false;

    for (const target of discovered.targets) {
      let stat;
      try {
        stat = fs.statSync(target.realPath);
      } catch (err) {
        errors.push({ path: target.realPath, error: err instanceof Error ? err.message : String(err) });
        continue;
      }

      const cachedKey = findObjectKeyByPath(prevFiles, target.realPath, platform);
      const cached = cachedKey ? prevFiles[cachedKey] : null;
      const cacheMatches = !ignoreCache
        && cached
        && cached.mtimeMs === stat.mtimeMs
        && cached.size === stat.size
        && cached.patchVersion === PATCH_VERSION
        && cached.engineRev === PATCH_ENGINE_REV
        && (cached.policyFingerprint ?? "default") === policy.fingerprint
        && (cached.status === "patched" || cached.status === "incompatible");

      if (cacheMatches) {
        nextFiles[target.realPath] = { ...cached, policyFingerprint: policy.fingerprint };
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: cached.status,
          sha256: cached.sha256,
          cached: true,
          reason: cached.reason || "命中文件缓存",
        });
        if (cached.status === "incompatible") {
          incompatibleFiles.push({
            path: target.realPath,
            sha256: cached.sha256,
            reason: cached.reason || "结构变化",
            alreadyNotified: Boolean(notifiedIncompatibleHashes[cached.sha256]),
          });
        }
        continue;
      }

      let currentCode;
      try {
        currentCode = fs.readFileSync(target.realPath, "utf8");
      } catch (err) {
        errors.push({ path: target.realPath, error: err instanceof Error ? err.message : String(err) });
        continue;
      }

      const currentSha256 = sha256Text(currentCode);
      let analysis = applyCacheKeyPatch(currentCode, policy);
      let baseOrigCode = currentCode;
      let baseOrigSha256 = currentSha256;
      let upgradedFromLegacy = null;
      let changedPolicyFrom = null;
      let skipIncompatibleCache = false;

      // 识别到旧版补丁或 Relay 策略变更时，基于双哈希验真的原版备份重新应用。
      if (analysis.status === "legacy_patched" || analysis.status === "policy_changed") {
        const isLegacy = analysis.status === "legacy_patched";
        const legacyVersion = analysis.legacyVersion;
        const fromFingerprint = analysis.currentFingerprint;
        const verifiedBackup = loadVerifiedBackup(backupDir, target.realPath, currentSha256, platform);
        if (verifiedBackup) {
          const reAnalysis = applyCacheKeyPatch(verifiedBackup.origCode, policy);
          if (reAnalysis.status === "patchable") {
            analysis = reAnalysis;
            baseOrigCode = verifiedBackup.origCode;
            baseOrigSha256 = verifiedBackup.origSha256;
            if (isLegacy) upgradedFromLegacy = legacyVersion;
            else changedPolicyFrom = fromFingerprint;
          } else {
            skipIncompatibleCache = true;
            analysis = {
              status: "incompatible",
              changed: false,
              code: currentCode,
              reason: isLegacy
                ? `旧版补丁 ${legacyVersion} 对应的原版备份与当前锚点不兼容: ${reAnalysis.reason}`
                : `切换 Relay 策略时原版备份与当前锚点不兼容: ${reAnalysis.reason}`,
            };
          }
        } else {
          // 依赖外部备份目录导致的失败不写入文件缓存，方便补回备份后立即重试。
          skipIncompatibleCache = true;
          analysis = {
            status: "incompatible",
            changed: false,
            code: currentCode,
            reason: isLegacy
              ? `检测到旧版补丁 ${legacyVersion}，但缺少匹配的原版备份，请先人工核查或还原`
              : `检测到 Relay 策略变更（${fromFingerprint} -> ${policy.fingerprint}），但缺少匹配的原版备份，请先人工核查或还原`,
          };
        }
      }

      if (analysis.status === "already_patched") {
        const record = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          sha256: currentSha256,
          patchVersion: PATCH_VERSION,
          engineRev: PATCH_ENGINE_REV,
          policyFingerprint: policy.fingerprint,
          status: "patched",
          reason: analysis.reason,
          checkedAt: nowMs,
        };
        nextFiles[target.realPath] = record;
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: "patched",
          sha256: currentSha256,
          cached: false,
          reason: analysis.reason,
        });
        continue;
      }

      if (analysis.status === "incompatible") {
        if (!skipIncompatibleCache) {
          const record = {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            sha256: currentSha256,
            patchVersion: PATCH_VERSION,
            engineRev: PATCH_ENGINE_REV,
            policyFingerprint: policy.fingerprint,
            status: "incompatible",
            reason: analysis.reason,
            checkedAt: nowMs,
          };
          nextFiles[target.realPath] = record;
        }
        incompatibleFiles.push({
          path: target.realPath,
          sha256: currentSha256,
          reason: analysis.reason,
          alreadyNotified: Boolean(notifiedIncompatibleHashes[currentSha256]),
        });
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: "incompatible",
          sha256: currentSha256,
          cached: false,
          reason: analysis.reason,
        });
        continue;
      }

      // status === "patchable"
      if (dryRun) {
        let dryStatus = "unpatched";
        let dryReason = analysis.reason;
        if (upgradedFromLegacy) {
          dryStatus = `upgrade_ready:${upgradedFromLegacy}->${PATCH_VERSION}`;
          dryReason = `检测到旧版补丁 ${upgradedFromLegacy}，可基于原版备份自动升级到 ${PATCH_VERSION}`;
        } else if (changedPolicyFrom) {
          dryStatus = `policy_change_ready:${changedPolicyFrom}->${policy.fingerprint}`;
          dryReason = `检测到 Relay 策略变更（${changedPolicyFrom} -> ${policy.fingerprint}），可基于原版备份重新应用`;
        }
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: dryStatus,
          sha256: currentSha256,
          cached: false,
          reason: dryReason,
          details: analysis.details,
        });
        continue;
      }

      try {
        const backupPath = ensureBackup(backupDir, baseOrigSha256, baseOrigCode, platform);
        const patchedSha256 = sha256Text(analysis.code);
        const fileMode = stat.mode & 0o777;
        // 先记录新清单再原子写目标文件，防止文件已改却丢清单；写目标失败时恢复原清单。
        const prevManifest = readPatchManifest(backupDir);
        const prevEntryKey = findObjectKeyByPath(prevManifest.entries, target.realPath, platform);
        const prevEntry = prevEntryKey ? prevManifest.entries[prevEntryKey] : null;
        recordPatchManifest(backupDir, {
          targetPath: target.realPath,
          origSha256: baseOrigSha256,
          patchedSha256,
          backupPath,
          patchVersion: PATCH_VERSION,
          policyFingerprint: policy.fingerprint,
          relayOrigins: [...policy.origins],
          patchedAt: new Date(nowMs).toISOString(),
        }, platform);
        try {
          writePatchedFileAtomic(target.realPath, analysis.code, fileMode, execFile, platform);
        } catch (writeErr) {
          try {
            const rollbackManifest = readPatchManifest(backupDir);
            delete rollbackManifest.entries[target.realPath];
            if (prevEntry && prevEntryKey) {
              rollbackManifest.entries[prevEntryKey] = prevEntry;
            }
            writeJsonAtomic(path.join(backupDir, "manifest.json"), rollbackManifest, { platform });
          } catch {
            // 忽略清单回滚异常，保留原始写入错误。
          }
          throw writeErr;
        }

        const newStat = fs.statSync(target.realPath);
        const appliedReason = upgradedFromLegacy
          ? `已从 ${upgradedFromLegacy} 升级到 ${PATCH_VERSION}`
          : (changedPolicyFrom
            ? `已按新 Relay 策略重新应用补丁（${changedPolicyFrom} -> ${policy.fingerprint}）`
            : "补丁已应用");
        const record = {
          mtimeMs: newStat.mtimeMs,
          size: newStat.size,
          sha256: patchedSha256,
          origSha256: baseOrigSha256,
          patchVersion: PATCH_VERSION,
          engineRev: PATCH_ENGINE_REV,
          policyFingerprint: policy.fingerprint,
          status: "patched",
          reason: appliedReason,
          checkedAt: nowMs,
        };
        nextFiles[target.realPath] = record;
        patchedFiles.push({
          path: target.realPath,
          origSha256: baseOrigSha256,
          patchedSha256,
          backupPath,
          isActiveDaemon: target.isActiveDaemon,
          upgradedFromLegacy,
          ...(changedPolicyFrom
            ? { changedPolicyFrom, changedPolicyTo: policy.fingerprint }
            : {}),
        });
        if (target.isActiveDaemon) activeDaemonPatched = true;
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: "patched_now",
          sha256: patchedSha256,
          origSha256: baseOrigSha256,
          backupPath,
          cached: false,
          ...(changedPolicyFrom
            ? { changedPolicyFrom, changedPolicyTo: policy.fingerprint }
            : {}),
          reason: upgradedFromLegacy
            ? `已基于备份从 ${upgradedFromLegacy} 升级到 ${PATCH_VERSION}`
            : (changedPolicyFrom
              ? `已基于备份切换 Relay 策略（${changedPolicyFrom} -> ${policy.fingerprint}）`
              : "已备份原文件并完成补丁"),
        });
      } catch (err) {
        errors.push({ path: target.realPath, error: err instanceof Error ? err.message : String(err) });
        results.push({
          path: target.realPath,
          sources: target.sources,
          isActiveDaemon: target.isActiveDaemon,
          status: "error",
          sha256: currentSha256,
          cached: false,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 决定是否需要重启 Worker：运行中文件被打补丁、探查超时但旧进程存活且本轮打了补丁、存在待补重启或显式强制重启。
    let restartResult = null;
    if (activeDaemonPatched) {
      pendingRestart = true;
      pendingRestartOldPid = discovered.runningPid;
    } else if (pidUncertain && patchedFiles.length > 0) {
      pendingRestart = true;
      pendingRestartOldPid = pendingRestartOldPid ?? discovered.workerPid ?? null;
    }
    const shouldRestart = forceRestart || (restartIfNeeded && (activeDaemonPatched || pendingRestart));
    if (shouldRestart) {
      const withinCooldown = !forceRestart && lastRestartAttemptAt > 0 && nowMs - lastRestartAttemptAt < restartCooldownMs;
      if (withinCooldown) {
        restartResult = { ok: false, skipped: true, reason: "处于重启冷却期内，将在冷却结束后自动补重启" };
      } else {
        const workerScript = discovered.activeDaemonPath || discovered.targets[0]?.realPath || null;
        lastRestartAttemptAt = nowMs;
        restartResult = await restartFn({
          platform,
          homeDir,
          dataDir,
          activeBunPath: discovered.activeBunPath,
          oldPid: discovered.runningPid ?? pendingRestartOldPid,
          workerScript,
          execFile,
        });
        if (restartResult.ok) {
          lastRestartAt = nowMs;
          pendingRestart = false;
          pendingRestartOldPid = null;
        }
      }
    }

    return {
      checkedAt: new Date(nowMs).toISOString(),
      patchVersion: PATCH_VERSION,
      policyFingerprint: policy.fingerprint,
      relayOrigins: [...policy.origins],
      dryRun,
      activeDaemonPath: discovered.activeDaemonPath,
      runningPid: discovered.runningPid,
      targets: results,
      patchedFiles,
      incompatibleFiles,
      errors,
      restartResult,
      nextPatchState: {
        files: nextFiles,
        lastRestartAt,
        lastRestartAttemptAt,
        pendingRestart,
        pendingRestartOldPid,
        lastPatchErrorNotifyAt,
        notifiedIncompatibleHashes,
        lastCheckedAt: nowMs,
      },
    };
  } finally {
    if (lockInfo?.acquired) releasePatchLock(lockInfo.lockPath, lockInfo.token);
  }
}

/**
 * 根据备份清单将所有已打补丁的 worker-service.cjs 还原为原版。
 * 默认暂停后台自动重打补丁，避免还原后被定时巡检覆盖。
 * @param {object} [options] 目录、暂停策略和重启选项。
 * @returns {Promise<{restored: Array<object>, skipped: Array<object>, errors: Array<object>, autoPatchPaused: boolean, restartResult: object|null}>}
 */
export async function restoreWorkerPatches(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = normalizeAbsoluteDir(options.homeDir ?? os.homedir(), platform);
  const dataDir = normalizeAbsoluteDir(options.dataDir ?? path.join(homeDir, ".claude-mem"), platform);
  const claudeDir = normalizeAbsoluteDir(options.claudeDir ?? path.join(homeDir, ".claude"), platform);
  const backupDir = normalizeAbsoluteDir(options.backupDir ?? path.join(dataDir, "backups", "worker-patches"), platform);
  const execFile = options.execFile ?? execFileSync;
  const restartFn = options.restartWorker ?? restartWorkerDaemon;
  const keepAutoPatch = options.keepAutoPatch === true;
  const nowMs = options.nowMs ?? Date.now();

  let lockInfo = null;
  if (options.skipLock !== true) {
    lockInfo = acquirePatchLock(dataDir, nowMs);
    if (!lockInfo.acquired) {
      return {
        restored: [],
        skipped: [],
        errors: [{ path: dataDir, error: `已有另一个补丁进程正在运行（PID: ${lockInfo.holderPid ?? "未知"}），请稍后重试` }],
        autoPatchPaused: readAutoPatchControl(dataDir).paused,
        restartResult: null,
      };
    }
  }

  try {
    const manifest = readPatchManifest(backupDir);
    const entries = manifest.entries && typeof manifest.entries === "object" ? manifest.entries : {};
    const discovered = options.discovered ?? discoverWorkerTargets({
      platform,
      homeDir,
      dataDir,
      claudeDir,
      execFile,
    });
    const discoveredByNorm = new Map(
      discovered.targets.map((t) => [normalizePathKey(t.realPath, platform), t.realPath]),
    );
    const activeDaemonNorm = discovered.activeDaemonPath
      ? normalizePathKey(discovered.activeDaemonPath, platform)
      : null;

    const restored = [];
    const skipped = [];
    const errors = [];
    let activeDaemonRestored = false;

    for (const [manifestTargetPath, record] of Object.entries(entries)) {
      const targetNorm = normalizePathKey(manifestTargetPath, platform);
      const resolvedTargetPath = discoveredByNorm.get(targetNorm) ?? manifestTargetPath;

      if (!fs.existsSync(resolvedTargetPath)) {
        skipped.push({ path: manifestTargetPath, reason: "目标文件已不存在" });
        continue;
      }
      if (!record?.backupPath || !fs.existsSync(record.backupPath)) {
        errors.push({ path: resolvedTargetPath, error: `备份文件缺失: ${record?.backupPath || "未知"}` });
        continue;
      }

      try {
        const currentCode = fs.readFileSync(resolvedTargetPath, "utf8");
        const currentSha = sha256Text(currentCode);
        if (currentSha === record.origSha256) {
          skipped.push({ path: resolvedTargetPath, reason: "已经是原版文件" });
          continue;
        }
        if (currentSha !== record.patchedSha256 && !options.force) {
          skipped.push({ path: resolvedTargetPath, reason: "文件已被后续升级或手动修改，默认跳过还原（可加 --force 强制还原）" });
          continue;
        }

        const backupCode = fs.readFileSync(record.backupPath, "utf8");
        const backupSha = sha256Text(backupCode);
        if (backupSha !== record.origSha256) {
          errors.push({ path: resolvedTargetPath, error: "备份文件哈希校验不匹配，拒绝还原" });
          continue;
        }

        const stat = fs.statSync(resolvedTargetPath);
        writePatchedFileAtomic(resolvedTargetPath, backupCode, stat.mode & 0o777, execFile, platform);
        const canonicalTarget = resolveCanonicalPath(resolvedTargetPath);
        const isActive = activeDaemonNorm !== null
          && activeDaemonNorm === normalizePathKey(canonicalTarget, platform);
        if (isActive) activeDaemonRestored = true;
        restored.push({
          path: canonicalTarget,
          origSha256: record.origSha256,
          backupPath: record.backupPath,
          isActiveDaemon: isActive,
        });
      } catch (err) {
        errors.push({ path: resolvedTargetPath, error: err instanceof Error ? err.message : String(err) });
      }
    }

    let autoPatchPaused = readAutoPatchControl(dataDir).paused;
    if (!keepAutoPatch && restored.length > 0) {
      writeAutoPatchControl(dataDir, { paused: true, reason: "restored_by_user", nowMs, platform });
      autoPatchPaused = true;
    }

    let restartResult = null;
    if (options.forceRestart || (options.restart && activeDaemonRestored)) {
      const workerScript = discovered.activeDaemonPath || discovered.targets[0]?.realPath || null;
      restartResult = await restartFn({
        platform,
        homeDir,
        dataDir,
        activeBunPath: discovered.activeBunPath,
        oldPid: discovered.runningPid ?? (discovered.pidProbeFailed && discovered.pidAlive ? discovered.workerPid : null),
        workerScript,
        execFile,
      });
    }

    return { restored, skipped, errors, autoPatchPaused, restartResult };
  } finally {
    if (lockInfo?.acquired) releasePatchLock(lockInfo.lockPath, lockInfo.token);
  }
}

// 解析直调脚本的命令行参数。
function parseDirectCliArgs(argv) {
  const opts = {
    apply: false,
    restore: false,
    restart: false,
    force: false,
    forceRestart: false,
    keepAutoPatch: false,
    relayArgs: [],
    hasRelayFlag: false,
    dataDir: null,
    claudeDir: null,
  };

  const isOptionToken = (token) => typeof token === "string" && token.startsWith("--") && token.length > 2;
  const readSeparatedValue = (flag, nextIndex) => {
    if (nextIndex >= argv.length || isOptionToken(argv[nextIndex])) {
      throw new Error(`${flag} 缺少参数值`);
    }
    return argv[nextIndex];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--restore") opts.restore = true;
    else if (arg === "--restart") opts.restart = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--force-restart") opts.forceRestart = true;
    else if (arg === "--keep-auto-patch") opts.keepAutoPatch = true;
    else if (arg === "--relay") {
      opts.hasRelayFlag = true;
      opts.relayArgs.push(readSeparatedValue("--relay", ++i));
    } else if (arg.startsWith("--relay=")) {
      opts.hasRelayFlag = true;
      opts.relayArgs.push(arg.slice("--relay=".length));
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

  if (opts.apply && opts.restore) {
    throw new Error("--apply 与 --restore 不能同时使用");
  }
  if (opts.restore && opts.hasRelayFlag) {
    throw new Error("--restore 与 --relay 不能同时使用");
  }
  return opts;
}

async function main() {
  const cli = parseDirectCliArgs(process.argv.slice(2));
  const envDataDir = String(process.env.CLAUDE_MEM_DATA_DIR ?? "").trim();
  const envClaudeDir = String(process.env.CLAUDE_CONFIG_DIR ?? "").trim();
  const dataDir = normalizeAbsoluteDir(cli.dataDir || envDataDir || path.join(os.homedir(), ".claude-mem"));
  const claudeDir = normalizeAbsoluteDir(cli.claudeDir || envClaudeDir || path.join(os.homedir(), ".claude"));

  if (cli.restore) {
    const result = await restoreWorkerPatches({
      dataDir,
      claudeDir,
      restart: cli.restart,
      force: cli.force,
      forceRestart: cli.forceRestart,
      keepAutoPatch: cli.keepAutoPatch,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.errors.length > 0 || (result.restartResult && !result.restartResult.ok)) {
      process.exitCode = 1;
    }
    return;
  }

  const relayPolicy = parseRelayPolicy(
    cli.hasRelayFlag ? cli.relayArgs : undefined,
    { explicit: cli.hasRelayFlag, envValue: process.env.CLAUDE_MEM_RELAY_ORIGINS },
  );

  const isApply = cli.apply;
  const result = await reconcileWorkerPatches({
    dataDir,
    claudeDir,
    relayPolicy,
    dryRun: !isApply,
    ignoreCache: true,
    restartIfNeeded: cli.restart,
    forceRestart: cli.forceRestart,
  });

  if (isApply && !result.skippedBecauseLocked) {
    // 显式执行 --apply 且未撞锁时解除 --restore 留下的暂停状态。
    writeAutoPatchControl(dataDir, { paused: false, reason: "applied_by_user" });
  }

  const control = readAutoPatchControl(dataDir);
  console.log(JSON.stringify({
    checkedAt: result.checkedAt,
    patchVersion: result.patchVersion,
    policyFingerprint: result.policyFingerprint,
    relayOrigins: result.relayOrigins,
    dryRun: result.dryRun,
    ...(result.skippedBecauseLocked
      ? { skippedBecauseLocked: true, lockHolderPid: result.lockHolderPid ?? null }
      : {}),
    autoPatchPaused: control.paused,
    autoPatchPauseReason: control.reason,
    activeDaemonPath: result.activeDaemonPath,
    runningPid: result.runningPid,
    targets: result.targets,
    patchedCount: result.patchedFiles.length,
    incompatibleCount: result.incompatibleFiles.length,
    errors: result.errors,
    restartResult: result.restartResult,
  }, null, 2));

  if (
    (isApply && result.skippedBecauseLocked)
    || result.errors.length > 0
    || (result.restartResult && !result.restartResult.ok && !result.restartResult.skipped)
  ) {
    process.exitCode = 1;
  } else if (result.incompatibleFiles.length > 0) {
    process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`[patch-worker-cache-key] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
