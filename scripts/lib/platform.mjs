/**
 * 提供 macOS 与 Windows 跨平台基础能力。
 * 涵盖进程探查、路径归一、原子文件替换、通知发送与日志轮转。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS_RETRY_DELAYS_MS = [50, 100, 200, 400];
const TERMINAL_NOTIFIER_RETRY_DELAY_MS = 500;
const RETRYABLE_TERMINAL_NOTIFIER_STATUSES = new Set([3, 4, 5]);
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_LOG_KEEP_FILES = 3;
const WINDOWS_TOAST_AUMID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
const ALLOWED_NOTIFIER_URL_PROTOCOLS = new Set(["file:", "http:", "https:"]);

// 使用 SharedArrayBuffer 做无忙等同步退避等待。
function syncSleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, Math.trunc(ms));
}

// 按目标平台返回对应路径工具模块。
function getPathModule(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

// 在 Windows 上按大小写不敏感读取环境变量。
function getEnvCaseInsensitive(env, names) {
  if (!env || typeof env !== "object") return "";
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (wanted.has(key.toLowerCase()) && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/**
 * 解析文件的真实规范路径，优先展开 Windows 8.3 短路径。
 * @param {string} filePath 文件路径。
 * @returns {string}
 */
export function resolveCanonicalPath(filePath) {
  if (typeof fs.realpathSync.native === "function") {
    try {
      return fs.realpathSync.native(filePath);
    } catch {
      // 底层原生解析失败时退回标准 realpathSync。
    }
  }
  return fs.realpathSync(filePath);
}

/**
 * 归一化用于比较和查表的路径键。
 * Windows 下统一盘符与目录大小写及斜杠方向。
 * @param {string} filePath 原始路径。
 * @param {string} [platform] 目标平台，默认取当前进程平台。
 * @returns {string}
 */
export function normalizePathKey(filePath, platform = process.platform) {
  if (typeof filePath !== "string" || !filePath) return "";
  const pathMod = getPathModule(platform);
  const normalized = pathMod.normalize(filePath);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * 判断当前模块是否为命令行直接入口。
 * @param {string} importMetaUrl 当前模块的 import.meta.url。
 * @param {string} [argv1] 入口脚本路径，默认取 process.argv[1]。
 * @param {string} [platform] 目标平台。
 * @returns {boolean}
 */
export function isMainModule(importMetaUrl, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1 || typeof argv1 !== "string") return false;
  const pathMod = getPathModule(platform);
  let modPath;
  try {
    modPath = fileURLToPath(importMetaUrl);
  } catch {
    return false;
  }
  let resolvedMod = pathMod.resolve(modPath);
  let resolvedArgv = pathMod.resolve(argv1);
  try {
    resolvedMod = resolveCanonicalPath(resolvedMod);
  } catch {
    // 路径不存在时保留绝对路径。
  }
  try {
    resolvedArgv = resolveCanonicalPath(resolvedArgv);
  } catch {
    // 路径不存在时保留绝对路径。
  }
  return normalizePathKey(resolvedArgv, platform) === normalizePathKey(resolvedMod, platform);
}

/**
 * 检查指定 PID 进程是否仍在运行。
 * @param {number} pid 进程号。
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * 按平台查询指定 PID 的完整启动命令行。
 * 区分进程已退出与探查超时/执行失败，防止误判守护进程已停止。
 * @param {number} pid 目标进程号。
 * @param {object} [options] 平台、超时和命令执行器覆盖项。
 * @returns {{ ok: boolean, commandLine: string | null, probeFailed: boolean, error: string | null }}
 */
export function getProcessCommandLine(pid, options = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { ok: false, commandLine: null, probeFailed: true, error: "PID 必须为正整数" };
  }

  const platform = options.platform ?? process.platform;
  const execFile = options.execFile ?? execFileSync;

  if (platform === "win32") {
    const timeout = options.timeoutMs ?? 12_000;
    const psScript = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
      "$ErrorActionPreference = 'Stop';",
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop;`,
      "if ($p -and $p.CommandLine) { [Console]::Out.Write($p.CommandLine) }",
    ].join(" ");
    const args = ["-NoProfile", "-NonInteractive", "-Command", psScript];
    const execOpts = {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      windowsHide: true,
    };

    const shells = ["powershell.exe", "pwsh.exe"];
    let lastError = null;
    for (let i = 0; i < shells.length; i += 1) {
      try {
        const out = execFile(shells[i], args, execOpts);
        const trimmed = String(out ?? "").trim();
        return { ok: true, commandLine: trimmed || null, probeFailed: false, error: null };
      } catch (err) {
        lastError = err;
        if (err?.code === "ENOENT" && i + 1 < shells.length) {
          continue;
        }
        break;
      }
    }
    return {
      ok: false,
      commandLine: null,
      probeFailed: true,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    };
  }

  const timeout = options.timeoutMs ?? 3_000;
  try {
    const out = execFile("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
    const trimmed = String(out ?? "").trim();
    return { ok: true, commandLine: trimmed || null, probeFailed: false, error: null };
  } catch (err) {
    const stdoutEmpty = !String(err?.stdout ?? "").trim();
    const stderrEmpty = !String(err?.stderr ?? "").trim();
    if (err?.status === 1 && !err?.killed && stdoutEmpty && stderrEmpty) {
      return { ok: true, commandLine: null, probeFailed: false, error: null };
    }
    return {
      ok: false,
      commandLine: null,
      probeFailed: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 从守护进程命令行提取 bun 绝对路径与 worker-service.cjs 路径。
 * 兼容 POSIX 与 Windows 的引号、空格、正斜杠、UNC 路径及前置位置参数。
 * @param {string} commandLine 进程命令行文本。
 * @returns {{ bunPath: string | null, workerPath: string | null }}
 */
export function parseDaemonCommandLine(commandLine) {
  if (typeof commandLine !== "string" || !commandLine.trim()) {
    return { bunPath: null, workerPath: null };
  }
  const trimmed = commandLine.trim();

  let firstToken = null;
  let afterFirst = "";
  if (trimmed.startsWith('"')) {
    const quotedFirst = /^"([^"\r\n]+)"(.*)$/.exec(trimmed);
    if (quotedFirst) {
      firstToken = quotedFirst[1];
      afterFirst = quotedFirst[2];
    }
  } else {
    // 优先识别未加引号但含空格的绝对 bun/bun.exe 路径，避免被首个空格截断。
    const spacedAbsBun = /^((?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])[^"\r\n]*?[\\/]bun(?:\.exe)?)(?=\s|$)(.*)$/i.exec(trimmed);
    if (
      spacedAbsBun
      && !/\s(?:--|-\w|\/|[A-Za-z]:[\\/]|\\\\)/.test(spacedAbsBun[1])
    ) {
      firstToken = spacedAbsBun[1];
      afterFirst = spacedAbsBun[2];
    } else {
      const plainFirst = /^(\S+)(.*)$/.exec(trimmed);
      if (plainFirst) {
        firstToken = plainFirst[1];
        afterFirst = plainFirst[2];
      }
    }
  }

  const isAbsBun = firstToken
    && (
      /^\/.*\/bun$/.test(firstToken)
      || /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]).*[\\/]bun(?:\.exe)?$/i.test(firstToken)
    );
  const bunPath = isAbsBun ? firstToken : null;

  let workerPath = null;
  const quotedWorker = /"((?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])[^"\r\n]*?[\\/]worker-service\.cjs)"/i.exec(afterFirst);
  if (quotedWorker) {
    workerPath = quotedWorker[1];
  }

  if (!workerPath) {
    const endMatch = /[\\/]worker-service\.cjs(?=\s|$)/i.exec(afterFirst);
    if (endMatch) {
      const candidateEnd = endMatch.index + endMatch[0].length;
      const prefix = afterFirst.slice(0, candidateEnd);
      const absStartRe = /(?:^|\s)((?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]))/g;
      let rightmostStart = -1;
      for (const m of prefix.matchAll(absStartRe)) {
        rightmostStart = m.index + (m[0].length - m[1].length);
      }
      if (rightmostStart !== -1) {
        const candidate = prefix.slice(rightmostStart);
        if (!candidate.includes('"') && !/\s--?[A-Za-z]/.test(candidate)) {
          workerPath = candidate;
        }
      }
    }
  }

  return { bunPath, workerPath };
}

// 从环境变量对象中合并读取 PATH（兼容 Windows 的 Path/PATH 变体）。
function readMergedPathEnv(env, platform) {
  if (!env || typeof env !== "object") return "";
  if (platform !== "win32") return String(env.PATH ?? "");
  const parts = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string" && value) {
      parts.push(value);
    }
  }
  return parts.join(";");
}

// 去除 Windows PATH 目录分片外层可能存在的成对双引号。
function stripOuterQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

// 校验候选路径是否为绝对路径且指向可访问的普通文件。
function isUsableBinaryFile(candidate, { platform, pathMod, statSync, accessSync }) {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed || !pathMod.isAbsolute(trimmed)) return false;
  try {
    const stat = statSync(trimmed);
    if (!stat.isFile()) return false;
    const mode = platform === "win32" ? fs.constants.R_OK : fs.constants.X_OK;
    accessSync(trimmed, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * 查找可用的 bun 可执行文件绝对路径。
 * 依次检查活跃进程、环境变量、常见安装目录与 PATH，拒绝相对路径和目录。
 * @param {object} [options] 平台、目录与文件系统覆盖项。
 * @returns {string | null}
 */
export function resolveBunBinary(options = {}) {
  const platform = options.platform ?? process.platform;
  const pathMod = getPathModule(platform);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const statSync = options.statSync ?? fs.statSync;
  const accessSync = options.accessSync ?? fs.accessSync;
  const delimiter = platform === "win32" ? ";" : ":";
  const binName = platform === "win32" ? "bun.exe" : "bun";

  const envBun = options.envBunPath !== undefined
    ? options.envBunPath
    : getEnvCaseInsensitive(env, ["CLAUDE_MEM_BUN_PATH"]);
  const candidates = [options.activeBunPath, envBun];

  if (platform === "win32") {
    candidates.push(pathMod.join(homeDir, ".bun", "bin", "bun.exe"));
    const localAppData = getEnvCaseInsensitive(env, ["LOCALAPPDATA"]);
    if (localAppData) {
      candidates.push(pathMod.join(localAppData, "bun", "bin", "bun.exe"));
    }
    candidates.push(pathMod.join(homeDir, "scoop", "shims", "bun.exe"));
    candidates.push("C:\\ProgramData\\chocolatey\\bin\\bun.exe");
  } else {
    candidates.push(
      pathMod.join(homeDir, ".bun", "bin", "bun"),
      "/opt/homebrew/bin/bun",
      "/usr/local/bin/bun",
    );
  }

  const rawPathEnv = options.envPath !== undefined ? options.envPath : readMergedPathEnv(env, platform);
  if (typeof rawPathEnv === "string" && rawPathEnv) {
    for (const dir of rawPathEnv.split(delimiter)) {
      const cleanDir = platform === "win32" ? stripOuterQuotes(dir) : dir.trim();
      if (cleanDir) candidates.push(pathMod.join(cleanDir, binName));
    }
  }

  const seen = new Set();
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== "string") continue;
    const candidate = rawCandidate.trim();
    if (!candidate) continue;
    const key = normalizePathKey(candidate, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isUsableBinaryFile(candidate, { platform, pathMod, statSync, accessSync })) {
      return candidate;
    }
  }
  return null;
}

// 执行 node -v 验证其主版本满足 >= 20。
function probeNodeMajorVersion(nodePath, execFile) {
  try {
    const raw = String(execFile(nodePath, ["-v"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    }) ?? "").trim();
    const match = /^v(\d+)\./.exec(raw);
    if (!match) return { ok: false, version: raw || null };
    return { ok: Number.parseInt(match[1], 10) >= 20, version: raw };
  } catch {
    return { ok: false, version: null };
  }
}

/**
 * 探测主版本大于等于 20 的稳定 Node 绝对路径。
 * 优先使用跨升级稳定的 shim 或系统安装路径，最后兜底校验当前进程路径。
 * @param {object} [options] 平台、显式路径与命令执行器覆盖项。
 * @returns {{ nodePath: string, version: string, source: string }}
 */
export function resolveStableNodeBinary(options = {}) {
  const platform = options.platform ?? process.platform;
  const pathMod = getPathModule(platform);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const execFile = options.execFile ?? execFileSync;
  const statSync = options.statSync ?? fs.statSync;
  const accessSync = options.accessSync ?? fs.accessSync;
  const fallbackExecPath = options.execPath ?? process.execPath;

  if (options.nodePath !== undefined && options.nodePath !== null) {
    const explicitPath = typeof options.nodePath === "string" ? options.nodePath.trim() : "";
    if (!explicitPath) {
      throw new Error("指定的 --node-path 不能为空");
    }
    if (!isUsableBinaryFile(explicitPath, { platform, pathMod, statSync, accessSync })) {
      throw new Error(`指定的 Node 路径不存在或不可执行: ${explicitPath}`);
    }
    const probe = probeNodeMajorVersion(explicitPath, execFile);
    if (!probe.ok) {
      throw new Error(`指定的 Node 版本不满足 >= 20 要求（当前: ${probe.version || "未知"}）: ${explicitPath}`);
    }
    return { nodePath: explicitPath, version: probe.version, source: "cli" };
  }

  const candidates = [];
  const envNodePath = getEnvCaseInsensitive(env, ["CLAUDE_MEM_NODE_PATH"]);
  if (envNodePath) {
    candidates.push({ path: envNodePath, source: "env" });
  }

  if (platform === "win32") {
    const localAppData = getEnvCaseInsensitive(env, ["LOCALAPPDATA"]);
    if (localAppData) {
      candidates.push({ path: pathMod.join(localAppData, "Volta", "bin", "node.exe"), source: "volta" });
    }
    candidates.push({ path: "C:\\Program Files\\nodejs\\node.exe", source: "system" });
    candidates.push({ path: pathMod.join(homeDir, "scoop", "shims", "node.exe"), source: "scoop" });
    const nvmSymlink = getEnvCaseInsensitive(env, ["NVM_SYMLINK"]);
    if (nvmSymlink) {
      candidates.push({ path: pathMod.join(nvmSymlink, "node.exe"), source: "nvm" });
    }
  } else {
    candidates.push(
      { path: pathMod.join(homeDir, ".volta", "bin", "node"), source: "volta" },
      { path: "/opt/homebrew/bin/node", source: "homebrew" },
      { path: "/usr/local/bin/node", source: "usr-local" },
      { path: pathMod.join(homeDir, ".asdf", "shims", "node"), source: "asdf" },
      { path: pathMod.join(homeDir, ".local", "share", "mise", "shims", "node"), source: "mise" },
    );
  }

  const seen = new Set();
  for (const item of candidates) {
    if (typeof item.path !== "string") continue;
    const candidate = item.path.trim();
    if (!candidate) continue;
    const key = normalizePathKey(candidate, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isUsableBinaryFile(candidate, { platform, pathMod, statSync, accessSync })) continue;
    const probe = probeNodeMajorVersion(candidate, execFile);
    if (probe.ok) {
      return { nodePath: candidate, version: probe.version, source: item.source };
    }
  }

  const fallbackPath = typeof fallbackExecPath === "string" ? fallbackExecPath.trim() : "";
  if (!isUsableBinaryFile(fallbackPath, { platform, pathMod, statSync, accessSync })) {
    throw new Error(`未找到可用的 Node >= 20 可执行文件（兜底路径不可用: ${fallbackPath || "空"}）`);
  }
  const fallbackProbe = probeNodeMajorVersion(fallbackPath, execFile);
  if (!fallbackProbe.ok) {
    throw new Error(
      `未找到满足 >= 20 要求的 Node（当前兜底版本: ${fallbackProbe.version || "未知"}，路径: ${fallbackPath}）`,
    );
  }
  return {
    nodePath: fallbackPath,
    version: fallbackProbe.version,
    source: "current",
  };
}

/**
 * 构造跨平台子进程环境变量并去重合并 PATH。
 * Windows 下清理大小写重复键，并同步写入 HOME 与 USERPROFILE。
 * @param {object} [options] 平台、主目录、基础环境与前置目录列表。
 * @returns {NodeJS.ProcessEnv}
 */
export function buildSubprocessEnv(options = {}) {
  const platform = options.platform ?? process.platform;
  const delimiter = platform === "win32" ? ";" : ":";
  const baseEnv = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const extraPaths = Array.isArray(options.extraPaths) ? options.extraPaths : [];

  const result = {};
  const rawExistingPaths = [];
  for (const [key, value] of Object.entries(baseEnv)) {
    const lowerKey = key.toLowerCase();
    if (platform === "win32" && lowerKey === "path") {
      if (typeof value === "string" && value) rawExistingPaths.push(value);
      continue;
    }
    if (platform === "win32" && (lowerKey === "home" || lowerKey === "userprofile")) {
      continue;
    }
    if (platform !== "win32" && key === "PATH") {
      if (typeof value === "string" && value) rawExistingPaths.push(value);
      continue;
    }
    result[key] = value;
  }

  const allSegments = [
    ...extraPaths,
    ...rawExistingPaths.flatMap((entry) => entry.split(delimiter)),
  ];

  const deduped = [];
  const seen = new Set();
  for (const segment of allSegments) {
    if (typeof segment !== "string") continue;
    const trimmed = platform === "win32" ? stripOuterQuotes(segment) : segment.trim();
    if (!trimmed) continue;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
  }

  if (deduped.length === 0 && platform !== "win32") {
    deduped.push("/usr/bin", "/bin", "/usr/sbin", "/sbin");
  }

  result.HOME = homeDir;
  if (platform === "win32") {
    result.USERPROFILE = homeDir;
  }
  result.PATH = deduped.join(delimiter);
  return result;
}

/**
 * 原子替换目标文件，在 Windows 下对锁冲突做退避重试。
 * @param {string} tmpPath 临时源文件路径。
 * @param {string} targetPath 目标文件路径。
 * @param {object} [options] 平台、退避休眠与清理控制选项。
 */
export function atomicReplaceFile(tmpPath, targetPath, options = {}) {
  const platform = options.platform ?? process.platform;
  const renameSync = options.renameSync ?? fs.renameSync;
  const chmodSync = options.chmodSync ?? fs.chmodSync;
  const rmSync = options.rmSync ?? fs.rmSync;
  const sleepMs = options.sleepMs ?? syncSleepMs;
  const cleanupTmpOnError = options.cleanupTmpOnError !== false;

  const maxAttempts = platform === "win32" ? WINDOWS_RETRY_DELAYS_MS.length + 1 : 1;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastError = err;
      const code = err?.code;
      const retryable = platform === "win32"
        && (code === "EBUSY" || code === "EPERM" || code === "EACCES")
        && attempt < WINDOWS_RETRY_DELAYS_MS.length;
      if (!retryable) break;

      if (code === "EPERM" || code === "EACCES") {
        try {
          chmodSync(targetPath, 0o666);
        } catch {
          // 忽略无法清除只读属性的场景，继续按计划退避重试。
        }
      }
      sleepMs(WINDOWS_RETRY_DELAYS_MS[attempt]);
    }
  }

  if (cleanupTmpOnError) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // 忽略临时文件清理异常，保留原始替换错误。
    }
  }
  throw lastError;
}

/**
 * 原子写入格式化后的 JSON 文件。
 * @param {string} filePath 目标 JSON 文件路径。
 * @param {unknown} data 待序列化数据。
 * @param {object} [options] 平台与原子替换选项。
 */
export function writeJsonAtomic(filePath, data, options = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略临时文件清理失败。
    }
    throw err;
  }
  atomicReplaceFile(tmpPath, filePath, options);
}

/**
 * 在日志文件达到大小阈值时执行轮转，保留指定份数历史文件。
 * 先暂存活跃日志再挪移历史备份，避免锁冲突时误删已有备份。
 * @param {string} logPath 日志文件路径。
 * @param {object} [options] 阈值、保留份数与替换选项。
 * @returns {{ rotated: boolean, error?: string }}
 */
export function rotateLogIfNeeded(logPath, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const keepFiles = options.keepFiles ?? DEFAULT_LOG_KEEP_FILES;

  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { rotated: false, error: "日志轮转阈值 maxBytes 必须为正数" };
  }
  if (!Number.isSafeInteger(keepFiles) || keepFiles < 1) {
    return { rotated: false, error: "日志保留份数 keepFiles 必须为正整数" };
  }

  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { rotated: false };
    return { rotated: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (!stat.isFile() || stat.size < maxBytes) {
    return { rotated: false };
  }

  const replaceOpts = { ...options, cleanupTmpOnError: false };
  const stagedPath = `${logPath}.rotating.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;

  // 先将当前活跃日志移至暂存名；若原文件被锁立即退出，不触碰任何历史备份。
  try {
    atomicReplaceFile(logPath, stagedPath, replaceOpts);
  } catch (err) {
    return { rotated: false, error: err instanceof Error ? err.message : String(err) };
  }

  try {
    for (let i = keepFiles - 1; i >= 1; i -= 1) {
      const src = `${logPath}.${i}`;
      const dst = `${logPath}.${i + 1}`;
      if (fs.existsSync(src)) {
        atomicReplaceFile(src, dst, replaceOpts);
      }
    }
    atomicReplaceFile(stagedPath, `${logPath}.1`, replaceOpts);
    return { rotated: true };
  } catch (err) {
    // 轮转中途失败时尽力把暂存日志恢复原名，避免丢失日志内容。
    if (fs.existsSync(stagedPath) && !fs.existsSync(logPath)) {
      try {
        fs.renameSync(stagedPath, logPath);
      } catch {
        // 忽略恢复失败，保留原始轮转错误。
      }
    }
    return { rotated: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 构造安全的 macOS osascript 参数数组，避免脚本注入。
 * @param {{ title?: string, subtitle?: string, body?: string, sound?: string }} [payload] 通知内容。
 * @returns {string[]}
 */
export function buildOsascriptArgs(payload = {}) {
  const { title, subtitle, body, sound = "Basso" } = payload ?? {};
  const script = [
    "on run argv",
    "set nTitle to item 1 of argv",
    "set nSubtitle to item 2 of argv",
    "set nBody to item 3 of argv",
    "set nSound to item 4 of argv",
    "display notification nBody with title nTitle subtitle nSubtitle sound name nSound",
    "end run",
  ].join("\n");
  return [
    "-e",
    script,
    "--",
    String(title ?? "claude-mem"),
    String(subtitle ?? ""),
    String(body ?? ""),
    String(sound ?? "Basso"),
  ];
}

// 避免以连字符开头的文本被 terminal-notifier 误判为命令行选项。
function sanitizeTerminalNotifierValue(value) {
  const text = String(value ?? "");
  return text.startsWith("-") ? ` ${text}` : text;
}

// 将 POSIX 绝对路径按平台无关方式转为标准 file:// URL，兼容 Windows 宿主机测试。
function posixPathToFileUrl(rawPath) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || !path.posix.isAbsolute(trimmed)) {
    return "";
  }
  const normalized = path.posix.resolve(trimmed).replace(/^\/+/, "/");
  const encoded = normalized
    .split("/")
    .map((seg, idx) => (idx === 0 ? "" : encodeURIComponent(seg)))
    .join("/");
  return `file://${encoded}`;
}

// 校验并规范化通知点击打开 URL，仅放行安全协议且拒绝前导连字符和控制字符。
function normalizeTerminalNotifierOpenUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (!ALLOWED_NOTIFIER_URL_PROTOCOLS.has(parsed.protocol)) return "";
  return parsed.toString();
}

// 脱敏并规整回退原因中的凭据与空白字符。
function redactFallbackText(text) {
  return String(text ?? "")
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 ***")
    .replace(/\b(?:ocx_data_|sk[-_]|AIza)[A-Za-z0-9_-]{8,}\b/g, "***")
    .replace(/(["']?)\b(api[_-]?key|token|secret|password)\1(\s*[:=]\s*)(["']?)[^\s"',;&}]+\4/gi, "$1$2$1$3$4***$4")
    .replace(/\s+/g, " ")
    .trim();
}

// 提取 terminal-notifier 失败原因，优先 stderr 首行并避免泄露完整命令行。
function sanitizeFallbackReason(err) {
  if (err === null || err === undefined) return "";
  const rawStderr = typeof err?.stderr === "string"
    ? err.stderr
    : (Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : "");
  const firstStderrLine = rawStderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstStderrLine) {
    return redactFallbackText(firstStderrLine).slice(0, 120);
  }

  const rawMessage = err instanceof Error ? err.message : (typeof err === "string" ? err : "");
  const isSubprocessErr = typeof err === "object" && (
    typeof err.status === "number"
    || typeof err.signal === "string"
    || typeof err.code === "string"
    || /^Command failed:/i.test(rawMessage.trim())
  );
  if (isSubprocessErr) {
    if (typeof err.code === "string" && err.code.trim()) {
      return redactFallbackText(err.code.trim()).slice(0, 120);
    }
    if (typeof err.signal === "string" && err.signal.trim()) {
      return `signal ${err.signal.trim()}`.slice(0, 120);
    }
    if (typeof err.status === "number") {
      return `exit code ${err.status}`;
    }
    return "command failed";
  }

  const firstMsgLine = rawMessage
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstMsgLine) return "";
  return redactFallbackText(firstMsgLine).slice(0, 120);
}

// 判断 terminal-notifier 报错是否属于可重试的冷启动竞态或超时。
function isRetryableTerminalNotifierError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.code === "ETIMEDOUT") return true;
  return typeof err.status === "number" && RETRYABLE_TERMINAL_NOTIFIER_STATUSES.has(err.status);
}

/**
 * 查找 macOS 本机可用的 terminal-notifier 绝对路径。
 * 显式传入 null 或空串时跳过探测并直接返回 null。
 * @param {object} [options] 平台、环境变量与文件系统覆盖项。
 * @returns {string | null}
 */
export function resolveTerminalNotifierBinary(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const pathMod = getPathModule(platform);
  const env = options.env ?? process.env;
  const statSync = options.statSync ?? fs.statSync;
  const accessSync = options.accessSync ?? fs.accessSync;

  if (options.terminalNotifierPath !== undefined) {
    if (typeof options.terminalNotifierPath !== "string" || !options.terminalNotifierPath.trim()) {
      return null;
    }
    const explicit = options.terminalNotifierPath.trim();
    return isUsableBinaryFile(explicit, { platform, pathMod, statSync, accessSync }) ? explicit : null;
  }

  const candidates = [];
  const envNotifier = getEnvCaseInsensitive(env, ["CLAUDE_MEM_TERMINAL_NOTIFIER"]);
  if (envNotifier) candidates.push(envNotifier);
  candidates.push("/opt/homebrew/bin/terminal-notifier", "/usr/local/bin/terminal-notifier");

  const rawPathEnv = options.envPath !== undefined ? options.envPath : readMergedPathEnv(env, platform);
  if (typeof rawPathEnv === "string" && rawPathEnv) {
    for (const dir of rawPathEnv.split(":")) {
      const cleanDir = dir.trim();
      if (cleanDir && pathMod.isAbsolute(cleanDir)) {
        candidates.push(pathMod.join(cleanDir, "terminal-notifier"));
      }
    }
  }

  const seen = new Set();
  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== "string") continue;
    const candidate = rawCandidate.trim();
    if (!candidate) continue;
    const key = normalizePathKey(candidate, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isUsableBinaryFile(candidate, { platform, pathMod, statSync, accessSync })) {
      return candidate;
    }
  }
  return null;
}

/**
 * 构造 macOS terminal-notifier 命令行参数数组，支持点击直接打开日志文件。
 * @param {{ title?: string, subtitle?: string, body?: string, sound?: string, group?: string, openUrl?: string, openPath?: string }} [payload] 通知内容与点击动作。
 * @returns {string[]}
 */
export function buildTerminalNotifierArgs(payload = {}) {
  const {
    title = "claude-mem",
    subtitle = "",
    body = "",
    sound = "Basso",
    group = "",
    openUrl = "",
    openPath = "",
  } = payload ?? {};

  const safeTitle = sanitizeTerminalNotifierValue(title || "claude-mem");
  const safeBody = sanitizeTerminalNotifierValue(body || title || "claude-mem");
  const args = ["-title", safeTitle, "-message", safeBody];

  if (subtitle) {
    args.push("-subtitle", sanitizeTerminalNotifierValue(subtitle));
  }
  if (sound) {
    args.push("-sound", sanitizeTerminalNotifierValue(sound));
  }
  if (group) {
    args.push("-group", sanitizeTerminalNotifierValue(group));
  }

  let resolvedOpenUrl = "";
  if (typeof openUrl === "string" && openUrl.trim()) {
    resolvedOpenUrl = normalizeTerminalNotifierOpenUrl(openUrl);
  } else if (typeof openPath === "string" && openPath.trim()) {
    resolvedOpenUrl = posixPathToFileUrl(openPath);
  }
  if (resolvedOpenUrl) {
    args.push("-open", resolvedOpenUrl);
  }
  return args;
}

/**
 * 转义 XML 特殊字符并剔除非法控制字符。
 * @param {string} text 原始文本。
 * @returns {string}
 */
export function escapeXml(text) {
  return String(text ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * 生成 Windows PowerShell 5.1 WinRT Toast 通知脚本。
 * 文案通过环境变量读取，避免脚本拼接注入。
 * @returns {string}
 */
export function buildWindowsToastScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$title = $env:CMEM_TOAST_TITLE",
    "$subtitle = $env:CMEM_TOAST_SUBTITLE",
    "$body = $env:CMEM_TOAST_BODY",
    '$lines = "<text>$title</text>"',
    'if ($subtitle) { $lines += "<text>$subtitle</text>" }',
    'if ($body) { $lines += "<text>$body</text>" }',
    '$xmlText = "<toast><visual><binding template=\'ToastGeneric\'>$lines</binding></visual></toast>"',
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$xml.LoadXml($xmlText)",
    "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
    `$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${WINDOWS_TOAST_AUMID}')`,
    "$notifier.Show($toast)",
  ].join("\n");
}

/**
 * 按当前操作系统发送桌面通知，并落实禁用、降级与抛错契约。
 * @param {{ title?: string, subtitle?: string, body?: string, sound?: string, group?: string, openUrl?: string, openPath?: string }} [payload] 通知正文与点击动作。
 * @param {object} [options] 通知模式、严格标志、平台、默认点击目标与执行器覆盖项。
 * @returns {{ delivered: boolean, skipped: boolean, degraded: boolean, reason?: string, channel?: string, fallbackReason?: string }}
 */
export function sendNotification(payload = {}, options = {}) {
  const notifyMode = options.notifyMode ?? "auto";
  if (notifyMode === "none") {
    return { delivered: false, skipped: true, degraded: false, reason: "disabled" };
  }

  const strict = options.strict === true;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execFile = options.execFile ?? execFileSync;
  const sleepMs = options.sleepMs ?? syncSleepMs;

  const isCi = getEnvCaseInsensitive(env, ["CI"]).toLowerCase() === "true"
    || getEnvCaseInsensitive(env, ["GITHUB_ACTIONS"]).toLowerCase() === "true";
  if (isCi) {
    if (strict) {
      throw new Error("当前处于 CI 非交互环境，无法发送桌面通知");
    }
    return { delivered: false, skipped: false, degraded: true, reason: "non_interactive_session" };
  }

  if (platform === "darwin") {
    const notifierBin = resolveTerminalNotifierBinary({
      platform,
      env,
      envPath: options.envPath,
      terminalNotifierPath: options.terminalNotifierPath,
      statSync: options.statSync,
      accessSync: options.accessSync,
    });
    if (notifierBin) {
      const hasPayloadOpen = Boolean(
        (typeof payload?.openUrl === "string" && payload.openUrl.trim())
        || (typeof payload?.openPath === "string" && payload.openPath.trim()),
      );
      const notifierPayload = {
        ...(payload ?? {}),
        ...(options.group && !payload?.group ? { group: options.group } : {}),
        ...(!hasPayloadOpen && options.openUrl ? { openUrl: options.openUrl } : {}),
        ...(!hasPayloadOpen && !options.openUrl && options.openPath ? { openPath: options.openPath } : {}),
      };
      const notifierArgs = buildTerminalNotifierArgs(notifierPayload);
      const runTerminalNotifier = () => execFile(notifierBin, notifierArgs, {
        env,
        stdio: "pipe",
        timeout: 5000,
      });
      try {
        runTerminalNotifier();
        return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
      } catch (firstErr) {
        let lastErr = firstErr;
        if (isRetryableTerminalNotifierError(firstErr)) {
          sleepMs(TERMINAL_NOTIFIER_RETRY_DELAY_MS);
          try {
            runTerminalNotifier();
            return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
          } catch (retryErr) {
            lastErr = retryErr;
          }
        }
        // terminal-notifier 发送失败时回退到 osascript，两者都失败时抛出最终错误。
        const fallbackReason = sanitizeFallbackReason(lastErr);
        try {
          execFile("/usr/bin/osascript", buildOsascriptArgs(payload ?? {}), {
            stdio: "pipe",
            timeout: 5000,
          });
          return {
            delivered: true,
            skipped: false,
            degraded: false,
            channel: "osascript",
            ...(fallbackReason ? { fallbackReason } : {}),
          };
        } catch {
          throw lastErr;
        }
      }
    }

    execFile("/usr/bin/osascript", buildOsascriptArgs(payload ?? {}), {
      stdio: "pipe",
      timeout: 5000,
    });
    return { delivered: true, skipped: false, degraded: false, channel: "osascript" };
  }

  if (platform === "win32") {
    const sessionName = getEnvCaseInsensitive(env, ["SESSIONNAME"]).toLowerCase();
    if (sessionName === "services") {
      if (strict) {
        throw new Error("当前 Windows 处于无桌面服务会话，无法发送桌面通知");
      }
      return { delivered: false, skipped: false, degraded: true, reason: "non_interactive_session" };
    }

    const sysRoot = getEnvCaseInsensitive(env, ["SystemRoot", "WINDIR"]) || "C:\\Windows";
    const ps51Path = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const encodedScript = Buffer.from(buildWindowsToastScript(), "utf16le").toString("base64");
    const toastEnv = {
      ...env,
      CMEM_TOAST_TITLE: escapeXml(payload?.title ?? "claude-mem"),
      CMEM_TOAST_SUBTITLE: escapeXml(payload?.subtitle ?? ""),
      CMEM_TOAST_BODY: escapeXml(payload?.body ?? ""),
    };
    const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript];
    const execOpts = {
      env: toastEnv,
      stdio: "pipe",
      timeout: 8000,
      windowsHide: true,
    };

    try {
      execFile(ps51Path, args, execOpts);
    } catch (err) {
      if (err?.code === "ENOENT") {
        execFile("powershell.exe", args, execOpts);
      } else {
        throw err;
      }
    }
    return { delivered: true, skipped: false, degraded: false };
  }

  // Linux 或其他平台：探测图形会话与 notify-send。
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    if (strict) {
      throw new Error("当前环境缺少桌面图形会话（DISPLAY/WAYLAND_DISPLAY），无法发送桌面通知");
    }
    return { delivered: false, skipped: false, degraded: true, reason: "no_desktop_session" };
  }

  const title = String(payload?.title ?? "claude-mem");
  const subtitle = String(payload?.subtitle ?? "");
  const body = String(payload?.body ?? "");
  const mergedBody = subtitle ? `${subtitle}\n${body}` : body;

  try {
    execFile("notify-send", ["--", title, mergedBody], {
      env,
      stdio: "pipe",
      timeout: 5000,
    });
    return { delivered: true, skipped: false, degraded: false };
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (strict) {
        throw new Error("未找到 notify-send 命令，无法发送桌面通知");
      }
      return { delivered: false, skipped: false, degraded: true, reason: "notify_send_missing" };
    }
    throw err;
  }
}
