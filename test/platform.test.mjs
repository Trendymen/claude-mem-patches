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

test("getProcessCommandLine 在 macOS 与 Windows 上区分进程退出与探查失败并强制 UTF-8 与终止错误", () => {
  // 1. 非正安全整数 PID 拒绝执行探查。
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
  assert.equal(getProcessCommandLine(1e21, { execFile: neverCalled }).probeFailed, true);
  assert.equal(called, false);

  // 2. macOS：/bin/ps 正常返回、退出码 1 无输出判退出、超时/ENOENT/stderr 非空判 probeFailed。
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

  const macStderrFail = getProcessCommandLine(1234, {
    platform: "darwin",
    execFile: () => {
      const err = new Error("ps stderr");
      err.status = 1;
      err.stderr = "permission denied";
      throw err;
    },
  });
  assert.equal(macStderrFail.probeFailed, true);

  const macEnoent = getProcessCommandLine(1234, {
    platform: "darwin",
    execFile: () => {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    },
  });
  assert.equal(macEnoent.probeFailed, true);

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

  // 3. Windows：powershell.exe 强制 UTF-8 + -ErrorAction Stop + 单引号 Filter + windowsHide + 12s 超时。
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
  const psText = capturedWin.args.join(" ");
  assert.ok(psText.includes("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);"));
  assert.ok(psText.includes("$ErrorActionPreference = 'Stop';"));
  assert.ok(psText.includes("Get-CimInstance Win32_Process -Filter 'ProcessId=5678' -ErrorAction Stop"));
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

test("parseDaemonCommandLine 兼容含空格无引号 bun、run 子命令、带值选项、非 ASCII 与 UNC 路径", () => {
  const posix = parseDaemonCommandLine(
    "/Users/demo/.bun/bin/bun --no-install /Users/demo/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(posix.bunPath, "/Users/demo/.bun/bin/bun");
  assert.equal(posix.workerPath, "/Users/demo/.claude/scripts/worker-service.cjs");

  // POSIX ps 输出不加引号时，bun 和 worker 路径均可能含空格。
  const posixBothSpaced = parseDaemonCommandLine(
    "/Users/demo user/.bun/bin/bun --no-install /Users/demo user/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(posixBothSpaced.bunPath, "/Users/demo user/.bun/bin/bun");
  assert.equal(posixBothSpaced.workerPath, "/Users/demo user/.claude/scripts/worker-service.cjs");

  // 含 run 位置参数与带路径值的 --cwd 选项，不应截断或吞并前置路径。
  const posixRun = parseDaemonCommandLine(
    "/Users/demo/.bun/bin/bun run /Users/demo user/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(posixRun.bunPath, "/Users/demo/.bun/bin/bun");
  assert.equal(posixRun.workerPath, "/Users/demo user/.claude/scripts/worker-service.cjs");

  const posixCwd = parseDaemonCommandLine(
    "/Users/demo/.bun/bin/bun --cwd /tmp /Users/demo user/.claude/scripts/worker-service.cjs --daemon",
  );
  assert.equal(posixCwd.bunPath, "/Users/demo/.bun/bin/bun");
  assert.equal(posixCwd.workerPath, "/Users/demo user/.claude/scripts/worker-service.cjs");

  const winBothSpaced = parseDaemonCommandLine(
    "C:\\Program Files\\bun\\bun.exe --cwd C:\\tmp C:\\Users\\demo user\\.claude\\scripts\\worker-service.cjs --daemon",
  );
  assert.equal(winBothSpaced.bunPath, "C:\\Program Files\\bun\\bun.exe");
  assert.equal(winBothSpaced.workerPath, "C:\\Users\\demo user\\.claude\\scripts\\worker-service.cjs");

  const winRunRelBun = parseDaemonCommandLine(
    "bun.exe run C:\\Users\\demo\\My Folder\\.claude\\scripts\\worker-service.cjs start",
  );
  assert.equal(winRunRelBun.bunPath, null);
  assert.equal(winRunRelBun.workerPath, "C:\\Users\\demo\\My Folder\\.claude\\scripts\\worker-service.cjs");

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

  const winUncUnquoted = parseDaemonCommandLine(
    "\\\\fileserver\\my share\\.bun\\bin\\bun.exe --no-install \\\\fileserver\\my share\\scripts\\worker-service.cjs --daemon",
  );
  assert.equal(winUncUnquoted.bunPath, "\\\\fileserver\\my share\\.bun\\bin\\bun.exe");
  assert.equal(winUncUnquoted.workerPath, "\\\\fileserver\\my share\\scripts\\worker-service.cjs");

  // 非 bun 进程即使参数里含 bun 字样也不误认 bunPath。
  const notBun = parseDaemonCommandLine("/usr/bin/node /Users/demo/.bun/bin/bun");
  assert.equal(notBun.bunPath, null);
  assert.equal(notBun.workerPath, null);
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

    // Windows PATH/Home/UserProfile 大小写去重合并，且支持带引号 PATH 目录。
    const winEnv = buildSubprocessEnv({
      platform: "win32",
      homeDir: "C:\\Users\\demo",
      env: {
        Home: "C:\\Users\\alice",
        UserProfile: "C:\\Users\\alice",
        Path: '"C:\\Windows\\System32";C:\\Tools',
        PATH: "c:\\tools;C:\\Custom",
      },
      extraPaths: ["C:\\Users\\demo\\.bun\\bin", "C:\\TOOLS"],
    });
    assert.equal("Path" in winEnv, false);
    assert.equal("Home" in winEnv, false);
    assert.equal("UserProfile" in winEnv, false);
    assert.equal(winEnv.HOME, "C:\\Users\\demo");
    assert.equal(winEnv.USERPROFILE, "C:\\Users\\demo");
    assert.equal(
      winEnv.PATH,
      "C:\\Users\\demo\\.bun\\bin;C:\\TOOLS;C:\\Windows\\System32;C:\\Custom",
    );

    // POSIX 全空白 PATH 时自动补齐系统基础 PATH。
    const posixEmptyPath = buildSubprocessEnv({
      platform: "darwin",
      homeDir: "/Users/demo",
      env: { PATH: " :  " },
    });
    assert.equal(posixEmptyPath.PATH, "/usr/bin:/bin:/usr/sbin:/sbin");

    // resolveBunBinary 隔离宿主机目录，验证目录/相对路径拒绝及 PATH 引号剥离。
    const bunDir = path.join(tmpDir, "bin-dir");
    fs.mkdirSync(bunDir, { recursive: true });
    const fakeBun = path.join(bunDir, process.platform === "win32" ? "bun.exe" : "bun");
    fs.writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });
    const isolatedStat = (p) => {
      if (!p.startsWith(tmpDir)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return fs.statSync(p);
    };

    assert.equal(
      resolveBunBinary({
        homeDir: tmpDir,
        env: {},
        activeBunPath: bunDir,
        envBunPath: "bun",
        envPath: bunDir,
        statSync: isolatedStat,
      }),
      fakeBun,
    );

    const winBunFromQuotedPath = resolveBunBinary({
      platform: "win32",
      homeDir: "C:\\Users\\demo",
      env: {},
      envPath: '"C:\\Program Files\\bun\\bin"',
      statSync: (p) => {
        if (p === "C:\\Program Files\\bun\\bin\\bun.exe") return { isFile: () => true };
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      accessSync: () => {},
    });
    assert.equal(winBunFromQuotedPath, "C:\\Program Files\\bun\\bin\\bun.exe");

    // resolveStableNodeBinary：跳过 < 20 候选并命中 mise；测试显式 --node-path 与兜底 < 20 报错。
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

    // Windows 候选探测命中 Volta。
    const winNode = resolveStableNodeBinary({
      platform: "win32",
      homeDir: "C:\\Users\\demo",
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      execPath: "C:\\fallback\\node.exe",
      statSync: (p) => {
        if (p === "C:\\Users\\demo\\AppData\\Local\\Volta\\bin\\node.exe") return { isFile: () => true };
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      accessSync: () => {},
      execFile: () => "v22.10.0\n",
    });
    assert.equal(winNode.source, "volta");
    assert.equal(winNode.version, "v22.10.0");

    // 显式传空 --node-path 报错；兜底路径版本 < 20 或探查失败必须报错（不得用 process.version 充数）。
    assert.throws(() => resolveStableNodeBinary({ nodePath: "" }), /不能为空/);
    assert.throws(
      () => resolveStableNodeBinary({
        platform: "darwin",
        homeDir: "/Users/demo",
        env: {},
        execPath: "/opt/old/node",
        statSync: (p) => {
          if (p === "/opt/old/node") return { isFile: () => true };
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        },
        accessSync: () => {},
        execFile: () => "v18.20.0\n",
      }),
      />= 20/,
    );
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

    const jsonPath = path.join(tmpDir, "nested", "state.json");
    writeJsonAtomic(jsonPath, { ok: true, count: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, "utf8")), { ok: true, count: 2 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rotateLogIfNeeded 按 3 份安全轮转，锁冲突失败时保留全部历史备份并校验非法参数", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-rotate-test-"));
  try {
    const logPath = path.join(tmpDir, "health-monitor.log");
    assert.deepEqual(rotateLogIfNeeded(logPath, { maxBytes: 10 }), { rotated: false });
    assert.equal(rotateLogIfNeeded(logPath, { maxBytes: Number.NaN }).rotated, false);
    assert.equal(rotateLogIfNeeded(logPath, { maxBytes: 10, keepFiles: 0 }).rotated, false);

    fs.writeFileSync(logPath, "12345678901", "utf8");
    assert.equal(rotateLogIfNeeded(logPath, { maxBytes: 10, keepFiles: 3 }).rotated, true);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8"), "12345678901");

    for (let round = 2; round <= 4; round += 1) {
      fs.writeFileSync(logPath, `round-${round}-content-exceeding-limit`, "utf8");
      assert.equal(rotateLogIfNeeded(logPath, { maxBytes: 10, keepFiles: 3 }).rotated, true);
    }
    assert.equal(fs.existsSync(`${logPath}.1`), true);
    assert.equal(fs.existsSync(`${logPath}.2`), true);
    assert.equal(fs.existsSync(`${logPath}.3`), true);
    assert.equal(fs.existsSync(`${logPath}.4`), false);

    // 活跃日志被锁时轮转失败，原日志和 .1/.2/.3 必须全部完好保留。
    const saved1 = fs.readFileSync(`${logPath}.1`, "utf8");
    const saved2 = fs.readFileSync(`${logPath}.2`, "utf8");
    const saved3 = fs.readFileSync(`${logPath}.3`, "utf8");
    fs.writeFileSync(logPath, "locked-live-log-data", "utf8");
    const degraded = rotateLogIfNeeded(logPath, {
      maxBytes: 10,
      keepFiles: 3,
      renameSync: () => {
        throw new Error("disk full");
      },
    });
    assert.equal(degraded.rotated, false);
    assert.match(degraded.error, /disk full/);
    assert.equal(fs.readFileSync(logPath, "utf8"), "locked-live-log-data");
    assert.equal(fs.readFileSync(`${logPath}.1`, "utf8"), saved1);
    assert.equal(fs.readFileSync(`${logPath}.2`, "utf8"), saved2);
    assert.equal(fs.readFileSync(`${logPath}.3`, "utf8"), saved3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sendNotification 严格落实 macOS、Windows PowerShell 5.1 Toast、Linux 与降级/抛错契约", () => {
  assert.equal(escapeXml("A\x00B\x1FC<&>\"'"), "ABC&lt;&amp;&gt;&quot;&apos;");
  assert.deepEqual(buildOsascriptArgs(null).slice(3), ["claude-mem", "", "", "Basso"]);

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
      env: {},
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

  // 3. Windows 桌面会话固定调用 PowerShell 5.1 + 显式加载 ToastNotification + 内置 AUMID + 终止错误保护。
  let winCall = null;
  const winRes = sendNotification(
    { title: "告警 <A&B>", subtitle: '模型 "demo"', body: "异常 'test'" },
    {
      platform: "win32",
      env: { windir: "D:\\Windows", SESSIONNAME: "Console" },
      execFile: (cmd, args, opts) => {
        winCall = { cmd, args, opts };
      },
    },
  );
  assert.equal(winRes.delivered, true);
  assert.equal(winCall.cmd, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(winCall.opts.windowsHide, true);
  assert.equal(winCall.args[2], "-EncodedCommand");
  const decodedScript = Buffer.from(winCall.args[3], "base64").toString("utf16le");
  assert.equal(decodedScript, buildWindowsToastScript());
  assert.ok(decodedScript.includes("$ErrorActionPreference = 'Stop'"));
  assert.ok(decodedScript.includes("[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]"));
  assert.ok(decodedScript.includes("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"));
  assert.equal(winCall.opts.env.CMEM_TOAST_TITLE, escapeXml("告警 <A&B>"));

  // Windows ps51Path 报 ENOENT 时回退 powershell.exe。
  const winFallbackCalls = [];
  sendNotification(
    { title: "t", body: "b" },
    {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", SESSIONNAME: "Console" },
      execFile: (cmd) => {
        winFallbackCalls.push(cmd);
        if (winFallbackCalls.length === 1) {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        }
      },
    },
  );
  assert.deepEqual(winFallbackCalls, [
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "powershell.exe",
  ]);

  // 4. 无桌面/CI/缺少 notify-send 按 strict 分流（CI 键名与值大小写不敏感）。
  assert.equal(
    sendNotification({ title: "t", body: "b" }, { platform: "darwin", env: { ci: "TRUE" }, strict: false }).degraded,
    true,
  );
  assert.throws(
    () => sendNotification({ title: "t", body: "b" }, { platform: "darwin", env: { CI: "true" }, strict: true }),
    /CI|非交互|桌面/,
  );
  assert.equal(
    sendNotification({ title: "t", body: "b" }, { platform: "win32", env: { CI: "true" }, strict: false }).degraded,
    true,
  );
  assert.throws(
    () => sendNotification({ title: "t", body: "b" }, { platform: "win32", env: { CI: "true" }, strict: true }),
    /非交互|桌面/,
  );
  assert.equal(
    sendNotification({ title: "t", body: "b" }, { platform: "win32", env: { SESSIONNAME: "Services" }, strict: false }).degraded,
    true,
  );
  assert.equal(
    sendNotification({ title: "t", body: "b" }, { platform: "linux", env: {}, strict: false }).degraded,
    true,
  );
  assert.throws(
    () => sendNotification({ title: "t", body: "b" }, { platform: "linux", env: {}, strict: true }),
    /桌面/,
  );

  // Linux 有 DISPLAY 但缺少 notify-send（ENOENT）按 strict 分流，正常时传入 -- 和 env。
  let linuxCall = null;
  sendNotification(
    { title: "-alert", body: "detail" },
    {
      platform: "linux",
      env: { DISPLAY: ":0" },
      execFile: (cmd, args, opts) => {
        linuxCall = { cmd, args, opts };
      },
    },
  );
  assert.equal(linuxCall.cmd, "notify-send");
  assert.deepEqual(linuxCall.args, ["--", "-alert", "detail"]);
  assert.equal(linuxCall.opts.env.DISPLAY, ":0");

  const linuxMissing = sendNotification(
    { title: "t", body: "b" },
    {
      platform: "linux",
      env: { DISPLAY: ":0" },
      strict: false,
      execFile: () => {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
    },
  );
  assert.equal(linuxMissing.degraded, true);
  assert.equal(linuxMissing.reason, "notify_send_missing");
  assert.throws(
    () => sendNotification(
      { title: "t", body: "b" },
      {
        platform: "linux",
        env: { DISPLAY: ":0" },
        strict: true,
        execFile: () => {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        },
      },
    ),
    /notify-send/,
  );

  // 5. 桌面环境下实际发送失败一律抛错（保留监控状态回滚语义）。
  assert.throws(
    () => sendNotification(
      { title: "t", body: "b" },
      {
        platform: "darwin",
        env: {},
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
