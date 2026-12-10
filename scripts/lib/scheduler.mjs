import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  atomicReplaceFile,
  escapeXml,
  resolveStableNodeBinary,
} from "./platform.mjs";
import {
  DEFAULT_RELAY_POLICY,
  formatRelayCliSpec,
} from "./relay-policy.mjs";

export const DEPLOY_WHITELIST = Object.freeze([
  "patch-worker-cache-key.mjs",
  "health-monitor.mjs",
  "lib/platform.mjs",
  "lib/relay-policy.mjs",
  "lib/run-hidden.vbs",
]);

export const MACOS_LAUNCHD_LABEL = "com.claude-mem.health-monitor";
export const WINDOWS_TASK_NAME = "ClaudeMemHealthMonitor";
export const MIN_SCHEDULE_INTERVAL_SECONDS = 60;

const VALID_WINDOWS_LAUNCHERS = new Set(["vbs", "conhost", "direct"]);
const TASK_NOT_FOUND_RE = /cannot find|does not exist|not found|找不到|不存在/i;
const MACOS_BOOTSTRAP_RETRY_RE = /input\/output error|resource temporarily unavailable/i;
const DEFAULT_SOURCE_SCRIPTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function defaultRunCommand(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    ...opts,
  });
}

function defaultSleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极少数受限运行时禁用 SharedArrayBuffer 时降级短等待
    }
  }
}

function getPathModule(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function isStrictAbsolutePath(filePath, platform) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  if (platform === "win32") {
    return /^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)/.test(filePath);
  }
  return path.posix.isAbsolute(filePath);
}

function normalizeComparePath(filePath, platform) {
  const pathMod = getPathModule(platform);
  const resolved = pathMod.resolve(filePath).replace(/[\\/]+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function validateIntervalSeconds(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_SCHEDULE_INTERVAL_SECONDS) {
    throw new Error(`定时巡检间隔必须为不少于 ${MIN_SCHEDULE_INTERVAL_SECONDS} 的整数秒，收到: ${value}`);
  }
  return value;
}

function validateNotifyMode(value) {
  const mode = value ?? "auto";
  if (mode !== "auto" && mode !== "none") {
    throw new Error(`--notify 仅支持 auto 或 none，收到: ${mode}`);
  }
  return mode;
}

function validateLauncher(launcher, platform) {
  if (platform !== "win32") {
    if (launcher !== undefined && launcher !== null) {
      throw new Error("--launcher 选项仅在 Windows 平台有效");
    }
    return null;
  }
  if (launcher === undefined || launcher === null) {
    return "vbs";
  }
  if (typeof launcher !== "string" || !VALID_WINDOWS_LAUNCHERS.has(launcher)) {
    throw new Error(`--launcher 仅支持 vbs、conhost 或 direct，收到: ${launcher}`);
  }
  return launcher;
}

function validateRelayPolicy(policy) {
  if (!policy) return DEFAULT_RELAY_POLICY;
  if (typeof policy !== "object" || typeof policy.isDefault !== "boolean") {
    throw new Error("relayPolicy 格式无效");
  }
  return policy;
}

function buildMonitorExtraArgs({
  logFile,
  relayPolicy,
  notifyMode,
  noAutoPatch,
  dataDir,
  claudeDir,
  homeDir,
  platform,
}) {
  const pathMod = getPathModule(platform);
  const args = ["--log-file", logFile];

  if (relayPolicy && !relayPolicy.isDefault) {
    const cliSpec = formatRelayCliSpec(relayPolicy);
    if (cliSpec) {
      args.push("--relay", cliSpec);
    }
  }
  if (notifyMode === "none") {
    args.push("--notify", "none");
  }
  if (noAutoPatch) {
    args.push("--no-auto-patch");
  }

  const defaultDataDir = pathMod.join(homeDir, ".claude-mem");
  if (dataDir && normalizeComparePath(dataDir, platform) !== normalizeComparePath(defaultDataDir, platform)) {
    args.push("--data-dir", dataDir);
  }

  const defaultClaudeDir = pathMod.join(homeDir, ".claude");
  if (claudeDir && normalizeComparePath(claudeDir, platform) !== normalizeComparePath(defaultClaudeDir, platform)) {
    args.push("--claude-dir", claudeDir);
  }

  return args;
}

function formatIsoDuration(intervalSeconds) {
  if (intervalSeconds % 60 === 0) {
    return `PT${intervalSeconds / 60}M`;
  }
  return `PT${intervalSeconds}S`;
}

function parseIsoDurationSeconds(duration) {
  if (typeof duration !== "string") return null;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(duration.trim());
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const mins = Number(match[2] || 0);
  const secs = Number(match[3] || 0);
  const total = hours * 3600 + mins * 60 + secs;
  return total > 0 ? total : null;
}

function formatLocalIsoTimestamp(ms) {
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const mi = pad(date.getMinutes());
  const ss = pad(date.getSeconds());

  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}${sign}${offH}:${offM}`;
}

function quoteWinArg(arg, forceQuote = false) {
  const str = String(arg ?? "");
  if (!forceQuote && str.length > 0 && !/[\s"&<>|^]/.test(str)) {
    return str;
  }
  let out = '"';
  let bsCount = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "\\") {
      bsCount += 1;
    } else if (ch === '"') {
      out += "\\".repeat(bsCount * 2 + 1) + '"';
      bsCount = 0;
    } else {
      if (bsCount > 0) {
        out += "\\".repeat(bsCount);
        bsCount = 0;
      }
      out += ch;
    }
  }
  if (bsCount > 0) {
    out += "\\".repeat(bsCount * 2);
  }
  out += '"';
  return out;
}

function quotePosixArg(arg) {
  const str = String(arg ?? "");
  if (str.length > 0 && /^[A-Za-z0-9_./:@=,+%-]+$/.test(str)) {
    return str;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function formatWindowsExtraArgs(extraArgs) {
  const pathFlags = new Set(["--log-file", "--data-dir", "--claude-dir"]);
  const out = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i];
    const prev = i > 0 ? extraArgs[i - 1] : "";
    const forceQuote = pathFlags.has(prev);
    out.push(quoteWinArg(token, forceQuote));
  }
  return out;
}

function unescapeXml(text) {
  return String(text ?? "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function splitWindowsArgs(input) {
  const str = String(input ?? "");
  const args = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i += 1;
    if (i >= str.length) break;
    let current = "";
    let inQuotes = false;
    while (i < str.length) {
      const ch = str[i];
      if (!inQuotes && /\s/.test(ch)) break;
      if (ch === "\\") {
        let bsCount = 0;
        while (i < str.length && str[i] === "\\") {
          bsCount += 1;
          i += 1;
        }
        if (i < str.length && str[i] === '"') {
          current += "\\".repeat(Math.floor(bsCount / 2));
          if (bsCount % 2 === 1) {
            current += '"';
          } else {
            inQuotes = !inQuotes;
          }
          i += 1;
        } else {
          current += "\\".repeat(bsCount);
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
    }
    args.push(current);
  }
  return args;
}

function extractMonitorOptionsFromArgs(args) {
  let logFile = null;
  let relay = null;
  let notifyMode = "auto";
  let noAutoPatch = false;
  let dataDir = null;
  let claudeDir = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--log-file" && i + 1 < args.length) {
      logFile = args[++i];
    } else if (arg.startsWith("--log-file=")) {
      logFile = arg.slice("--log-file=".length);
    } else if (arg === "--relay" && i + 1 < args.length) {
      const val = args[++i];
      relay = relay ? `${relay},${val}` : val;
    } else if (arg.startsWith("--relay=")) {
      const val = arg.slice("--relay=".length);
      relay = relay ? `${relay},${val}` : val;
    } else if (arg === "--notify" && i + 1 < args.length) {
      notifyMode = args[++i];
    } else if (arg.startsWith("--notify=")) {
      notifyMode = arg.slice("--notify=".length);
    } else if (arg === "--no-auto-patch") {
      noAutoPatch = true;
    } else if (arg === "--data-dir" && i + 1 < args.length) {
      dataDir = args[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--claude-dir" && i + 1 < args.length) {
      claudeDir = args[++i];
    } else if (arg.startsWith("--claude-dir=")) {
      claudeDir = arg.slice("--claude-dir=".length);
    }
  }

  return { logFile, relay, notifyMode, noAutoPatch, dataDir, claudeDir };
}

function resolveDefaultWindowsUserId(env = process.env) {
  const user = String(env.USERNAME ?? "").trim();
  const domain = String(env.USERDOMAIN ?? "").trim();
  if (domain && user) return `${domain}\\${user}`;
  if (user) return user;
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function buildLinuxCronExample({
  nodePath,
  scriptPath,
  extraArgs,
  intervalSeconds = MIN_SCHEDULE_INTERVAL_SECONDS,
}) {
  const cronExpr = intervalSeconds === 60
    ? "* * * * *"
    : intervalSeconds % 60 === 0 && intervalSeconds < 3600
      ? `*/${intervalSeconds / 60} * * * *`
      : "* * * * *";
  const parts = [nodePath || "node", scriptPath, ...extraArgs].map(quotePosixArg);
  return `${cronExpr} ${parts.join(" ")}`;
}

function resolveNodeForSchedule(options, platform, homeDir, env) {
  if (options.nodePath !== undefined && options.nodePath !== null) {
    const raw = String(options.nodePath).trim();
    if (!isStrictAbsolutePath(raw, platform)) {
      throw new Error(`--node-path 必须是有效的绝对路径，收到: ${raw || "(空)"}`);
    }
    return raw;
  }
  const resolved = resolveStableNodeBinary({
    platform,
    homeDir,
    env,
    execPath: options.execPath,
    existsSync: options.existsSync,
    statSync: options.statSync,
    runVersionCheck: options.runVersionCheck,
  });
  return resolved.path;
}

/**
 * 按 5 文件白名单将运行脚本原子镜像到目标目录。
 */
export function deployRuntimeScripts(options = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const sourceScriptsDir = options.sourceScriptsDir ?? DEFAULT_SOURCE_SCRIPTS_DIR;
  const dataDir = options.dataDir ?? path.join(homeDir, ".claude-mem");
  const targetDir = options.targetDir ?? path.join(dataDir, "scripts");
  const dryRun = Boolean(options.dryRun);

  if (typeof targetDir !== "string" || !targetDir.trim()) {
    throw new Error("部署目标目录不能为空");
  }

  // 先一次性读取并校验全部白名单源文件，避免中途失败留下半套文件。
  const stagedSources = DEPLOY_WHITELIST.map((relPath) => {
    const srcPath = path.join(sourceScriptsDir, ...relPath.split("/"));
    let stat;
    try {
      stat = fs.statSync(srcPath);
    } catch {
      throw new Error(`缺少待部署的运行脚本源文件: ${srcPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`待部署源文件不是普通文件: ${srcPath}`);
    }
    const content = fs.readFileSync(srcPath);
    return {
      relPath,
      srcPath,
      dstPath: path.join(targetDir, ...relPath.split("/")),
      content,
      sha256: sha256Buffer(content),
    };
  });

  const files = [];
  for (const item of stagedSources) {
    let existingSame = false;
    try {
      const lstat = fs.lstatSync(item.dstPath);
      if (lstat.isDirectory()) {
        throw new Error(`部署目标路径是目录而非文件: ${item.dstPath}`);
      }
      if (lstat.isFile()) {
        const existingSha = sha256Buffer(fs.readFileSync(item.dstPath));
        existingSame = existingSha === item.sha256;
      }
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        throw err;
      }
    }

    if (existingSame) {
      files.push({ relPath: item.relPath, status: "unchanged", sha256: item.sha256 });
      continue;
    }

    if (dryRun) {
      files.push({ relPath: item.relPath, status: "would_update", sha256: item.sha256 });
      continue;
    }

    const parentDir = path.dirname(item.dstPath);
    fs.mkdirSync(parentDir, { recursive: true });
    const tmpPath = `${item.dstPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      fs.writeFileSync(tmpPath, item.content);
      atomicReplaceFile(tmpPath, item.dstPath, { platform });
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // 忽略清理异常，保留原始失败原因
      }
      throw err;
    }
    files.push({ relPath: item.relPath, status: "updated", sha256: item.sha256 });
  }

  return { targetDir, dryRun, files };
}

/**
 * 生成 macOS LaunchAgent plist XML 文本。
 */
export function buildMacosLaunchAgentPlist(config = {}) {
  const label = String(config.label ?? MACOS_LAUNCHD_LABEL).trim() || MACOS_LAUNCHD_LABEL;
  const intervalSeconds = validateIntervalSeconds(config.intervalSeconds ?? MIN_SCHEDULE_INTERVAL_SECONDS);
  const notifyMode = validateNotifyMode(config.notifyMode);
  const relayPolicy = validateRelayPolicy(config.relayPolicy);
  const homeDir = config.homeDir ?? os.homedir();
  const dataDir = config.dataDir ?? path.posix.join(homeDir, ".claude-mem");
  const claudeDir = config.claudeDir;
  const nodePath = String(config.nodePath ?? "").trim();
  if (!isStrictAbsolutePath(nodePath, "darwin")) {
    throw new Error(`nodePath 必须是有效的绝对路径，收到: ${nodePath || "(空)"}`);
  }

  const scriptPath = config.scriptPath ?? path.posix.join(dataDir, "scripts", "health-monitor.mjs");
  const logFile = config.logFile ?? path.posix.join(dataDir, "logs", "health-monitor.log");
  const stderrLogFile = config.stderrLogFile ?? path.posix.join(dataDir, "logs", "health-monitor.stderr.log");
  if (normalizeComparePath(stderrLogFile, "darwin") === normalizeComparePath(logFile, "darwin")) {
    throw new Error("StandardErrorPath 不能与 --log-file 使用相同路径");
  }

  const extraArgs = config.extraArgs ?? buildMonitorExtraArgs({
    logFile,
    relayPolicy,
    notifyMode,
    noAutoPatch: Boolean(config.noAutoPatch),
    dataDir,
    claudeDir,
    homeDir,
    platform: "darwin",
  });
  const programArguments = [nodePath, scriptPath, ...extraArgs];

  const pathDirs = [];
  const seen = new Set();
  for (const dir of [path.posix.dirname(nodePath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      pathDirs.push(dir);
    }
  }
  const envPath = pathDirs.join(":");

  const argLines = programArguments
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argLines,
    "  </array>",
    "  <key>StartInterval</key>",
    `  <integer>${intervalSeconds}</integer>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>HOME</key>",
    `    <string>${escapeXml(homeDir)}</string>`,
    "    <key>PATH</key>",
    `    <string>${escapeXml(envPath)}</string>`,
    "  </dict>",
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(stderrLogFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/**
 * 生成 Windows 任务计划 UTF-16LE（带 BOM）XML 与执行参数。
 */
export function buildWindowsTaskXml(config = {}) {
  const intervalSeconds = validateIntervalSeconds(config.intervalSeconds ?? MIN_SCHEDULE_INTERVAL_SECONDS);
  const launcher = validateLauncher(config.launcher, "win32");
  const notifyMode = validateNotifyMode(config.notifyMode);
  const relayPolicy = validateRelayPolicy(config.relayPolicy);
  const env = config.env ?? process.env;
  const homeDir = config.homeDir ?? os.homedir();
  const dataDir = config.dataDir ?? path.win32.join(homeDir, ".claude-mem");
  const claudeDir = config.claudeDir;
  const nodePath = String(config.nodePath ?? "").trim();
  if (!isStrictAbsolutePath(nodePath, "win32")) {
    throw new Error(`nodePath 必须是有效的 Windows 绝对路径，收到: ${nodePath || "(空)"}`);
  }

  const userId = String(config.userId ?? resolveDefaultWindowsUserId(env)).trim();
  if (!userId) {
    throw new Error("无法确定 Windows 当前用户名（UserId），请检查环境或显式传入");
  }

  const systemRoot = String(config.systemRoot ?? env.SystemRoot ?? env.WINDIR ?? "C:\\Windows").trim() || "C:\\Windows";
  const scriptPath = config.scriptPath ?? path.win32.join(dataDir, "scripts", "health-monitor.mjs");
  const vbsPath = config.vbsPath ?? path.win32.join(dataDir, "scripts", "lib", "run-hidden.vbs");
  const logFile = config.logFile ?? path.win32.join(dataDir, "logs", "health-monitor.log");

  const extraArgs = config.extraArgs ?? buildMonitorExtraArgs({
    logFile,
    relayPolicy,
    notifyMode,
    noAutoPatch: Boolean(config.noAutoPatch),
    dataDir,
    claudeDir,
    homeDir,
    platform: "win32",
  });
  const quotedExtra = formatWindowsExtraArgs(extraArgs);

  let command;
  let argList;
  if (launcher === "vbs") {
    command = path.win32.join(systemRoot, "System32", "wscript.exe");
    argList = [
      "//B",
      "//NoLogo",
      quoteWinArg(vbsPath, true),
      quoteWinArg(nodePath, true),
      quoteWinArg(scriptPath, true),
      ...quotedExtra,
    ];
  } else if (launcher === "conhost") {
    command = path.win32.join(systemRoot, "System32", "conhost.exe");
    argList = [
      "--headless",
      quoteWinArg(nodePath, true),
      quoteWinArg(scriptPath, true),
      ...quotedExtra,
    ];
  } else {
    command = nodePath;
    argList = [
      quoteWinArg(scriptPath, true),
      ...quotedExtra,
    ];
  }

  const argumentsText = argList.join(" ");
  const isoInterval = formatIsoDuration(intervalSeconds);
  const startBoundary = config.startBoundary ?? formatLocalIsoTimestamp((config.nowMs ?? Date.now()) + 60_000);

  const xml = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    "    <Description>claude-mem health monitor and worker cache-key auto-repatch</Description>",
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Repetition>",
    `        <Interval>${isoInterval}</Interval>`,
    "        <StopAtDurationEnd>false</StopAtDurationEnd>",
    "      </Repetition>",
    "      <Enabled>true</Enabled>",
    `      <UserId>${escapeXml(userId)}</UserId>`,
    "    </LogonTrigger>",
    "    <TimeTrigger>",
    "      <Repetition>",
    `        <Interval>${isoInterval}</Interval>`,
    "        <StopAtDurationEnd>false</StopAtDurationEnd>",
    "      </Repetition>",
    `      <StartBoundary>${escapeXml(startBoundary)}</StartBoundary>`,
    "      <Enabled>true</Enabled>",
    "    </TimeTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${escapeXml(userId)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(command)}</Command>`,
    `      <Arguments>${escapeXml(argumentsText)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");

  const buffer = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
  return {
    xml,
    buffer,
    command,
    arguments: argumentsText,
    interval: isoInterval,
    startBoundary,
    userId,
    launcher,
  };
}

/**
 * 安装并启用操作系统定时巡检任务。
 */
export function installSchedule(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathMod = getPathModule(platform);
  const dataDir = options.dataDir ?? pathMod.join(homeDir, ".claude-mem");
  const claudeDir = options.claudeDir;
  const intervalSeconds = validateIntervalSeconds(
    options.intervalSeconds ?? options.interval ?? MIN_SCHEDULE_INTERVAL_SECONDS,
  );
  const notifyMode = validateNotifyMode(options.notifyMode);
  const launcher = validateLauncher(options.launcher, platform);
  const relayPolicy = validateRelayPolicy(options.relayPolicy);
  const noAutoPatch = Boolean(options.noAutoPatch);
  const noDeploy = Boolean(options.noDeploy);
  const dryRun = Boolean(options.dryRun);
  const runCommand = options.runCommand ?? defaultRunCommand;
  const sleepImpl = options.sleepImpl ?? defaultSleepSync;

  const scriptPath = pathMod.join(dataDir, "scripts", "health-monitor.mjs");
  const logFile = pathMod.join(dataDir, "logs", "health-monitor.log");

  if (platform !== "darwin" && platform !== "win32") {
    const extraArgs = buildMonitorExtraArgs({
      logFile,
      relayPolicy,
      notifyMode,
      noAutoPatch,
      dataDir,
      claudeDir,
      homeDir,
      platform,
    });
    const nodeForCron = options.nodePath ? String(options.nodePath).trim() : "node";
    const cronExample = buildLinuxCronExample({
      nodePath: nodeForCron,
      scriptPath,
      extraArgs,
      intervalSeconds,
    });
    const err = new Error(
      `当前平台 (${platform}) 暂不支持自动安装系统定时任务；请运行 crontab -e 手动添加：\n${cronExample}`,
    );
    err.cronExample = cronExample;
    throw err;
  }

  const nodePath = resolveNodeForSchedule(options, platform, homeDir, env);
  const deploy = noDeploy
    ? null
    : deployRuntimeScripts({
        sourceScriptsDir: options.sourceScriptsDir,
        dataDir,
        dryRun,
        platform,
      });

  const customRelayNotice = relayPolicy.isDefault
    ? null
    : "已将自定义 Relay 策略写入定时任务参数；后续修改 Relay 地址后，需重新运行 schedule install 同步后台策略。";

  if (platform === "darwin") {
    const stderrLogFile = path.posix.join(dataDir, "logs", "health-monitor.stderr.log");
    const plistPath = path.posix.join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCHD_LABEL}.plist`);
    const extraArgs = buildMonitorExtraArgs({
      logFile,
      relayPolicy,
      notifyMode,
      noAutoPatch,
      dataDir,
      claudeDir,
      homeDir,
      platform: "darwin",
    });
    const programArguments = [nodePath, scriptPath, ...extraArgs];
    const plistXml = buildMacosLaunchAgentPlist({
      label: MACOS_LAUNCHD_LABEL,
      homeDir,
      dataDir,
      claudeDir,
      nodePath,
      scriptPath,
      logFile,
      stderrLogFile,
      intervalSeconds,
      relayPolicy,
      notifyMode,
      noAutoPatch,
      extraArgs,
    });

    if (dryRun) {
      return {
        installed: false,
        dryRun: true,
        platform: "darwin",
        label: MACOS_LAUNCHD_LABEL,
        plistPath,
        intervalSeconds,
        nodePath,
        scriptPath,
        logFile,
        stderrLogFile,
        args: programArguments,
        relayPolicyFingerprint: relayPolicy.fingerprint,
        customRelayNotice,
        deploy,
        plistXml,
      };
    }

    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const tmpPlist = `${plistPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      fs.writeFileSync(tmpPlist, plistXml, "utf8");
      atomicReplaceFile(tmpPlist, plistPath, { platform: "darwin" });
    } catch (err) {
      try {
        fs.rmSync(tmpPlist, { force: true });
      } catch {
        // 忽略临时文件清理异常
      }
      throw err;
    }

    const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const domain = `gui/${uid}`;
    const serviceTarget = `${domain}/${MACOS_LAUNCHD_LABEL}`;

    const bootoutRes = runCommand("launchctl", ["bootout", serviceTarget]);
    if (bootoutRes.error) {
      throw new Error(`调用 launchctl bootout 失败: ${bootoutRes.error.message}`);
    }

    const enableRes = runCommand("launchctl", ["enable", serviceTarget]);
    if (enableRes.error) {
      throw new Error(`调用 launchctl enable 失败: ${enableRes.error.message}`);
    }

    let bootstrapAttempts = 0;
    let lastBootstrapRes = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      bootstrapAttempts = attempt;
      lastBootstrapRes = runCommand("launchctl", ["bootstrap", domain, plistPath]);
      if (lastBootstrapRes.error) {
        throw new Error(`调用 launchctl bootstrap 失败: ${lastBootstrapRes.error.message}`);
      }
      if (lastBootstrapRes.status === 0) break;
      const errText = `${lastBootstrapRes.stderr || ""} ${lastBootstrapRes.stdout || ""}`.trim();
      const shouldRetry = attempt < 3 && (lastBootstrapRes.status === 5 || MACOS_BOOTSTRAP_RETRY_RE.test(errText));
      if (!shouldRetry) break;
      sleepImpl(200);
    }

    if (!lastBootstrapRes || lastBootstrapRes.status !== 0) {
      const detail = `${lastBootstrapRes?.stderr || ""} ${lastBootstrapRes?.stdout || ""}`.trim()
        || `exit ${lastBootstrapRes?.status}`;
      throw new Error(`加载 macOS LaunchAgent 失败: ${detail}`);
    }

    return {
      installed: true,
      dryRun: false,
      platform: "darwin",
      label: MACOS_LAUNCHD_LABEL,
      plistPath,
      intervalSeconds,
      nodePath,
      scriptPath,
      logFile,
      stderrLogFile,
      args: programArguments,
      relayPolicyFingerprint: relayPolicy.fingerprint,
      customRelayNotice,
      deploy,
      bootstrapAttempts,
    };
  }

  // Windows Task Scheduler
  const systemRoot = String(options.systemRoot ?? env.SystemRoot ?? env.WINDIR ?? "C:\\Windows").trim() || "C:\\Windows";
  const xmlSpec = buildWindowsTaskXml({
    homeDir,
    dataDir,
    claudeDir,
    nodePath,
    scriptPath,
    logFile,
    userId: options.userId,
    systemRoot,
    intervalSeconds,
    launcher,
    relayPolicy,
    notifyMode,
    noAutoPatch,
    nowMs: options.nowMs,
    env,
  });

  if (dryRun) {
    return {
      installed: false,
      dryRun: true,
      platform: "win32",
      taskName: WINDOWS_TASK_NAME,
      launcher,
      intervalSeconds,
      nodePath,
      scriptPath,
      logFile,
      command: xmlSpec.command,
      arguments: xmlSpec.arguments,
      userId: xmlSpec.userId,
      relayPolicyFingerprint: relayPolicy.fingerprint,
      customRelayNotice,
      deploy,
      xml: xmlSpec.xml,
    };
  }

  fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true });
  const tmpXmlPath = path.join(
    os.tmpdir(),
    `claude-mem-task-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.xml`,
  );
  const schtasksBin = path.win32.join(systemRoot, "System32", "schtasks.exe");
  try {
    fs.writeFileSync(tmpXmlPath, xmlSpec.buffer, { mode: 0o600 });
    const createRes = runCommand(schtasksBin, [
      "/Create",
      "/TN",
      WINDOWS_TASK_NAME,
      "/XML",
      tmpXmlPath,
      "/F",
    ]);
    if (createRes.error) {
      throw new Error(`调用 schtasks.exe 失败: ${createRes.error.message}`);
    }
    if (createRes.status !== 0) {
      const detail = `${createRes.stderr || ""} ${createRes.stdout || ""}`.trim() || `exit ${createRes.status}`;
      throw new Error(`安装 Windows 计划任务失败: ${detail}`);
    }
  } finally {
    try {
      fs.rmSync(tmpXmlPath, { force: true });
    } catch {
      // 忽略清理异常
    }
  }

  return {
    installed: true,
    dryRun: false,
    platform: "win32",
    taskName: WINDOWS_TASK_NAME,
    launcher,
    intervalSeconds,
    nodePath,
    scriptPath,
    logFile,
    command: xmlSpec.command,
    arguments: xmlSpec.arguments,
    userId: xmlSpec.userId,
    relayPolicyFingerprint: relayPolicy.fingerprint,
    customRelayNotice,
    deploy,
  };
}

/**
 * 停止并移除操作系统定时巡检任务，不触碰补丁与备份。
 */
export function uninstallSchedule(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const runCommand = options.runCommand ?? defaultRunCommand;

  if (platform !== "darwin" && platform !== "win32") {
    throw new Error(`当前平台 (${platform}) 暂不支持自动卸载系统定时任务；请运行 crontab -e 手动删除对应条目。`);
  }

  if (platform === "darwin") {
    const plistPath = path.posix.join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCHD_LABEL}.plist`);
    const exists = fs.existsSync(plistPath);

    if (dryRun) {
      return {
        uninstalled: false,
        dryRun: true,
        platform: "darwin",
        label: MACOS_LAUNCHD_LABEL,
        plistPath,
        exists,
        alreadyAbsent: !exists,
      };
    }

    const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const serviceTarget = `gui/${uid}/${MACOS_LAUNCHD_LABEL}`;
    const bootoutRes = runCommand("launchctl", ["bootout", serviceTarget]);
    if (bootoutRes.error) {
      throw new Error(`调用 launchctl bootout 失败: ${bootoutRes.error.message}`);
    }

    if (exists) {
      fs.rmSync(plistPath, { force: true });
    }
    const uninstalled = exists || bootoutRes.status === 0;
    return {
      uninstalled,
      alreadyAbsent: !uninstalled,
      dryRun: false,
      platform: "darwin",
      label: MACOS_LAUNCHD_LABEL,
      plistPath,
    };
  }

  // Windows Task Scheduler
  if (dryRun) {
    return {
      uninstalled: false,
      dryRun: true,
      platform: "win32",
      taskName: WINDOWS_TASK_NAME,
    };
  }

  const systemRoot = String(options.systemRoot ?? env.SystemRoot ?? env.WINDIR ?? "C:\\Windows").trim() || "C:\\Windows";
  const schtasksBin = path.win32.join(systemRoot, "System32", "schtasks.exe");
  const delRes = runCommand(schtasksBin, ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]);
  if (delRes.error) {
    throw new Error(`调用 schtasks.exe 失败: ${delRes.error.message}`);
  }
  if (delRes.status === 0) {
    return {
      uninstalled: true,
      alreadyAbsent: false,
      dryRun: false,
      platform: "win32",
      taskName: WINDOWS_TASK_NAME,
    };
  }

  const detail = `${delRes.stderr || ""} ${delRes.stdout || ""}`.trim();
  if (TASK_NOT_FOUND_RE.test(detail)) {
    return {
      uninstalled: false,
      alreadyAbsent: true,
      dryRun: false,
      platform: "win32",
      taskName: WINDOWS_TASK_NAME,
    };
  }
  throw new Error(`卸载 Windows 计划任务失败: ${detail || `exit ${delRes.status}`}`);
}

function parseMacosLaunchctlPrint(stdout) {
  const text = String(stdout ?? "");
  const stateMatch = /^\s*state = ([^\r\n]+)$/m.exec(text);
  const runsMatch = /^\s*runs = (\d+)$/m.exec(text);
  const exitMatch = /^\s*last exit code = (-?\d+)$/m.exec(text);
  return {
    state: stateMatch ? stateMatch[1].trim() : "loaded",
    runs: runsMatch ? Number(runsMatch[1]) : null,
    lastExitCode: exitMatch ? Number(exitMatch[1]) : null,
  };
}

function parseWindowsTaskXmlConfig(xmlText) {
  const clean = String(xmlText ?? "").replace(/^\uFEFF/, "");
  const commandMatch = /<Command>([\s\S]*?)<\/Command>/i.exec(clean);
  const argsMatch = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(clean);
  const intervalMatch = /<Interval>([^<]+)<\/Interval>/i.exec(clean);

  const command = commandMatch ? unescapeXml(commandMatch[1].trim()) : null;
  const argumentsRaw = argsMatch ? unescapeXml(argsMatch[1].trim()) : "";
  const intervalSeconds = intervalMatch ? parseIsoDurationSeconds(intervalMatch[1]) : null;
  const tokens = splitWindowsArgs(argumentsRaw);

  let launcher = "direct";
  let nodePath = command;
  let scriptPath = null;
  let monitorExtra = [];

  const cmdBase = command ? path.win32.basename(command).toLowerCase() : "";
  if (cmdBase === "wscript.exe") {
    launcher = "vbs";
    let idx = 0;
    while (idx < tokens.length && tokens[idx].startsWith("//")) idx += 1;
    // 跳过 run-hidden.vbs
    if (idx < tokens.length && tokens[idx].toLowerCase().endsWith(".vbs")) idx += 1;
    nodePath = tokens[idx] ?? null;
    scriptPath = tokens[idx + 1] ?? null;
    monitorExtra = tokens.slice(idx + 2);
  } else if (cmdBase === "conhost.exe") {
    launcher = "conhost";
    let idx = 0;
    while (idx < tokens.length && tokens[idx].startsWith("--")) idx += 1;
    nodePath = tokens[idx] ?? null;
    scriptPath = tokens[idx + 1] ?? null;
    monitorExtra = tokens.slice(idx + 2);
  } else {
    scriptPath = tokens[0] ?? null;
    monitorExtra = tokens.slice(1);
  }

  const parsedOpts = extractMonitorOptionsFromArgs(monitorExtra);
  return {
    command,
    arguments: argumentsRaw,
    intervalSeconds,
    launcher,
    nodePath,
    scriptPath,
    args: [nodePath, scriptPath, ...monitorExtra].filter(Boolean),
    ...parsedOpts,
  };
}

function queryWindowsTaskRuntime(runCommand) {
  const psScript = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ErrorActionPreference = 'Stop'",
    `$t = Get-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}'`,
    `$i = Get-ScheduledTaskInfo -TaskName '${WINDOWS_TASK_NAME}'`,
    "[PSCustomObject]@{",
    "  state = [string]$t.State",
    "  lastRunTime = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 1999) { $i.LastRunTime.ToString('o') } else { $null }",
    "  nextRunTime = if ($i.NextRunTime -and $i.NextRunTime.Year -gt 1999) { $i.NextRunTime.ToString('o') } else { $null }",
    "  lastTaskResult = $i.LastTaskResult",
    "} | ConvertTo-Json -Compress",
  ].join("\n");

  const psArgs = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript];
  let res = runCommand("powershell.exe", psArgs);
  if (res.error && res.error.code === "ENOENT") {
    res = runCommand("pwsh", psArgs);
  }
  if (res.error) {
    throw new Error(`查询 Windows 计划任务运行态失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = `${res.stderr || ""} ${res.stdout || ""}`.trim() || `exit ${res.status}`;
    throw new Error(`查询 Windows 计划任务运行态失败: ${detail}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(String(res.stdout ?? "").trim());
  } catch (err) {
    throw new Error(`解析 Windows 计划任务运行态 JSON 失败: ${err.message}`);
  }
  return {
    state: typeof parsed?.state === "string" ? parsed.state : "Unknown",
    lastRunTime: parsed?.lastRunTime ?? null,
    nextRunTime: parsed?.nextRunTime ?? null,
    lastTaskResult: typeof parsed?.lastTaskResult === "number" ? parsed.lastTaskResult : null,
  };
}

/**
 * 查询操作系统定时巡检任务的安装配置与运行状态。
 */
export function getScheduleStatus(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathMod = getPathModule(platform);
  const dataDir = options.dataDir ?? pathMod.join(homeDir, ".claude-mem");
  const runCommand = options.runCommand ?? defaultRunCommand;

  if (platform !== "darwin" && platform !== "win32") {
    const scriptPath = path.posix.join(dataDir, "scripts", "health-monitor.mjs");
    const logFile = path.posix.join(dataDir, "logs", "health-monitor.log");
    const cronExample = buildLinuxCronExample({
      nodePath: options.nodePath || "node",
      scriptPath,
      extraArgs: ["--log-file", logFile],
    });
    return {
      supported: false,
      platform,
      installed: false,
      loaded: false,
      cronExample,
    };
  }

  if (platform === "darwin") {
    const plistPath = path.posix.join(homeDir, "Library", "LaunchAgents", `${MACOS_LAUNCHD_LABEL}.plist`);
    const installed = fs.existsSync(plistPath);
    let intervalSeconds = null;
    let nodePath = null;
    let scriptPath = null;
    let stderrLogFile = null;
    let args = [];
    let parsedOpts = {
      logFile: null,
      relay: null,
      notifyMode: "auto",
      noAutoPatch: false,
      dataDir: null,
      claudeDir: null,
    };

    if (installed) {
      const plutilRes = runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath]);
      if (plutilRes.error || plutilRes.status !== 0) {
        const detail = plutilRes.error?.message || `${plutilRes.stderr || ""} ${plutilRes.stdout || ""}`.trim();
        throw new Error(`解析 LaunchAgent plist 失败: ${detail}`);
      }
      let plistJson;
      try {
        plistJson = JSON.parse(String(plutilRes.stdout ?? ""));
      } catch (err) {
        throw new Error(`解析 LaunchAgent plist JSON 失败: ${err.message}`);
      }
      args = Array.isArray(plistJson.ProgramArguments) ? plistJson.ProgramArguments : [];
      nodePath = args[0] ?? null;
      scriptPath = args[1] ?? null;
      intervalSeconds = typeof plistJson.StartInterval === "number" ? plistJson.StartInterval : null;
      stderrLogFile = typeof plistJson.StandardErrorPath === "string" ? plistJson.StandardErrorPath : null;
      parsedOpts = extractMonitorOptionsFromArgs(args.slice(2));
    }

    const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const printRes = runCommand("launchctl", ["print", `gui/${uid}/${MACOS_LAUNCHD_LABEL}`]);
    if (printRes.error) {
      throw new Error(`调用 launchctl print 失败: ${printRes.error.message}`);
    }

    let loaded = false;
    let state = "not_loaded";
    let runs = null;
    let lastExitCode = null;
    if (printRes.status === 0) {
      loaded = true;
      const runtime = parseMacosLaunchctlPrint(printRes.stdout);
      state = runtime.state;
      runs = runtime.runs;
      lastExitCode = runtime.lastExitCode;
    }

    return {
      supported: true,
      platform: "darwin",
      label: MACOS_LAUNCHD_LABEL,
      plistPath,
      installed,
      loaded,
      state,
      lastExitCode,
      runs,
      intervalSeconds,
      nodePath,
      scriptPath,
      stderrLogFile,
      args,
      ...parsedOpts,
    };
  }

  // Windows Task Scheduler
  const systemRoot = String(options.systemRoot ?? env.SystemRoot ?? env.WINDIR ?? "C:\\Windows").trim() || "C:\\Windows";
  const schtasksBin = path.win32.join(systemRoot, "System32", "schtasks.exe");
  const queryRes = runCommand(schtasksBin, ["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"]);
  if (queryRes.error) {
    throw new Error(`调用 schtasks.exe 失败: ${queryRes.error.message}`);
  }
  if (queryRes.status !== 0) {
    const detail = `${queryRes.stderr || ""} ${queryRes.stdout || ""}`.trim();
    if (TASK_NOT_FOUND_RE.test(detail)) {
      return {
        supported: true,
        platform: "win32",
        taskName: WINDOWS_TASK_NAME,
        installed: false,
        loaded: false,
        state: "not_installed",
        lastRunTime: null,
        nextRunTime: null,
        lastTaskResult: null,
        intervalSeconds: null,
        launcher: null,
        nodePath: null,
        scriptPath: null,
        logFile: null,
        relay: null,
        args: [],
      };
    }
    throw new Error(`查询 Windows 计划任务失败: ${detail || `exit ${queryRes.status}`}`);
  }

  const xmlConfig = parseWindowsTaskXmlConfig(queryRes.stdout);
  const runtime = queryWindowsTaskRuntime(runCommand);
  return {
    supported: true,
    platform: "win32",
    taskName: WINDOWS_TASK_NAME,
    installed: true,
    loaded: runtime.state !== "Disabled",
    ...runtime,
    ...xmlConfig,
  };
}
