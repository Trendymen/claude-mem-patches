import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseRelayPolicy } from "../scripts/lib/relay-policy.mjs";
import {
  DEPLOY_WHITELIST,
  MACOS_LAUNCHD_LABEL,
  MIN_SCHEDULE_INTERVAL_SECONDS,
  WINDOWS_TASK_NAME,
  buildMacosLaunchAgentPlist,
  buildWindowsTaskXml,
  deployRuntimeScripts,
  getScheduleStatus,
  installSchedule,
  uninstallSchedule,
} from "../scripts/lib/scheduler.mjs";

test("deployRuntimeScripts 严格按 5 文件白名单原子镜像、幂等更新且绝不触碰无关脚本", () => {
  assert.deepEqual([...DEPLOY_WHITELIST], [
    "patch-worker-cache-key.mjs",
    "health-monitor.mjs",
    "lib/platform.mjs",
    "lib/relay-policy.mjs",
    "lib/run-hidden.vbs",
  ]);
  assert.equal(MACOS_LAUNCHD_LABEL, "com.claude-mem.health-monitor");
  assert.equal(WINDOWS_TASK_NAME, "ClaudeMemHealthMonitor");
  assert.equal(MIN_SCHEDULE_INTERVAL_SECONDS, 60);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sched-deploy-"));
  try {
    const dataDir = path.join(tmpDir, ".claude-mem");
    const scriptsDir = path.join(dataDir, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });

    const unrelated1 = path.join(scriptsDir, "custom-hook.mjs");
    const unrelated2 = path.join(scriptsDir, "helper.mjs");
    fs.writeFileSync(unrelated1, "// custom hook keep intact\n", "utf8");
    fs.writeFileSync(unrelated2, "// helper keep intact\n", "utf8");

    // 1. dryRun 不写入任何文件
    const dryRes = deployRuntimeScripts({ dataDir, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.targetDir, scriptsDir);
    assert.equal(dryRes.files.length, 5);
    assert.ok(dryRes.files.every((f) => f.status === "would_update" && /^[a-f0-9]{64}$/.test(f.sha256)));
    assert.equal(fs.existsSync(path.join(scriptsDir, "health-monitor.mjs")), false);
    assert.equal(fs.existsSync(path.join(scriptsDir, "lib")), false);

    // 2. 首次真实部署：写入 5 个文件，无关脚本丝毫未动
    const firstRes = deployRuntimeScripts({ dataDir });
    assert.equal(firstRes.dryRun, false);
    assert.equal(firstRes.files.length, 5);
    assert.ok(firstRes.files.every((f) => f.status === "updated"));
    for (const rel of DEPLOY_WHITELIST) {
      assert.equal(fs.existsSync(path.join(scriptsDir, ...rel.split("/"))), true);
    }
    const vbsRaw = fs.readFileSync(path.join(scriptsDir, "lib", "run-hidden.vbs"), "utf8");
    assert.ok(vbsRaw.includes("\r\n"), "run-hidden.vbs 应保持 CRLF 换行");
    assert.equal(/(?<!\r)\n/.test(vbsRaw), false, "run-hidden.vbs 不应混入裸 LF");
    assert.ok(vbsRaw.includes("WScript.Shell"));
    assert.equal(fs.readFileSync(unrelated1, "utf8"), "// custom hook keep intact\n");
    assert.equal(fs.readFileSync(unrelated2, "utf8"), "// helper keep intact\n");

    // 3. 二次部署：全部 unchanged
    const secondRes = deployRuntimeScripts({ dataDir });
    assert.ok(secondRes.files.every((f) => f.status === "unchanged"));
    assert.equal(fs.readFileSync(unrelated1, "utf8"), "// custom hook keep intact\n");
    assert.equal(fs.readFileSync(unrelated2, "utf8"), "// helper keep intact\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("调度参数严格校验 interval、launcher、notifyMode 与非绝对 nodePath", () => {
  const baseMac = {
    platform: "darwin",
    homeDir: "/Users/alice",
    dataDir: "/Users/alice/.claude-mem",
    nodePath: "/Users/alice/.volta/bin/node",
    dryRun: true,
    noDeploy: true,
  };
  const baseWin = {
    platform: "win32",
    homeDir: "C:\\Users\\alice",
    dataDir: "C:\\Users\\alice\\.claude-mem",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    userId: "WORKSTATION\\alice",
    dryRun: true,
    noDeploy: true,
  };

  assert.throws(() => installSchedule({ ...baseMac, intervalSeconds: 30 }), /60/);
  assert.throws(() => installSchedule({ ...baseMac, intervalSeconds: 60.5 }), /60/);
  assert.throws(() => installSchedule({ ...baseMac, intervalSeconds: "60" }), /60/);
  assert.throws(() => installSchedule({ ...baseMac, launcher: "vbs" }), /Windows/);
  assert.throws(() => installSchedule({ ...baseMac, notifyMode: "off" }), /auto.*none/);
  assert.throws(() => installSchedule({ ...baseMac, nodePath: "node" }), /绝对路径/);

  assert.throws(() => installSchedule({ ...baseWin, intervalSeconds: 59 }), /60/);
  assert.throws(() => installSchedule({ ...baseWin, launcher: "powershell" }), /vbs|conhost|direct/);
  assert.throws(() => installSchedule({ ...baseWin, launcher: "" }), /vbs|conhost|direct/);

  assert.throws(
    () => installSchedule({
      platform: "linux",
      homeDir: "/home/alice",
      dataDir: "/home/alice/.claude-mem",
      launcher: "vbs",
      dryRun: true,
    }),
    /Windows/,
  );
});

test("macOS LaunchAgent 生成、安装重试、dryRun 零落盘、幂等卸载与状态查询", () => {
  const customPolicy = parseRelayPolicy("http://127.0.0.1:20300", { explicit: true });
  const plistXml = buildMacosLaunchAgentPlist({
    homeDir: "/Users/alice",
    dataDir: "/Users/alice/custom & data",
    claudeDir: "/Users/alice/custom-claude",
    nodePath: "/Users/alice/.volta/bin/node",
    scriptPath: "/Users/alice/custom & data/scripts/health-monitor.mjs",
    logFile: "/Users/alice/custom & data/logs/health-monitor.log",
    stderrLogFile: "/Users/alice/custom & data/logs/health-monitor.stderr.log",
    intervalSeconds: 120,
    relayPolicy: customPolicy,
    notifyMode: "none",
    noAutoPatch: true,
  });

  assert.ok(plistXml.includes(`<string>${MACOS_LAUNCHD_LABEL}</string>`));
  assert.ok(plistXml.includes("<integer>120</integer>"));
  assert.ok(plistXml.includes("<string>/Users/alice/.volta/bin/node</string>"));
  assert.ok(plistXml.includes("<string>/Users/alice/custom &amp; data/scripts/health-monitor.mjs</string>"));
  assert.ok(plistXml.includes("<string>--log-file</string>"));
  assert.ok(plistXml.includes("<string>/Users/alice/custom &amp; data/logs/health-monitor.log</string>"));
  assert.ok(plistXml.includes("<string>--relay</string>"));
  assert.ok(plistXml.includes("<string>http://127.0.0.1:20300</string>"));
  assert.ok(plistXml.includes("<string>--notify</string>"));
  assert.ok(plistXml.includes("<string>none</string>"));
  assert.ok(plistXml.includes("<string>--no-auto-patch</string>"));
  assert.ok(plistXml.includes("<string>--data-dir</string>"));
  assert.ok(plistXml.includes("<string>--claude-dir</string>"));
  assert.ok(plistXml.includes("<string>/Users/alice/custom-claude</string>"));
  assert.ok(plistXml.includes("<key>StandardErrorPath</key>"));
  assert.ok(plistXml.includes("<string>/Users/alice/custom &amp; data/logs/health-monitor.stderr.log</string>"));
  assert.equal(plistXml.includes("<key>StandardOutPath</key>"), false);
  assert.ok(plistXml.includes("<string>/Users/alice/.volta/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>"));

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sched-mac-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const plistPath = path.join(tmpHome, "Library", "LaunchAgents", `${MACOS_LAUNCHD_LABEL}.plist`);

    // 1. dryRun 零落盘且不调用 launchctl
    const dryCalls = [];
    const dryRes = installSchedule({
      platform: "darwin",
      homeDir: tmpHome,
      dataDir,
      nodePath: "/Users/alice/.volta/bin/node",
      relayPolicy: customPolicy,
      dryRun: true,
      runCommand: (...a) => {
        dryCalls.push(a);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.installed, false);
    assert.equal(dryCalls.length, 0);
    assert.equal(fs.existsSync(plistPath), false);
    assert.equal(fs.existsSync(path.join(dataDir, "scripts", "health-monitor.mjs")), false);
    assert.ok(dryRes.customRelayNotice && dryRes.customRelayNotice.includes("schedule install"));

    // 2. 真实安装：bootout -> enable -> bootstrap（首轮 Input/output error 后 200ms 重试成功）
    const calls = [];
    const sleeps = [];
    let bootstrapCount = 0;
    const installRes = installSchedule({
      platform: "darwin",
      homeDir: tmpHome,
      dataDir,
      uid: 501,
      nodePath: "/Users/alice/.volta/bin/node",
      relayPolicy: customPolicy,
      sleepImpl: (ms) => sleeps.push(ms),
      runCommand: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args[0] === "bootout") return { status: 3, stdout: "", stderr: "Could not find service" };
        if (args[0] === "enable") return { status: 0, stdout: "", stderr: "" };
        if (args[0] === "bootstrap") {
          bootstrapCount += 1;
          if (bootstrapCount === 1) {
            return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(installRes.installed, true);
    assert.equal(installRes.bootstrapAttempts, 2);
    assert.deepEqual(sleeps, [200]);
    assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}`), [
      "launchctl bootout",
      "launchctl enable",
      "launchctl bootstrap",
      "launchctl bootstrap",
    ]);
    assert.equal(fs.existsSync(plistPath), true);
    assert.equal(fs.existsSync(path.join(dataDir, "scripts", "health-monitor.mjs")), true);

    // 3. getScheduleStatus 解析 plutil json 与 launchctl print
    const statusRes = getScheduleStatus({
      platform: "darwin",
      homeDir: tmpHome,
      dataDir,
      uid: 501,
      runCommand: (cmd, args) => {
        if (cmd === "/usr/bin/plutil") {
          return {
            status: 0,
            stdout: JSON.stringify({
              Label: MACOS_LAUNCHD_LABEL,
              StartInterval: 60,
              StandardErrorPath: path.join(dataDir, "logs", "health-monitor.stderr.log"),
              ProgramArguments: [
                "/Users/alice/.volta/bin/node",
                path.join(dataDir, "scripts", "health-monitor.mjs"),
                "--log-file",
                path.join(dataDir, "logs", "health-monitor.log"),
                "--relay",
                "http://127.0.0.1:20300",
              ],
            }),
            stderr: "",
          };
        }
        if (cmd === "launchctl" && args[0] === "print") {
          return {
            status: 0,
            stdout: [
              `gui/501/${MACOS_LAUNCHD_LABEL} = {`,
              "\tstate = not running",
              "\truns = 42",
              "\tlast exit code = 0",
              "\tresource coalition = {",
              "\t\tstate = active",
              "\t}",
              "}",
            ].join("\n"),
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
    });
    assert.equal(statusRes.supported, true);
    assert.equal(statusRes.installed, true);
    assert.equal(statusRes.loaded, true);
    assert.equal(statusRes.state, "not running");
    assert.equal(statusRes.runs, 42);
    assert.equal(statusRes.lastExitCode, 0);
    assert.equal(statusRes.intervalSeconds, 60);
    assert.equal(statusRes.nodePath, "/Users/alice/.volta/bin/node");
    assert.equal(statusRes.relay, "http://127.0.0.1:20300");

    // 4. uninstallSchedule：dryRun 不删文件、首次真实卸载成功、二次卸载幂等
    const dryUninstallCalls = [];
    const dryUn = uninstallSchedule({
      platform: "darwin",
      homeDir: tmpHome,
      uid: 501,
      dryRun: true,
      runCommand: (...a) => {
        dryUninstallCalls.push(a);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(dryUn.dryRun, true);
    assert.equal(dryUn.exists, true);
    assert.equal(dryUninstallCalls.length, 0);
    assert.equal(fs.existsSync(plistPath), true);

    const un1 = uninstallSchedule({
      platform: "darwin",
      homeDir: tmpHome,
      uid: 501,
      runCommand: () => ({ status: 0, stdout: "", stderr: "" }),
    });
    assert.equal(un1.uninstalled, true);
    assert.equal(un1.alreadyAbsent, false);
    assert.equal(fs.existsSync(plistPath), false);

    const un2 = uninstallSchedule({
      platform: "darwin",
      homeDir: tmpHome,
      uid: 501,
      runCommand: () => ({ status: 3, stdout: "", stderr: "Could not find service" }),
    });
    assert.equal(un2.uninstalled, false);
    assert.equal(un2.alreadyAbsent, true);

    // 5. 未安装状态查询：plist 不存在且 launchctl print 返回非 0
    const absentStatus = getScheduleStatus({
      platform: "darwin",
      homeDir: tmpHome,
      dataDir,
      uid: 501,
      runCommand: () => ({ status: 113, stdout: "", stderr: "Could not find service" }),
    });
    assert.equal(absentStatus.supported, true);
    assert.equal(absentStatus.installed, false);
    assert.equal(absentStatus.loaded, false);
    assert.equal(absentStatus.state, "not_loaded");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Windows Task Scheduler UTF-16LE BOM XML、三启动器、临时文件清理、幂等卸载与跨语言状态查询", () => {
  const customPolicy = parseRelayPolicy("http://127.0.0.1:20400", { explicit: true });
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  // 1. 验证 UTF-16LE BOM、XSD 顺序、Principal、LogonTrigger + TimeTrigger、PT1M 与 PT90S 以及三种启动器
  const vbsXml = buildWindowsTaskXml({
    homeDir: "C:\\Users\\alice",
    dataDir: "C:\\Users\\alice\\custom & mem",
    claudeDir: "C:\\Users\\alice\\custom-claude",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    userId: "WORKSTATION\\alice",
    systemRoot: "C:\\Windows",
    intervalSeconds: 60,
    launcher: "vbs",
    relayPolicy: customPolicy,
    notifyMode: "none",
    noAutoPatch: true,
    nowMs,
  });

  assert.equal(vbsXml.buffer[0], 0xff);
  assert.equal(vbsXml.buffer[1], 0xfe);
  const decoded = vbsXml.buffer.subarray(2).toString("utf16le");
  assert.equal(decoded, vbsXml.xml);
  assert.ok(decoded.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n'));
  assert.ok(decoded.includes('<Principal id="Author">'));
  assert.ok(decoded.includes("<UserId>WORKSTATION\\alice</UserId>"));
  assert.ok(decoded.includes("<LogonType>InteractiveToken</LogonType>"));
  assert.ok(decoded.includes("<RunLevel>LeastPrivilege</RunLevel>"));
  assert.ok(decoded.includes("<Interval>PT1M</Interval>"));
  assert.ok(decoded.includes("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
  assert.ok(decoded.includes("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
  assert.ok(decoded.includes("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>"));
  assert.ok(decoded.includes("<Hidden>true</Hidden>"));
  assert.ok(decoded.includes("<StartWhenAvailable>true</StartWhenAvailable>"));
  assert.ok(decoded.includes("<ExecutionTimeLimit>PT5M</ExecutionTimeLimit>"));
  assert.match(decoded, /<StartBoundary>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}<\/StartBoundary>/);

  // 核验 LogonTrigger 内部 XSD 顺序：Repetition -> Enabled -> UserId
  const logonBlock = decoded.match(/<LogonTrigger>([\s\S]*?)<\/LogonTrigger>/)?.[1] ?? "";
  assert.ok(logonBlock.indexOf("<Repetition>") !== -1);
  assert.ok(logonBlock.indexOf("<Repetition>") < logonBlock.indexOf("<Enabled>"));
  assert.ok(logonBlock.indexOf("<Enabled>") < logonBlock.indexOf("<UserId>WORKSTATION\\alice</UserId>"));

  assert.equal(vbsXml.command, "C:\\Windows\\System32\\wscript.exe");
  assert.ok(vbsXml.arguments.includes("//B //NoLogo"));
  assert.ok(vbsXml.arguments.includes('"C:\\Users\\alice\\custom & mem\\scripts\\lib\\run-hidden.vbs"'));
  assert.ok(vbsXml.arguments.includes('"C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(vbsXml.arguments.includes("--log-file"));
  assert.ok(vbsXml.arguments.includes("--relay http://127.0.0.1:20400"));
  assert.ok(vbsXml.arguments.includes("--notify none"));
  assert.ok(vbsXml.arguments.includes("--no-auto-patch"));
  assert.ok(vbsXml.arguments.includes('--data-dir "C:\\Users\\alice\\custom & mem"'));
  assert.ok(vbsXml.arguments.includes('--claude-dir "C:\\Users\\alice\\custom-claude"'));
  assert.ok(decoded.includes("custom &amp; mem"));

  const conhostXml = buildWindowsTaskXml({
    homeDir: "C:\\Users\\alice",
    dataDir: "C:\\Users\\alice\\.claude-mem",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    userId: "WORKSTATION\\alice",
    systemRoot: "D:\\WinOS",
    intervalSeconds: 90,
    launcher: "conhost",
    nowMs,
  });
  assert.equal(conhostXml.command, "D:\\WinOS\\System32\\conhost.exe");
  assert.ok(conhostXml.arguments.startsWith('--headless "C:\\Program Files\\nodejs\\node.exe"'));
  assert.ok(conhostXml.xml.includes("<Interval>PT90S</Interval>"));

  const directXml = buildWindowsTaskXml({
    homeDir: "C:\\Users\\alice",
    dataDir: "C:\\Users\\alice\\.claude-mem",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    userId: "WORKSTATION\\alice",
    intervalSeconds: 300,
    launcher: "direct",
    nowMs,
  });
  assert.equal(directXml.command, "C:\\Program Files\\nodejs\\node.exe");
  assert.ok(directXml.arguments.startsWith('"C:\\Users\\alice\\.claude-mem\\scripts\\health-monitor.mjs"'));
  assert.ok(directXml.xml.includes("<Interval>PT5M</Interval>"));

  // 2. installSchedule：dryRun 零落盘不调用 schtasks；真实安装写 UTF-16LE 临时文件并在 finally 清理
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sched-win-"));
  try {
    const dryCalls = [];
    const dryRes = installSchedule({
      platform: "win32",
      homeDir: tmpDir,
      dataDir: path.join(tmpDir, ".claude-mem"),
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      userId: "WORKSTATION\\alice",
      dryRun: true,
      runCommand: (...a) => {
        dryCalls.push(a);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryCalls.length, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, ".claude-mem", "scripts", "health-monitor.mjs")), false);

    let observedTmpXml = null;
    let observedBom = null;
    const installRes = installSchedule({
      platform: "win32",
      homeDir: tmpDir,
      dataDir: path.join(tmpDir, ".claude-mem"),
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      userId: "WORKSTATION\\alice",
      systemRoot: "C:\\Windows",
      noDeploy: true,
      runCommand: (cmd, args) => {
        assert.equal(cmd, "C:\\Windows\\System32\\schtasks.exe");
        assert.equal(args[0], "/Create");
        assert.equal(args[1], "/TN");
        assert.equal(args[2], WINDOWS_TASK_NAME);
        assert.equal(args[3], "/XML");
        observedTmpXml = args[4];
        const raw = fs.readFileSync(observedTmpXml);
        observedBom = [raw[0], raw[1]];
        assert.equal(args[5], "/F");
        return { status: 0, stdout: "SUCCESS", stderr: "" };
      },
    });
    assert.equal(installRes.installed, true);
    assert.deepEqual(observedBom, [0xff, 0xfe]);
    assert.ok(observedTmpXml);
    assert.equal(fs.existsSync(observedTmpXml), false, "临时 XML 必须在 finally 中清理");

    // 2b. schtasks 失败时同样清理临时 XML 并抛出错误
    let failedTmpXml = null;
    assert.throws(
      () => installSchedule({
        platform: "win32",
        homeDir: tmpDir,
        dataDir: path.join(tmpDir, ".claude-mem"),
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        userId: "WORKSTATION\\alice",
        noDeploy: true,
        runCommand: (_cmd, args) => {
          failedTmpXml = args[4];
          assert.equal(fs.existsSync(failedTmpXml), true);
          return { status: 1, stdout: "", stderr: "ERROR: Access is denied." };
        },
      }),
      /安装 Windows 计划任务失败/,
    );
    assert.ok(failedTmpXml);
    assert.equal(fs.existsSync(failedTmpXml), false, "失败路径下也必须清理临时 XML");

    // 3. uninstallSchedule：dryRun 不调 schtasks；成功卸载、任务不存在幂等、权限拒绝报错
    const dryUnCalls = [];
    const dryUn = uninstallSchedule({
      platform: "win32",
      dryRun: true,
      runCommand: (...a) => {
        dryUnCalls.push(a);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(dryUn.dryRun, true);
    assert.equal(dryUnCalls.length, 0);

    const unOk = uninstallSchedule({
      platform: "win32",
      systemRoot: "C:\\Windows",
      runCommand: (cmd, args) => {
        assert.equal(cmd, "C:\\Windows\\System32\\schtasks.exe");
        assert.deepEqual(args, ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"]);
        return { status: 0, stdout: "SUCCESS", stderr: "" };
      },
    });
    assert.equal(unOk.uninstalled, true);
    assert.equal(unOk.alreadyAbsent, false);

    const unAbsent = uninstallSchedule({
      platform: "win32",
      runCommand: () => ({ status: 1, stdout: "", stderr: "错误: 系统找不到指定的文件。" }),
    });
    assert.equal(unAbsent.uninstalled, false);
    assert.equal(unAbsent.alreadyAbsent, true);

    assert.throws(
      () => uninstallSchedule({
        platform: "win32",
        runCommand: () => ({ status: 1, stdout: "", stderr: "ERROR: Access is denied." }),
      }),
      /Access is denied/,
    );

    // 4. getScheduleStatus：XML 解析 + UTF-8 PowerShell JSON（含 pwsh 回退）及未安装返回
    const psCommands = [];
    const winStatus = getScheduleStatus({
      platform: "win32",
      systemRoot: "C:\\Windows",
      runCommand: (cmd, args) => {
        if (cmd.endsWith("schtasks.exe")) {
          assert.deepEqual(args, ["/Query", "/TN", WINDOWS_TASK_NAME, "/XML"]);
          return { status: 0, stdout: vbsXml.xml, stderr: "" };
        }
        psCommands.push(cmd);
        if (cmd === "powershell.exe") {
          return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("missing"), { code: "ENOENT" }) };
        }
        assert.equal(cmd, "pwsh");
        assert.ok(args.some((a) => a.includes("Get-ScheduledTask") && a.includes("ConvertTo-Json")));
        return {
          status: 0,
          stdout: JSON.stringify({
            state: "Ready",
            lastRunTime: "2026-12-10T22:00:00+08:00",
            nextRunTime: "2026-12-10T22:01:00+08:00",
            lastTaskResult: 0,
          }),
          stderr: "",
        };
      },
    });
    assert.deepEqual(psCommands, ["powershell.exe", "pwsh"]);
    assert.equal(winStatus.supported, true);
    assert.equal(winStatus.installed, true);
    assert.equal(winStatus.loaded, true);
    assert.equal(winStatus.state, "Ready");
    assert.equal(winStatus.lastTaskResult, 0);
    assert.equal(winStatus.launcher, "vbs");
    assert.equal(winStatus.intervalSeconds, 60);
    assert.equal(winStatus.nodePath, "C:\\Program Files\\nodejs\\node.exe");
    assert.equal(winStatus.logFile, "C:\\Users\\alice\\custom & mem\\logs\\health-monitor.log");
    assert.equal(winStatus.dataDir, "C:\\Users\\alice\\custom & mem");
    assert.equal(winStatus.claudeDir, "C:\\Users\\alice\\custom-claude");
    assert.equal(winStatus.relay, "http://127.0.0.1:20400");

    // 4b. 验证 conhost 与 direct 启动器 XML 也可准确解析
    const conhostStatus = getScheduleStatus({
      platform: "win32",
      runCommand: (cmd) => (cmd.endsWith("schtasks.exe")
        ? { status: 0, stdout: conhostXml.xml, stderr: "" }
        : { status: 0, stdout: JSON.stringify({ state: "Running", lastTaskResult: 0 }), stderr: "" }),
    });
    assert.equal(conhostStatus.launcher, "conhost");
    assert.equal(conhostStatus.intervalSeconds, 90);
    assert.equal(conhostStatus.nodePath, "C:\\Program Files\\nodejs\\node.exe");

    const directStatus = getScheduleStatus({
      platform: "win32",
      runCommand: (cmd) => (cmd.endsWith("schtasks.exe")
        ? { status: 0, stdout: directXml.xml, stderr: "" }
        : { status: 0, stdout: JSON.stringify({ state: "Disabled", lastTaskResult: 0 }), stderr: "" }),
    });
    assert.equal(directStatus.launcher, "direct");
    assert.equal(directStatus.loaded, false);
    assert.equal(directStatus.intervalSeconds, 300);

    const winAbsent = getScheduleStatus({
      platform: "win32",
      runCommand: () => ({ status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." }),
    });
    assert.equal(winAbsent.supported, true);
    assert.equal(winAbsent.installed, false);
    assert.equal(winAbsent.loaded, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Linux 平台 install/uninstall 返回含 crontab 提示的错误，getScheduleStatus 返回 supported=false", () => {
  assert.throws(
    () => installSchedule({
      platform: "linux",
      homeDir: "/home/alice",
      dataDir: "/home/alice/.claude-mem",
      nodePath: "/usr/local/bin/node",
    }),
    /crontab -e/,
  );

  assert.throws(
    () => uninstallSchedule({
      platform: "linux",
      homeDir: "/home/alice",
    }),
    /crontab -e/,
  );

  const st = getScheduleStatus({
    platform: "linux",
    homeDir: "/home/alice",
    dataDir: "/home/alice/.claude-mem",
    nodePath: "/usr/local/bin/node",
  });
  assert.equal(st.supported, false);
  assert.equal(st.installed, false);
  assert.ok(st.cronExample.includes("health-monitor.mjs"));
  assert.ok(st.cronExample.includes("--log-file"));
});
