#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readAutoPatchControl,
  reconcileWorkerPatches,
  restoreWorkerPatches,
  writeAutoPatchControl,
} from "../scripts/patch-worker-cache-key.mjs";
import {
  collectSnapshot,
  evaluateHealth,
  formatErrorMessage,
  redactSecrets,
  runMonitorOnce,
} from "../scripts/health-monitor.mjs";
import { parseRelayPolicy } from "../scripts/lib/relay-policy.mjs";
import {
  isMainModule,
  rotateLogIfNeeded,
  sendNotification,
} from "../scripts/lib/platform.mjs";
import {
  MAX_SCHEDULE_INTERVAL_SECONDS,
  MIN_SCHEDULE_INTERVAL_SECONDS,
  deployRuntimeScripts,
  getScheduleStatus,
  installSchedule,
  uninstallSchedule,
} from "../scripts/lib/scheduler.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  return String(pkg.version || "0.0.0");
}

function getEnvTrimmed(env, name) {
  if (!env || typeof env !== "object") return "";
  const direct = env[name];
  if (typeof direct === "string") return direct.trim();
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v.trim();
    }
  }
  return "";
}

function resolveHomeDir(io, env, platform) {
  if (io.homeDir) return io.homeDir;
  if (io.env) {
    const preferred = platform === "win32"
      ? getEnvTrimmed(env, "USERPROFILE") || getEnvTrimmed(env, "HOME")
      : getEnvTrimmed(env, "HOME") || getEnvTrimmed(env, "USERPROFILE");
    if (preferred) return preferred;
  }
  return os.homedir();
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isCliOptionToken(token) {
  if (typeof token !== "string") return false;
  if (token === "-h" || token === "-v") return true;
  return token.startsWith("--") && token.length > 2;
}

function isStrictPlatformAbsolute(filePath, platform) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  if (platform === "win32") {
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+[\\/][^\\/]+)/.test(filePath);
  }
  return path.posix.isAbsolute(filePath);
}

function normalizeCliPath(rawPath, platform) {
  if (isStrictPlatformAbsolute(rawPath, platform) || path.isAbsolute(rawPath)) {
    return rawPath;
  }
  return path.resolve(rawPath);
}

function writeCliLogLineWithFallback(logFile, line, fallbackStderr) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    fallbackStderr(`${line}\n`);
  }
}

function redactErrorMultiline(message) {
  return String(message ?? "")
    .split("\n")
    .map((line) => redactSecrets(line))
    .join("\n");
}

function parseRelayPolicyForCli(opts, env) {
  try {
    return parseRelayPolicy(
      opts.hasRelayFlag ? opts.relayArgs : undefined,
      { explicit: opts.hasRelayFlag, envValue: getEnvTrimmed(env, "CLAUDE_MEM_RELAY_ORIGINS") },
    );
  } catch (err) {
    if (opts.hasRelayFlag) {
      throw new CliUsageError(err instanceof Error ? err.message : String(err));
    }
    throw err;
  }
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

const USAGE_TEXT = [
  "用法: claude-mem-patches <子命令> [选项]",
  "",
  "子命令:",
  "  status                         扫描本机 worker-service.cjs 与当前补丁策略状态（只读）",
  "  apply                          备份原版并应用补丁，解除 restore 暂停状态",
  "  restore                        按备份清单校验哈希还原原版，默认暂停后台自动重打",
  "  deploy                         按 5 文件白名单将运行脚本镜像到 <dataDir>/scripts/",
  "  monitor status                 只读采集健康快照、补丁状态与计划动作",
  "  monitor run                    执行一轮完整巡检（自动补丁 + 健康检查 + 通知 + 日志轮转）",
  "  monitor test-notify            发送一条平台原生测试通知",
  "  schedule install               部署脚本并安装启用 OS 定时巡检任务（macOS / Windows）",
  "  schedule uninstall             停止并移除 OS 定时巡检任务（不动补丁与备份）",
  "  schedule status                查看 OS 定时巡检任务配置与运行状态",
  "",
  "常用选项:",
  "  --relay <origins>              自定义本地 Relay 地址（逗号分隔或重复传入，支持端口范围）",
  "  --restart / --force-restart    apply/restore 后按需或强制重启 Worker 进程",
  "  --force / --keep-auto-patch    restore 时强制还原 / 还原后保持后台自动重打",
  "  --notify <auto|none>           控制桌面通知开关（默认 auto）",
  "  --no-auto-patch                monitor/schedule 跳过自动重打补丁",
  "  --log-file <path>              monitor run 日志独占写入目标文件（自动 5MB 轮转）",
  "  --interval <sec>               schedule install 巡检间隔秒数（默认 60，最小 60）",
  "  --no-deploy                    schedule install 跳过 deploy 步骤",
  "  --node-path <path>             schedule install 显式指定 Node >= 20 可执行文件路径",
  "  --launcher <vbs|conhost|direct>  仅 Windows：指定任务计划隐藏启动器（默认 vbs）",
  "  --dry-run                      仅演练并预览结果，不写盘或修改系统计划任务",
  "  --data-dir <path>              覆盖数据目录（优先级：CLI > CLAUDE_MEM_DATA_DIR > ~/.claude-mem）",
  "  --claude-dir <path>            覆盖 Claude 配置目录（优先级：CLI > CLAUDE_CONFIG_DIR > ~/.claude）",
  "  --json                         向 stdout 输出结构化 JSON",
  "  -h, --help                     显示帮助信息",
  "  -v, --version                  显示版本号",
  "",
  "退出码:",
  "  0  成功 / 状态正常",
  "  1  参数错误、执行失败、锁冲突或通知发送失败",
  "  2  status / apply 发现不兼容的 worker-service.cjs 目标文件",
].join("\n");

const COMMAND_SPECS = {
  status: {
    booleans: new Set(["--json"]),
    values: new Set(["--relay", "--data-dir", "--claude-dir"]),
  },
  apply: {
    booleans: new Set(["--restart", "--force-restart", "--json"]),
    values: new Set(["--relay", "--data-dir", "--claude-dir"]),
  },
  restore: {
    booleans: new Set(["--restart", "--force", "--force-restart", "--keep-auto-patch", "--json"]),
    values: new Set(["--data-dir", "--claude-dir"]),
  },
  deploy: {
    booleans: new Set(["--dry-run", "--json"]),
    values: new Set(["--data-dir"]),
  },
  "monitor status": {
    booleans: new Set(["--json"]),
    values: new Set(["--relay", "--data-dir", "--claude-dir"]),
  },
  "monitor run": {
    booleans: new Set(["--no-auto-patch", "--json"]),
    values: new Set(["--relay", "--notify", "--log-file", "--data-dir", "--claude-dir"]),
  },
  "monitor test-notify": {
    booleans: new Set(["--json"]),
    values: new Set(["--notify", "--data-dir", "--log-file"]),
  },
  "schedule install": {
    booleans: new Set(["--no-deploy", "--no-auto-patch", "--dry-run", "--json"]),
    values: new Set(["--interval", "--relay", "--notify", "--node-path", "--launcher", "--data-dir", "--claude-dir"]),
  },
  "schedule uninstall": {
    booleans: new Set(["--dry-run", "--json"]),
    values: new Set(["--data-dir"]),
  },
  "schedule status": {
    booleans: new Set(["--json"]),
    values: new Set(["--data-dir"]),
  },
};

function parseCommandOptions(commandKey, tokens) {
  const spec = COMMAND_SPECS[commandKey];
  const opts = {
    help: false,
    json: false,
    restart: false,
    force: false,
    forceRestart: false,
    keepAutoPatch: false,
    dryRun: false,
    noDeploy: false,
    noAutoPatch: false,
    relayArgs: [],
    hasRelayFlag: false,
    notifyMode: null,
    logFile: null,
    dataDir: null,
    claudeDir: null,
    intervalRaw: null,
    nodePath: null,
    hasNodePathFlag: false,
    launcher: null,
    hasLauncherFlag: false,
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "--help" || token === "-h") {
      opts.help = true;
      return opts;
    }

    let flag = token;
    let inlineVal = null;
    const eqIdx = token.indexOf("=");
    if (token.startsWith("--") && eqIdx !== -1) {
      flag = token.slice(0, eqIdx);
      inlineVal = token.slice(eqIdx + 1);
    }

    if (spec.booleans.has(flag)) {
      if (inlineVal !== null) {
        throw new CliUsageError(`布尔选项 ${flag} 不接受赋值`);
      }
      if (flag === "--json") opts.json = true;
      else if (flag === "--restart") opts.restart = true;
      else if (flag === "--force") opts.force = true;
      else if (flag === "--force-restart") opts.forceRestart = true;
      else if (flag === "--keep-auto-patch") opts.keepAutoPatch = true;
      else if (flag === "--dry-run") opts.dryRun = true;
      else if (flag === "--no-deploy") opts.noDeploy = true;
      else if (flag === "--no-auto-patch") opts.noAutoPatch = true;
      continue;
    }

    if (spec.values.has(flag)) {
      let val;
      if (inlineVal !== null) {
        val = inlineVal;
      } else {
        if (i + 1 >= tokens.length || isCliOptionToken(tokens[i + 1])) {
          throw new CliUsageError(`${flag} 缺少参数值`);
        }
        val = tokens[++i];
      }

      if (flag === "--relay") {
        opts.hasRelayFlag = true;
        opts.relayArgs.push(val);
        continue;
      }

      const trimmed = val.trim();
      if (!trimmed) {
        throw new CliUsageError(`${flag} 不能为空`);
      }
      if (flag === "--notify") opts.notifyMode = trimmed;
      else if (flag === "--log-file") opts.logFile = trimmed;
      else if (flag === "--data-dir") opts.dataDir = trimmed;
      else if (flag === "--claude-dir") opts.claudeDir = trimmed;
      else if (flag === "--interval") opts.intervalRaw = trimmed;
      else if (flag === "--node-path") {
        opts.hasNodePathFlag = true;
        opts.nodePath = trimmed;
      } else if (flag === "--launcher") {
        opts.hasLauncherFlag = true;
        opts.launcher = trimmed;
      }
      continue;
    }

    if (token.startsWith("-")) {
      throw new CliUsageError(`子命令 "${commandKey}" 不支持选项: ${flag}`);
    }
    throw new CliUsageError(`子命令 "${commandKey}" 收到多余参数: ${token}`);
  }

  return opts;
}

function resolveNotifyMode(opts, env) {
  if (opts.notifyMode !== null) {
    if (opts.notifyMode !== "auto" && opts.notifyMode !== "none") {
      throw new CliUsageError(`--notify 仅支持 auto 或 none，收到: ${opts.notifyMode}`);
    }
    return opts.notifyMode;
  }
  const envNotify = getEnvTrimmed(env, "CLAUDE_MEM_NOTIFY");
  if (envNotify && envNotify !== "auto" && envNotify !== "none") {
    throw new CliUsageError(`CLAUDE_MEM_NOTIFY 仅支持 auto 或 none，收到: ${envNotify}`);
  }
  return envNotify || "auto";
}

function parseIntervalOption(intervalRaw) {
  if (intervalRaw === null) return MIN_SCHEDULE_INTERVAL_SECONDS;
  if (!/^\d+$/.test(intervalRaw)) {
    throw new CliUsageError(`--interval 必须是不少于 ${MIN_SCHEDULE_INTERVAL_SECONDS} 的整数秒，收到: ${intervalRaw}`);
  }
  const value = Number(intervalRaw);
  if (!Number.isSafeInteger(value) || value < MIN_SCHEDULE_INTERVAL_SECONDS || value > MAX_SCHEDULE_INTERVAL_SECONDS) {
    throw new CliUsageError(
      `--interval 必须是 ${MIN_SCHEDULE_INTERVAL_SECONDS} 到 ${MAX_SCHEDULE_INTERVAL_SECONDS} 之间的整数秒，收到: ${intervalRaw}`,
    );
  }
  return value;
}

function validateLauncherOptionForCli(opts, platform) {
  if (!opts.hasLauncherFlag) return undefined;
  if (platform !== "win32") {
    throw new CliUsageError("--launcher 选项仅在 Windows 平台有效");
  }
  if (opts.launcher !== "vbs" && opts.launcher !== "conhost" && opts.launcher !== "direct") {
    throw new CliUsageError(`--launcher 仅支持 vbs、conhost 或 direct，收到: ${opts.launcher}`);
  }
  return opts.launcher;
}

function validateNodePathOptionForCli(opts, platform) {
  if (!opts.hasNodePathFlag) return undefined;
  if (!isStrictPlatformAbsolute(opts.nodePath, platform)) {
    throw new CliUsageError(`--node-path 必须是有效的绝对路径，收到: ${opts.nodePath}`);
  }
  return opts.nodePath;
}

function formatPatchSummary(title, payload, relayPolicy) {
  const lines = [
    `${title}（版本 ${payload.patchVersion}，策略 ${payload.policyFingerprint}）`,
    `Relay 范围: ${payload.relayOrigins.join(", ")}`,
    `自动补丁状态: ${payload.autoPatchPaused ? `已暂停（${payload.autoPatchPauseReason || "restored_by_user"}）` : "正常启用"}`,
  ];
  if (payload.skippedBecauseLocked) {
    lines.push(`跳过执行: 已有其他补丁进程运行中（PID: ${payload.lockHolderPid ?? "未知"}）`);
  }
  if (payload.targets.length === 0) {
    lines.push("未发现已安装的 claude-mem worker-service.cjs 目标文件。");
  } else {
    lines.push(`发现目标 (${payload.targets.length}):`);
    for (const t of payload.targets) {
      const daemonTag = t.isActiveDaemon ? " [运行中]" : "";
      const policyNote = t.changedPolicyFrom ? `（策略 ${t.changedPolicyFrom} -> ${t.changedPolicyTo}）` : "";
      const reasonNote = t.reason ? ` - ${t.reason}` : "";
      lines.push(`  - [${t.status}]${daemonTag} ${t.path}${policyNote}${reasonNote}`);
    }
  }
  if (payload.restartResult) {
    if (payload.restartResult.ok) {
      lines.push(`Worker 重启成功（新 PID: ${payload.restartResult.newPid ?? "未知"}）`);
    } else if (payload.restartResult.skipped) {
      lines.push(`Worker 重启跳过: ${payload.restartResult.reason}`);
    } else {
      lines.push(`Worker 重启失败: ${payload.restartResult.reason || payload.restartResult.error || "未知错误"}`);
    }
  }
  if (payload.errors.length > 0) {
    lines.push(`错误 (${payload.errors.length}):`);
    for (const e of payload.errors) {
      lines.push(`  - ${e.path}: ${e.error}`);
    }
  }
  if (!payload.dryRun && relayPolicy && !relayPolicy.isDefault) {
    lines.push("提示: 如已安装后台定时巡检，请重新执行 schedule install --relay <地址> 同步后台策略。");
  }
  return `${lines.join("\n")}\n`;
}

function formatRestoreSummary(result) {
  const lines = [
    `还原完成: 已还原 ${result.restored.length} 个，跳过 ${result.skipped.length} 个，错误 ${result.errors.length} 个`,
    `后台自动补丁: ${result.autoPatchPaused ? "已暂停（后续执行 apply 可重新启用）" : "保持启用"}`,
  ];
  for (const r of result.restored) {
    lines.push(`  - [restored] ${r.path}`);
  }
  for (const s of result.skipped) {
    lines.push(`  - [skipped] ${s.path}: ${s.reason}`);
  }
  for (const e of result.errors) {
    lines.push(`  - [error] ${e.path}: ${e.error}`);
  }
  if (result.restartResult) {
    lines.push(
      result.restartResult.ok
        ? `Worker 重启成功（新 PID: ${result.restartResult.newPid ?? "未知"}）`
        : `Worker 重启失败: ${result.restartResult.reason || result.restartResult.error || "未知错误"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatDeploySummary(result) {
  const lines = [
    `${result.dryRun ? "演练部署（未写盘）" : "运行脚本部署完成"} -> ${result.targetDir}`,
  ];
  for (const f of result.files) {
    lines.push(`  - [${f.status}] ${f.relPath} (${f.sha256.slice(0, 12)})`);
  }
  return `${lines.join("\n")}\n`;
}

function formatMonitorStatusSummary(payload) {
  const lines = [
    `健康巡检状态 (${payload.checkedAt})`,
    `Worker 健康: ${payload.workerOk ? "正常" : "异常"} | Provider: ${payload.provider || "未配置"} | Model: ${payload.model || "未配置"}`,
    `队列积压: ${payload.queueDepth ?? "未知"} | 近期日志错误: ${payload.recentLogErrorCount}`,
    `补丁策略: ${payload.workerPatch.policyFingerprint} | 自动补丁: ${payload.workerPatch.autoPatchEnabled ? "启用" : "停用"} | 目标数: ${payload.workerPatch.targets.length}`,
    `当前告警数: ${payload.issues.length} | 计划动作: ${payload.plannedAction.type}`,
  ];
  for (const issue of payload.issues) {
    lines.push(`  - [${issue.severity}] ${issue.key}: ${issue.summary}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatScheduleInstallSummary(res) {
  const lines = [
    res.dryRun
      ? `定时巡检安装演练（未写盘，平台: ${res.platform}）`
      : `定时巡检任务已安装并启用（平台: ${res.platform}）`,
    `任务标识: ${res.label || res.taskName}`,
    `Node 路径: ${res.nodePath}`,
    `巡检脚本: ${res.scriptPath}`,
    `日志文件: ${res.logFile}`,
    `巡检间隔: ${res.intervalSeconds} 秒`,
  ];
  if (res.plistPath) lines.push(`Plist 路径: ${res.plistPath}`);
  if (res.launcher) lines.push(`启动器模式: ${res.launcher}`);
  if (res.customRelayNotice) lines.push(`提示: ${res.customRelayNotice}`);
  return `${lines.join("\n")}\n`;
}

function formatScheduleUninstallSummary(res) {
  if (res.dryRun) {
    return `定时巡检卸载演练（未修改系统，任务: ${res.label || res.taskName}）\n`;
  }
  if (res.alreadyAbsent) {
    return `定时巡检任务本来就不存在，无需卸载（${res.label || res.taskName}）。\n`;
  }
  return `定时巡检任务已卸载（${res.label || res.taskName}），补丁与备份文件未受影响。\n`;
}

function formatScheduleStatusSummary(res) {
  if (!res.supported) {
    return [
      `当前平台 (${res.platform}) 暂不支持自动管理系统定时任务。`,
      `可运行 crontab -e 手动添加：\n${res.cronExample}`,
    ].join("\n") + "\n";
  }
  const lines = [
    `定时巡检任务状态（${res.platform} / ${res.label || res.taskName}）`,
    `已安装: ${res.installed ? "是" : "否"} | 已加载: ${res.loaded ? "是" : "否"} | 运行态: ${res.state}`,
  ];
  if (res.intervalSeconds !== null && res.intervalSeconds !== undefined) {
    lines.push(`巡检间隔: ${res.intervalSeconds} 秒`);
  }
  if (res.nodePath) lines.push(`Node 路径: ${res.nodePath}`);
  if (res.scriptPath) lines.push(`巡检脚本: ${res.scriptPath}`);
  if (res.logFile) lines.push(`日志文件: ${res.logFile}`);
  if (res.relay) lines.push(`固化 Relay: ${res.relay}`);
  if (res.launcher) lines.push(`启动器模式: ${res.launcher}`);
  if (res.lastExitCode !== null && res.lastExitCode !== undefined) {
    lines.push(`上次退出码: ${res.lastExitCode}${res.runs !== null ? ` | 累计运行: ${res.runs} 次` : ""}`);
  }
  if (res.lastTaskResult !== null && res.lastTaskResult !== undefined) {
    lines.push(`上次结果码: ${res.lastTaskResult} | 上次运行: ${res.lastRunTime || "从未"} | 下次运行: ${res.nextRunTime || "未知"}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 执行统一 CLI 命令并返回退出码（0 正常、1 错误、2 存在不兼容目标）。
 * @param {string[]} [argv] 命令行参数数组（不含 node 与脚本路径）。
 * @param {object} [io] 可选输出流、环境变量、平台与主目录注入。
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const homeDir = resolveHomeDir(io, env, platform);
  const sendNotify = io.sendNotification ?? sendNotification;

  try {
    if (!Array.isArray(argv) || argv.length === 0) {
      throw new CliUsageError("缺少子命令");
    }

    const first = argv[0];
    if (first === "--help" || first === "-h" || first === "help") {
      stdout(`${USAGE_TEXT}\n`);
      return 0;
    }
    if (first === "--version" || first === "-v") {
      stdout(`${readPackageVersion()}\n`);
      return 0;
    }

    let commandKey;
    let optionTokens;
    if (first === "status" || first === "apply" || first === "restore" || first === "deploy") {
      commandKey = first;
      optionTokens = argv.slice(1);
    } else if (first === "monitor") {
      const sub = argv[1];
      if (!sub || sub === "--help" || sub === "-h") {
        if (sub === "--help" || sub === "-h") {
          stdout(`${USAGE_TEXT}\n`);
          return 0;
        }
        throw new CliUsageError("monitor 缺少二级子命令（支持 status、run、test-notify）");
      }
      if (sub !== "status" && sub !== "run" && sub !== "test-notify") {
        throw new CliUsageError(`未知的 monitor 子命令: ${sub}（支持 status、run、test-notify）`);
      }
      commandKey = `monitor ${sub}`;
      optionTokens = argv.slice(2);
    } else if (first === "schedule") {
      const sub = argv[1];
      if (!sub || sub === "--help" || sub === "-h") {
        if (sub === "--help" || sub === "-h") {
          stdout(`${USAGE_TEXT}\n`);
          return 0;
        }
        throw new CliUsageError("schedule 缺少二级子命令（支持 install、uninstall、status）");
      }
      if (sub !== "install" && sub !== "uninstall" && sub !== "status") {
        throw new CliUsageError(`未知的 schedule 子命令: ${sub}（支持 install、uninstall、status）`);
      }
      commandKey = `schedule ${sub}`;
      optionTokens = argv.slice(2);
    } else {
      throw new CliUsageError(`未知子命令: ${first}`);
    }

    const opts = parseCommandOptions(commandKey, optionTokens);
    if (opts.help) {
      stdout(`${USAGE_TEXT}\n`);
      return 0;
    }

    const envDataDir = getEnvTrimmed(env, "CLAUDE_MEM_DATA_DIR");
    const envClaudeDir = getEnvTrimmed(env, "CLAUDE_CONFIG_DIR");
    const dataDir = normalizeCliPath(opts.dataDir || envDataDir || pathMod.join(homeDir, ".claude-mem"), platform);
    const claudeDir = normalizeCliPath(opts.claudeDir || envClaudeDir || pathMod.join(homeDir, ".claude"), platform);
    const explicitClaudeDir = opts.claudeDir || envClaudeDir
      ? normalizeCliPath(opts.claudeDir || envClaudeDir, platform)
      : undefined;
    const logFile = opts.logFile ? normalizeCliPath(opts.logFile, platform) : null;

    if (commandKey === "status" || commandKey === "apply") {
      const isApply = commandKey === "apply";
      const relayPolicy = parseRelayPolicyForCli(opts, env);

      const result = await reconcileWorkerPatches({
        platform,
        homeDir,
        dataDir,
        claudeDir,
        relayPolicy,
        dryRun: !isApply,
        ignoreCache: true,
        restartIfNeeded: opts.restart,
        forceRestart: opts.forceRestart,
      });

      if (isApply && !result.skippedBecauseLocked) {
        writeAutoPatchControl(dataDir, { paused: false, reason: "applied_by_user", platform });
      }

      const control = readAutoPatchControl(dataDir);
      const payload = {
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
      };

      if (opts.json) {
        stdout(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        stdout(formatPatchSummary(isApply ? "补丁应用结果" : "补丁状态检查", payload, relayPolicy));
      }

      if (
        (isApply && result.skippedBecauseLocked)
        || result.errors.length > 0
        || (result.restartResult && !result.restartResult.ok && !result.restartResult.skipped)
      ) {
        return 1;
      }
      if (result.incompatibleFiles.length > 0) {
        return 2;
      }
      return 0;
    }

    if (commandKey === "restore") {
      const result = await restoreWorkerPatches({
        platform,
        homeDir,
        dataDir,
        claudeDir,
        restart: opts.restart,
        force: opts.force,
        forceRestart: opts.forceRestart,
        keepAutoPatch: opts.keepAutoPatch,
      });
      if (opts.json) {
        stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout(formatRestoreSummary(result));
      }
      if (result.errors.length > 0 || (result.restartResult && !result.restartResult.ok)) {
        return 1;
      }
      return 0;
    }

    if (commandKey === "deploy") {
      const result = deployRuntimeScripts({
        platform,
        homeDir,
        dataDir,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout(formatDeploySummary(result));
      }
      return 0;
    }

    if (commandKey === "monitor status") {
      const relayPolicy = parseRelayPolicyForCli(opts, env);
      const statePath = path.join(dataDir, "state", "health-monitor-state.json");
      const prevState = readJsonSafe(statePath);
      const patchControl = readAutoPatchControl(dataDir);
      const [snapshot, patchStatus] = await Promise.all([
        collectSnapshot(dataDir),
        reconcileWorkerPatches({
          platform,
          homeDir,
          dataDir,
          claudeDir,
          relayPolicy,
          dryRun: true,
          ignoreCache: true,
        }),
      ]);
      const { issues, nextState, action } = evaluateHealth(snapshot, prevState);
      const autoPatchFlag = getEnvTrimmed(env, "CLAUDE_MEM_AUTO_PATCH") !== "false";
      const payload = {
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
      };
      if (opts.json) {
        stdout(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        stdout(formatMonitorStatusSummary(payload));
      }
      return 0;
    }

    if (commandKey === "monitor run") {
      const notifyMode = resolveNotifyMode(opts, env);
      const relayPolicy = parseRelayPolicyForCli(opts, env);
      const statePath = path.join(dataDir, "state", "health-monitor-state.json");
      const capturedLogs = [];
      const capturedWarnings = [];
      const enableAutoPatch = !opts.noAutoPatch && getEnvTrimmed(env, "CLAUDE_MEM_AUTO_PATCH") !== "false";

      const notifyOpenPath = logFile || pathMod.join(dataDir, "logs", "health-monitor.log");
      const monitorDeps = {
        platform,
        homeDir,
        dataDir,
        claudeDir,
        statePath,
        relayPolicy,
        notifyMode,
        enableAutoPatch,
        notify: (payload, extraOpts = {}) => sendNotify(payload, {
          notifyMode,
          strict: false,
          platform,
          env,
          openPath: notifyOpenPath,
          ...extraOpts,
        }),
      };

      if (logFile) {
        monitorDeps.logFile = logFile;
      } else if (opts.json) {
        // --json 且未指定 --log-file 时将运行日志收集到 JSON 字段，确保 stdout 保持单一合法 JSON。
        monitorDeps.log = (line) => capturedLogs.push(line);
        monitorDeps.logError = (line) => capturedWarnings.push(line);
      } else {
        monitorDeps.log = (line) => stdout(`${line}\n`);
        monitorDeps.logError = (line) => stderr(`${line}\n`);
      }

      let result;
      try {
        result = await runMonitorOnce(monitorDeps);
      } catch (runErr) {
        if (logFile) {
          const line = `[${new Date().toISOString()}] [ERROR] ${formatErrorMessage(runErr)}`;
          rotateLogIfNeeded(logFile, { platform });
          writeCliLogLineWithFallback(logFile, line, stderr);
          return 1;
        }
        throw runErr;
      }

      if (opts.json) {
        const payload = {
          checkedAt: new Date().toISOString(),
          ...(logFile ? { logFile } : {}),
          issues: result.issues,
          action: result.action,
          patchResult: result.patchResult,
          state: result.nextState,
          ...(!logFile ? { logs: capturedLogs, warnings: capturedWarnings } : {}),
        };
        stdout(`${JSON.stringify(payload, null, 2)}\n`);
      } else if (!logFile) {
        stdout(`巡检完成: 问题数 ${result.issues.length}，动作 ${result.action.type}\n`);
      }
      return 0;
    }

    if (commandKey === "monitor test-notify") {
      const notifyMode = resolveNotifyMode(opts, env);
      const notifyOpenPath = logFile || pathMod.join(dataDir, "logs", "health-monitor.log");
      const res = sendNotify(
        {
          title: "claude-mem 预警测试通知",
          subtitle: "系统通知通道正常",
          body: "如果看到这条弹窗，说明 API 异常和恢复预警都能正常送达。",
          sound: "Glass",
        },
        {
          notifyMode,
          strict: notifyMode !== "none",
          platform,
          env,
          openPath: notifyOpenPath,
          group: "com.claude-mem.health-monitor.test",
        },
      );
      const payload = { ok: true, tested: true, ...res };
      if (opts.json) {
        stdout(`${JSON.stringify(payload, null, 2)}\n`);
      } else if (res.skipped) {
        stdout("测试通知已跳过（当前模式为 none）。\n");
      } else {
        stdout("测试通知已发送。\n");
      }
      return 0;
    }

    if (commandKey === "schedule install") {
      const intervalSeconds = parseIntervalOption(opts.intervalRaw);
      const notifyMode = resolveNotifyMode(opts, env);
      const launcher = validateLauncherOptionForCli(opts, platform);
      const nodePath = validateNodePathOptionForCli(opts, platform);
      const relayPolicy = parseRelayPolicyForCli(opts, env);
      const res = installSchedule({
        platform,
        env,
        homeDir,
        dataDir,
        claudeDir: explicitClaudeDir,
        intervalSeconds,
        noDeploy: opts.noDeploy,
        relayPolicy,
        notifyMode,
        noAutoPatch: opts.noAutoPatch,
        ...(nodePath !== undefined ? { nodePath } : {}),
        ...(launcher !== undefined ? { launcher } : {}),
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stdout(formatScheduleInstallSummary(res));
      }
      return 0;
    }

    if (commandKey === "schedule uninstall") {
      const res = uninstallSchedule({
        platform,
        env,
        homeDir,
        dataDir,
        dryRun: opts.dryRun,
      });
      if (opts.json) {
        stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stdout(formatScheduleUninstallSummary(res));
      }
      return 0;
    }

    if (commandKey === "schedule status") {
      const res = getScheduleStatus({
        platform,
        env,
        homeDir,
        dataDir,
      });
      if (opts.json) {
        stdout(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stdout(formatScheduleStatusSummary(res));
      }
      return 0;
    }

    throw new CliUsageError(`未知子命令: ${commandKey}`);
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    stderr(`错误: ${redactErrorMultiline(rawMessage)}\n`);
    if (err instanceof CliUsageError) {
      stderr(`提示: 运行 claude-mem-patches --help 查看完整用法。\n`);
    }
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
