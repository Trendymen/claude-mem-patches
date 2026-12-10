import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  atomicReplaceFile,
  buildOsascriptArgs,
  buildSubprocessEnv,
  buildWindowsToastScript,
  escapeXml,
  getProcessCommandLine,
  isMainModule,
  isPidAlive,
  normalizePathKey,
  parseDaemonCommandLine,
  resolveBunBinary,
  resolveCanonicalPath,
  resolveStableNodeBinary,
  rotateLogIfNeeded,
  sendNotification,
  writeJsonAtomic,
} from "../scripts/lib/platform.mjs";

test("getProcessCommandLine 在 macOS 与 Windows 上区分进程退出与探查失败并强制 UTF-8", () => {
  // 1. 非正整数 PID 拒绝执行探查。
  let called = false;
  const neverCalled = () => {
    called = true;
    return "";
  };
  assert.deepEqual(getProcessCommandLine(0, { execFile: neverCalled }), {
    ok: false,
    commandLine: null,
    probeFailed: true,
    error: "PID 必须为正整数",
  });
  assert.equal(getProcessCommandLine(-5, { execFile: neverCalled }).probeFailed, true);
  assert.equal(getProcessCommandLine("123", { execFile: neverCalled }).probeFailed, true);
  assert.equal(called, false);

  // 2. macOS：/bin/ps 正常返回、退出码 1 无输出判进程不存在、超时判 probeFailed。
  let capturedMac = null;
  const macOk = getProcessCommandLine(1234, {
    platform: "darwin",
    execFile: (cmd, args, opts) => {
      capturedMac = { cmd, args, opts };
      return "/Users/demo/.bun/bin/bun --no-install /Users/demo/worker-service.cjs --daemon\n";
    },
  });
  assert.equal(capturedMac.cmd, "/bin/ps");
  assert.deepEqual(capturedMac.args, ["-p", "1234", "-o", "command="]);
  assert.equal(capturedMac.opts.timeout, 3000);
  assert.equal(macOk.ok, true);
  assert.equal(macOk.probeFailed, false);
  assert.match(macOk.commandLine, /worker-service\.cjs/);

  const macExited = getProcessCommandLine(1234, {
    platform: "darwin",
    execFile: () => {
      const err = new Error("ps exited 1");
      err.status = 1;
      err.stdout = "";
      err.stderr = "";
      throw err;
    },
  });
  assert.deepEqual(macExited, { ok: true, commandLine: null, probeFailed: false, error: null });

  const macTimeout = getProcessCommandLine(1234, {
    platform: "darwin",
    execFile: () => {
      const err = new Error("ps timed out");
      err.code = "ETIMEDOUT";
      err.killed = true;
      throw err;
    },
  });
  assert.equal(macTimeout.ok, false);
  assert.equal(macTimeout.probeFailed, true);

  // 3. Windows：powershell.exe 强制 UTF-8 + Get-CimInstance + windowsHide + 12s 超时，ENOENT 回退 pwsh.exe。
  let capturedWin = null;
  const winOk = getProcessCommandLine(5678, {
    platform: "win32",
    execFile: (cmd, args, opts) => {
      capturedWin = { cmd, args, opts };
      return '"C:\\Users\\demo\\中文目录\\.bun\\bin\\bun.exe" --no-install "C:\\Users\\demo\\中文目录\\worker-service.cjs" --daemon';
    },
  });
  assert.equal(capturedWin.cmd, "powershell.exe");
  assert.equal(capturedWin.opts.windowsHide, true);
  assert.equal(capturedWin.opts.timeout, 12000);
  assert.ok(capturedWin.args.join(" ").includes("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);"));
  assert.ok(capturedWin.args.join(" ").includes("Get-CimInstance Win32_Process"));
  assert.equal(winOk.ok, true);
  assert.equal(winOk.probeFailed, false);

  const triedCmds = [];
  const winFallback = getProcessCommandLine(5678, {
    platform: "win32",
    execFile: (cmd) => {
      triedCmds.push(cmd);
      if (cmd === "powershell.exe") {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return "";
    },
  });
  assert.deepEqual(triedCmds, ["powershell.exe", "pwsh.exe"]);
  assert.deepEqual(winFallback, { ok: true, commandLine: null, probeFailed: false, error: null });

  const winTimeout = getProcessCommandLine(5678, {
    platform: "win32",
    execFile: () => {
      const err = new Error("timeout");
      err.code = "ETIMEDOUT";
      throw err;
    },
  });
  assert.equal(winTimeout.ok, false);
  assert.equal(winTimeout.probeFailed, true);
});

test("parseDaemonCommandLine 兼容 POSIX 与 Windows 引号/空格/非 ASCII/正斜杠/UNC 路径并拒绝相对路径", () => {
  const posix = parseDaemonCommandLine(
    "/Users/demo/.bun/bin/bun --no-install /Users/demo/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(posix.bunPath, "/Users/demo/.bun/bin/bun");
  assert.equal(posix.workerPath, "/Users/demo/.claude/scripts/worker-service.cjs");

  const posixSpaced = parseDaemonCommandLine(
    "bun --no-install /Users/demo user/.claude/scripts/worker-service.cjs start",
  );
  assert.equal(posixSpaced.bunPath, null);
  assert.equal(posixSpaced.workerPath, "/Users/demo user/.claude/scripts/worker-service.cjs");

  const winQuoted = parseDaemonCommandLine(
    '"C:\\Users\\demo\\中文目录\\.bun\\bin\\BUN.EXE" --no-install "C:\\Users\\demo\\中文目录\\.claude\\scripts\\Worker-Service.CJS" --daemon',
  );
  assert.equal(winQuoted.bunPath, "C:\\Users\\demo\\中文目录\\.bun\\bin\\BUN.EXE");
  assert.equal(winQuoted.workerPath, "C:\\Users\\demo\\中文目录\\.claude\\scripts\\Worker-Service.CJS");

  // 运行时拼接构造非 ASCII 用户名路径，验证中文用户名解析正常。
  const unicodeWinUser = ["C:", "Users", "测试用户", ".claude", "scripts", "worker-service.cjs"].join("\\");
  const unicodeWinBun = ["C:", "Users", "测试用户", ".bun", "bin", "bun.exe"].join("\\");
  const winUnicode = parseDaemonCommandLine(`"${unicodeWinBun}" --no-install "${unicodeWinUser}" --daemon`);
  assert.equal(winUnicode.bunPath, unicodeWinBun);
  assert.equal(winUnicode.workerPath, unicodeWinUser);

  const winSlash = parseDaemonCommandLine(
    "C:/Users/demo/.bun/bin/bun.exe --no-install C:/Users/demo/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(winSlash.bunPath, "C:/Users/demo/.bun/bin/bun.exe");
  assert.equal(winSlash.workerPath, "C:/Users/demo/.claude/scripts/worker-service.cjs");

  const winUnc = parseDaemonCommandLine(
    '"\\\\fileserver\\share\\.bun\\bin\\bun.exe" --no-install "\\\\fileserver\\share\\scripts\\worker-service.cjs" --daemon',
  );
  assert.equal(winUnc.bunPath, "\\\\fileserver\\share\\.bun\\bin\\bun.exe");
  assert.equal(winUnc.workerPath, "\\\\fileserver\\share\\scripts\\worker-service.cjs");

  const winRelBun = parseDaemonCommandLine(
    'bun.exe --no-install C:\\Users\\demo\\My Folder\\.claude\\scripts\\worker-service.cjs start',
  );
  assert.equal(winRelBun.bunPath, null);
  assert.equal(winRelBun.workerPath, "C:\\Users\\demo\\My Folder\\.claude\\scripts\\worker-service.cjs");
});

test("路径归一、入口判断、子进程 PATH 合并与 Bun/Node 路径发现符合双平台约束", () => {
  assert.equal(
    normalizePathKey("C:\\Users\\Demo\\file.cjs", "win32"),
    normalizePathKey("c:/users/demo/file.cjs", "win32"),
  );
  assert.notEqual(
    normalizePathKey("/Users/Demo/file.cjs", "darwin"),
    normalizePathKey("/Users/demo/file.cjs", "darwin"),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-platform-test-"));
  try {
    const sampleFile = path.join(tmpDir, "entry.mjs");
    fs.writeFileSync(sampleFile, "// entry\n");
    assert.equal(isMainModule(pathToFileURL(sampleFile).href, sampleFile), true);
    assert.equal(isMainModule(pathToFileURL(sampleFile).href, path.join(tmpDir, "other.mjs")), false);
    assert.equal(resolveCanonicalPath(sampleFile), fs.realpathSync.native(sampleFile));
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(-1), false);

    // Windows PATH 大小写合并去重并同步写入 HOME 与 USERPROFILE。
    const winEnv = buildSubprocessEnv({
      platform: "win32",
      homeDir: "C:\\Users\\demo",
      env: { Path: "C:\\Windows\\System32;C:\\Tools", PATH: "c:\\tools;C:\\Custom" },
      extraPaths: ["C:\\Users\\demo\\.bun\\bin", "C:\\TOOLS"],
    });
    assert.equal("Path" in winEnv, false);
    assert.equal(winEnv.HOME, "C:\\Users\\demo");
    assert.equal(winEnv.USERPROFILE, "C:\\Users\\demo");
    assert.equal(
      winEnv.PATH,
      "C:\\Users\\demo\\.bun\\bin;C:\\TOOLS;C:\\Windows\\System32;C:\\Custom",
    );

    // resolveBunBinary 拒绝目录与相对路径，支持 PATH 扫描兜底。
    const bunDir = path.join(tmpDir, "bin-dir");
    fs.mkdirSync(bunDir, { recursive: true });
    const fakeBun = path.join(bunDir, process.platform === "win32" ? "bun.exe" : "bun");
    fs.writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });

    assert.equal(
      resolveBunBinary({
        homeDir: tmpDir,
        activeBunPath: bunDir,
        envBunPath: "bun",
        envPath: bunDir,
      }),
      fakeBun,
    );

    // resolveStableNodeBinary 跳过 < 20 候选，选中首个 >= 20 候选，且包含 mise 路径。
    const probed = [];
    const existingSet = new Set([
      "/Users/demo/.volta/bin/node",
      "/Users/demo/.local/share/mise/shims/node",
    ]);
    const selected = resolveStableNodeBinary({
      platform: "darwin",
      homeDir: "/Users/demo",
      env: {},
      execPath: "/usr/local/fallback/node",
      statSync: (p) => {
        if (!existingSet.has(p)) {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        }
        return { isFile: () => true };
      },
      accessSync: () => {},
      execFile: (cmd) => {
        probed.push(cmd);
        if (cmd === "/Users/demo/.volta/bin/node") return "v18.20.0\n";
        if (cmd === "/Users/demo/.local/share/mise/shims/node") return "v20.19.5\n";
        return "v22.0.0\n";
      },
    });
    assert.deepEqual(probed, [
      "/Users/demo/.volta/bin/node",
      "/Users/demo/.local/share/mise/shims/node",
    ]);
    assert.equal(selected.nodePath, "/Users/demo/.local/share/mise/shims/node");
    assert.equal(selected.version, "v20.19.5");
    assert.equal(selected.source, "mise");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("atomicReplaceFile 在 Windows 下支持 EBUSY/EPERM/EACCES 退避重试、清只读与失败清理", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-atomic-test-"));
  try {
    const targetPath = path.join(tmpDir, "target.cjs");
    const tmpPath1 = path.join(tmpDir, "target.tmp1");
    fs.writeFileSync(targetPath, "old", "utf8");
    fs.writeFileSync(tmpPath1, "new", "utf8");

    // 1. 前两次 EBUSY / EACCES，第 3 次成功；EACCES 时调用 chmodSync 清除只读。
    let attempts = 0;
    const sleeps = [];
    const chmodCalls = [];
    atomicReplaceFile(tmpPath1, targetPath, {
      platform: "win32",
      sleepMs: (ms) => sleeps.push(ms),
      chmodSync: (p, mode) => chmodCalls.push({ p, mode }),
      renameSync: (src, dst) => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        }
        if (attempts === 2) {
          const err = new Error("access");
          err.code = "EACCES";
          throw err;
        }
        fs.renameSync(src, dst);
      },
    });
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [50, 100]);
    assert.equal(chmodCalls.length, 1);
    assert.equal(chmodCalls[0].mode, 0o666);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "new");

    // 2. 连续 5 次均 EPERM 失败：重试 4 次后清理 tmpPath 并抛出原错误。
    const tmpPath2 = path.join(tmpDir, "target.tmp2");
    fs.writeFileSync(tmpPath2, "never-applied", "utf8");
    let failAttempts = 0;
    const failSleeps = [];
    assert.throws(
      () => atomicReplaceFile(tmpPath2, targetPath, {
        platform: "win32",
        sleepMs: (ms) => failSleeps.push(ms),
        chmodSync: () => {},
        renameSync: () => {
          failAttempts += 1;
          const err = new Error("still locked");
          err.code = "EPERM";
          throw err;
        },
      }),
      /still locked/,
    );
    assert.equal(failAttempts, 5);
    assert.deepEqual(failSleeps, [50, 100, 200, 400]);
    assert.equal(fs.existsSync(tmpPath2), false);

    // 3. writeJsonAtomic 正常落盘。
    const jsonPath = path.join(tmpDir, "nested", "state.json");
    writeJsonAtomic(jsonPath, { ok: true, count: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, "utf8")), { ok: true, count: 2 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rotateLogIfNeeded 按 3 份轮转，并在轮转异常时降级不抛错", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-rotate-test-"));
  try {
    const logPath = path.join(tmpDir, "health-monitor.log");
    assert.deepEqual(rotateLogIfNeeded(logPath, { maxBytes: 10 }), { rotated: false });

    fs.writeFileSync(logPath, "12345678901", "utf8");
    assert.equal(rotateLogIfNeeded(logPath, { maxBytes: 10, keepFiles: 3 }).rotated, true);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8"), "12345678901");

    // 连续轮转验证 .1 -> .2 -> .3 且不保留 .4。
    for (let round = 2; round <= 4; round += 1) {
      fs.writeFileSync(logPath, `round-${round}-content-exceeding-limit`, "utf8");
      assert.equal(rotateLogIfNeeded(logPath, { maxBytes: 10, keepFiles: 3 }).rotated, true);
    }
    assert.equal(fs.existsSync(`${logPath}.1`), true);
    assert.equal(fs.existsSync(`${logPath}.2`), true);
    assert.equal(fs.existsSync(`${logPath}.3`), true);
    assert.equal(fs.existsSync(`${logPath}.4`), false);

    // 轮转异常降级返回 error 而不抛错。
    fs.writeFileSync(logPath, "12345678901", "utf8");
    const degraded = rotateLogIfNeeded(logPath, {
      maxBytes: 10,
      renameSync: () => {
        throw new Error("disk full");
      },
    });
    assert.equal(degraded.rotated, false);
    assert.match(degraded.error, /disk full/);
    assert.equal(fs.existsSync(logPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sendNotification 严格落实 macOS、Windows PowerShell 5.1 Toast、禁用与降级/抛错契约", () => {
  // 1. notifyMode === "none" 静默跳过。
  assert.deepEqual(
    sendNotification({ title: "t", subtitle: "s", body: "b" }, { notifyMode: "none" }),
    { delivered: false, skipped: true, degraded: false, reason: "disabled" },
  );

  // 2. macOS 调用 /usr/bin/osascript + buildOsascriptArgs。
  let macCall = null;
  const macRes = sendNotification(
    { title: "测试标题", subtitle: "副标题", body: "正文", sound: "Glass" },
    {
      platform: "darwin",
      execFile: (cmd, args, opts) => {
        macCall = { cmd, args, opts };
      },
    },
  );
  assert.equal(macRes.delivered, true);
  assert.equal(macCall.cmd, "/usr/bin/osascript");
  assert.deepEqual(
    macCall.args,
    buildOsascriptArgs({ title: "测试标题", subtitle: "副标题", body: "正文", sound: "Glass" }),
  );

  // 3. Windows 桌面会话固定调用 PowerShell 5.1 + 内置 AUMID + XML 转义环境变量 + windowsHide。
  let winCall = null;
  const winRes = sendNotification(
    { title: "告警 <A&B>", subtitle: '模型 "demo"', body: "异常 'test'" },
    {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", SESSIONNAME: "Console" },
      execFile: (cmd, args, opts) => {
        winCall = { cmd, args, opts };
      },
    },
  );
  assert.equal(winRes.delivered, true);
  assert.equal(winCall.cmd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(winCall.opts.windowsHide, true);
  assert.equal(winCall.args[2], "-EncodedCommand");
  const decodedScript = Buffer.from(winCall.args[3], "base64").toString("utf16le");
  assert.equal(decodedScript, buildWindowsToastScript());
  assert.ok(decodedScript.includes("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"));
  assert.equal(winCall.opts.env.CMEM_TOAST_TITLE, escapeXml("告警 <A&B>"));
  assert.equal(winCall.opts.env.CMEM_TOAST_SUBTITLE, escapeXml('模型 "demo"'));
  assert.equal(winCall.opts.env.CMEM_TOAST_BODY, escapeXml("异常 'test'"));

  // 4. 无桌面/CI 环境按 strict 分流：strict:false 降级，strict:true 抛错。
  const ciDegraded = sendNotification(
    { title: "t", body: "b" },
    { platform: "win32", env: { CI: "true" }, strict: false },
  );
  assert.equal(ciDegraded.degraded, true);
  assert.equal(ciDegraded.delivered, false);
  assert.throws(
    () => sendNotification({ title: "t", body: "b" }, { platform: "win32", env: { CI: "true" }, strict: true }),
    /非交互|桌面/,
  );

  const svcDegraded = sendNotification(
    { title: "t", body: "b" },
    { platform: "win32", env: { SESSIONNAME: "Services" }, strict: false },
  );
  assert.equal(svcDegraded.degraded, true);

  const linuxNoDisplay = sendNotification(
    { title: "t", body: "b" },
    { platform: "linux", env: {}, strict: false },
  );
  assert.equal(linuxNoDisplay.degraded, true);
  assert.throws(
    () => sendNotification({ title: "t", body: "b" }, { platform: "linux", env: {}, strict: true }),
    /桌面/,
  );

  // 5. 桌面环境下实际发送失败一律抛错（保留监控状态回滚语义）。
  assert.throws(
    () => sendNotification(
      { title: "t", body: "b" },
      {
        platform: "darwin",
        strict: false,
        execFile: () => {
          throw new Error("osascript failed");
        },
      },
    ),
    /osascript failed/,
  );
  assert.throws(
    () => sendNotification(
      { title: "t", body: "b" },
      {
        platform: "win32",
        env: { SESSIONNAME: "Console" },
        strict: false,
        execFile: () => {
          throw new Error("toast failed");
        },
      },
    ),
    /toast failed/,
  );
});
