import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCli } from "../bin/claude-mem-patches.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "claude-mem-patches.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;

const SAMPLE_WORKER_JS = [
  "var P = class {",
  '  providerName="OpenAI-compatible";',
  "  missingApiKeyError(){ return new Error('m'); }",
  "  async query(e,r,n,o,i,s){ if(!r.apiUrl||!r.model)throw this.missingApiKeyError(); return this.queryChatCompletions(e,'k',1,r,n,o,i,s?.sessionId); }",
  "  async requestChatCompletion(e,r,n,o,i,s,a,l,c){ let u=e.preset.label,d=e.preset.sessionHeader; return send({headers:{'Content-Type':'application/json','x-client-request-id':i,...d&&l?{[d]:l}:{}},body:{model:e.model,messages:n}}); }",
  "};",
].join("\n");

function makeIsolatedEnv(tmpHome, extra = {}) {
  const stripKeys = new Set([
    "home",
    "userprofile",
    "claude_mem_data_dir",
    "claude_config_dir",
    "claude_mem_relay_origins",
    "claude_mem_auto_patch",
    "claude_mem_notify",
    "claude_mem_node_path",
    "claude_mem_terminal_notifier",
  ]);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!stripKeys.has(k.toLowerCase())) env[k] = v;
  }
  return {
    ...env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    ...extra,
  };
}

function runCliSubprocess(args, tmpHome, extraEnv = {}, cwd = tmpHome) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: makeIsolatedEnv(tmpHome, extraEnv),
    windowsHide: true,
    timeout: 20_000,
  });
}

test("CLI --help / -h 与 --version / -v 输出完整用法和版本号", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cli-help-"));
  try {
    for (const flag of ["--help", "-h"]) {
      const res = runCliSubprocess([flag], tmpHome);
      assert.equal(res.status, 0);
      assert.equal(res.stderr, "");
      assert.ok(res.stdout.includes("claude-mem-patches"));
      assert.ok(res.stdout.includes("status"));
      assert.ok(res.stdout.includes("apply"));
      assert.ok(res.stdout.includes("restore"));
      assert.ok(res.stdout.includes("monitor"));
      assert.ok(res.stdout.includes("deploy"));
      assert.ok(res.stdout.includes("schedule"));
    }

    for (const flag of ["--version", "-v"]) {
      const res = runCliSubprocess([flag], tmpHome);
      assert.equal(res.status, 0);
      assert.equal(res.stderr, "");
      assert.equal(res.stdout.trim(), PKG_VERSION);
    }

    const subHelp = runCliSubprocess(["schedule", "--help"], tmpHome);
    assert.equal(subHelp.status, 0);
    assert.ok(subHelp.stdout.includes("schedule install"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("CLI 拒绝未知子命令、非法参数、空 --relay、低 --interval 与非法 --launcher", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cli-err-"));
  try {
    const cases = [
      [[], /用法|子命令/],
      [["unknown-cmd"], /未知子命令/],
      [["monitor"], /monitor/],
      [["monitor", "bogus"], /未知.*monitor/],
      [["schedule"], /schedule/],
      [["schedule", "bogus"], /未知.*schedule/],
      [["status", "--unknown-flag"], /未知参数|不支持/],
      [["status", "extra-arg"], /多余参数|未知参数/],
      [["status", "--relay", ""], /Relay|空/],
      [["status", "--relay="], /Relay|空/],
      [["restore", "--relay", "http://127.0.0.1:20200"], /不支持|未知参数/],
      [["monitor", "run", "--log-file", "--json"], /缺少参数值/],
      [["schedule", "install", "--interval", "30", "--dry-run"], /60/],
      [["schedule", "install", "--interval", "60.5", "--dry-run"], /整数|60/],
      [["schedule", "install", "--interval", "abc", "--dry-run"], /整数|60/],
      [["schedule", "install", "--interval", "9999999999999999999999", "--dry-run"], /整数|之间/],
      [["schedule", "install", "--launcher", "invalid", "--dry-run"], /Windows|vbs|conhost|direct/],
      [["schedule", "install", "--node-path", "node", "--dry-run"], /绝对路径/],
    ];

    if (process.platform !== "win32") {
      cases.push([["schedule", "install", "--launcher", "vbs", "--dry-run"], /Windows/]);
    }

    for (const [args, pattern] of cases) {
      const res = runCliSubprocess(args, tmpHome);
      assert.equal(res.status, 1, `期望退出码 1: ${args.join(" ")}`);
      assert.match(res.stderr, pattern, `错误输出不匹配: ${args.join(" ")} -> ${res.stderr}`);
      assert.match(res.stderr, /--help/, `参数错误应附带用法提示: ${args.join(" ")} -> ${res.stderr}`);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("CLI 补丁全生命周期：status / apply / 幂等 / Relay 策略切换 / restore 暂停 / 再 apply 恢复与不兼容退出码 2", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cli-patch-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins", "marketplaces", "thedotmack", "plugin", "scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    const workerPath = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerPath, SAMPLE_WORKER_JS, "utf8");

    // 1. status --json 与人类可读 status
    const stJsonRes = runCliSubprocess(["status", "--json"], tmpHome);
    assert.equal(stJsonRes.status, 0);
    assert.equal(stJsonRes.stderr, "");
    const stJson = JSON.parse(stJsonRes.stdout);
    assert.equal(stJson.targets.length, 1);
    assert.equal(stJson.targets[0].status, "unpatched");

    const stHumanRes = runCliSubprocess(["status"], tmpHome);
    assert.equal(stHumanRes.status, 0);
    assert.ok(stHumanRes.stdout.includes("worker-service.cjs"));

    // 2. 首次 apply --json
    const apply1Res = runCliSubprocess(["apply", "--json"], tmpHome);
    assert.equal(apply1Res.status, 0);
    const apply1 = JSON.parse(apply1Res.stdout);
    assert.equal(apply1.patchedCount, 1);
    assert.equal(apply1.autoPatchPaused, false);

    // 3. 二次 apply --json 幂等
    const apply2Res = runCliSubprocess(["apply", "--json"], tmpHome);
    assert.equal(apply2Res.status, 0);
    const apply2 = JSON.parse(apply2Res.stdout);
    assert.equal(apply2.patchedCount, 0);
    assert.equal(apply2.targets[0].status, "patched");

    // 4. 切换自定义 Relay 策略
    const switchRes = runCliSubprocess(["apply", "--relay", "http://127.0.0.1:20200", "--json"], tmpHome);
    assert.equal(switchRes.status, 0);
    const switchJson = JSON.parse(switchRes.stdout);
    assert.equal(switchJson.patchedCount, 1);
    assert.equal(switchJson.targets[0].changedPolicyFrom, "default");

    // 5. restore --json 还原原版并置 autoPatchPaused=true
    const restoreRes = runCliSubprocess(["restore", "--json"], tmpHome);
    assert.equal(restoreRes.status, 0);
    const restoreJson = JSON.parse(restoreRes.stdout);
    assert.equal(restoreJson.restored.length, 1);
    assert.equal(restoreJson.autoPatchPaused, true);
    assert.equal(fs.readFileSync(workerPath, "utf8"), SAMPLE_WORKER_JS);

    // 6. 再次 apply --json 解除暂停
    const resumeRes = runCliSubprocess(["apply", "--json"], tmpHome);
    assert.equal(resumeRes.status, 0);
    const resumeJson = JSON.parse(resumeRes.stdout);
    assert.equal(resumeJson.patchedCount, 1);
    assert.equal(resumeJson.autoPatchPaused, false);

    // 7. 不兼容目标文件：status 与 apply 均返回退出码 2
    fs.writeFileSync(workerPath, "export function totallyChangedUpstreams() { return 1; }\n", "utf8");
    const incompatStatus = runCliSubprocess(["status", "--json"], tmpHome);
    assert.equal(incompatStatus.status, 2);
    assert.equal(JSON.parse(incompatStatus.stdout).incompatibleCount, 1);

    const incompatApply = runCliSubprocess(["apply", "--json"], tmpHome);
    assert.equal(incompatApply.status, 2);
    assert.equal(JSON.parse(incompatApply.stdout).incompatibleCount, 1);

    // 8. 相对路径 --data-dir / --claude-dir 必须落盘绝对 backupPath，跨工作目录策略切换与还原均成功
    const dirA = path.join(tmpHome, "cwd-a");
    const dirB = path.join(tmpHome, "cwd-b");
    const relDataAbs = path.join(dirA, "rel-data");
    const relClaudeAbs = path.join(dirA, "rel-claude");
    const relMarket = path.join(relClaudeAbs, "plugins", "marketplaces", "thedotmack", "plugin", "scripts");
    fs.mkdirSync(relDataAbs, { recursive: true });
    fs.mkdirSync(relMarket, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const relWorker = path.join(relMarket, "worker-service.cjs");
    fs.writeFileSync(relWorker, SAMPLE_WORKER_JS, "utf8");

    const relApply = runCliSubprocess(
      ["apply", "--data-dir", "./rel-data", "--claude-dir", "./rel-claude", "--json"],
      tmpHome,
      {},
      dirA,
    );
    assert.equal(relApply.status, 0, relApply.stderr);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(relDataAbs, "backups", "worker-patches", "manifest.json"), "utf8"),
    );
    const manifestEntry = Object.values(manifest.entries)[0];
    assert.equal(path.isAbsolute(manifestEntry.backupPath), true);

    const crossSwitch = runCliSubprocess(
      ["apply", "--data-dir", relDataAbs, "--claude-dir", relClaudeAbs, "--relay", "http://127.0.0.1:20200", "--json"],
      tmpHome,
      {},
      dirB,
    );
    assert.equal(crossSwitch.status, 0, crossSwitch.stderr);
    assert.equal(JSON.parse(crossSwitch.stdout).patchedCount, 1);

    const crossRestore = runCliSubprocess(
      ["restore", "--data-dir", relDataAbs, "--claude-dir", relClaudeAbs, "--json"],
      tmpHome,
      {},
      dirB,
    );
    assert.equal(crossRestore.status, 0, crossRestore.stderr);
    assert.equal(JSON.parse(crossRestore.stdout).restored.length, 1);
    assert.equal(fs.readFileSync(relWorker, "utf8"), SAMPLE_WORKER_JS);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("CLI deploy、monitor（含无 --log-file 纯 JSON 隔离与 test-notify）及 schedule dry-run", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cli-ops-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const scriptsDir = path.join(dataDir, "scripts");
    const marketDir = path.join(claudeDir, "plugins", "marketplaces", "thedotmack", "plugin", "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });

    const unrelated = path.join(scriptsDir, "custom-hook.mjs");
    fs.writeFileSync(unrelated, "// keep intact\n", "utf8");
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ CLAUDE_MEM_WORKER_HOST: "127.0.0.1", CLAUDE_MEM_WORKER_PORT: "1" }),
      "utf8",
    );
    const workerPath = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerPath, SAMPLE_WORKER_JS, "utf8");

    // 1. deploy --dry-run --json 与 deploy --json
    const dryDeploy = runCliSubprocess(["deploy", "--dry-run", "--json"], tmpHome);
    assert.equal(dryDeploy.status, 0);
    const dryDeployJson = JSON.parse(dryDeploy.stdout);
    assert.equal(dryDeployJson.dryRun, true);
    assert.equal(dryDeployJson.files.length, 5);
    assert.ok(dryDeployJson.files.every((f) => f.status === "would_update"));
    assert.equal(fs.existsSync(path.join(scriptsDir, "health-monitor.mjs")), false);

    const realDeploy = runCliSubprocess(["deploy", "--json"], tmpHome);
    assert.equal(realDeploy.status, 0);
    const realDeployJson = JSON.parse(realDeploy.stdout);
    assert.ok(realDeployJson.files.every((f) => f.status === "updated"));
    assert.equal(fs.readFileSync(unrelated, "utf8"), "// keep intact\n");

    // 2. monitor status --json 与人类可读 monitor status（告警需输出真实 key 与中文摘要，绝不出现 undefined）
    const monStatus = runCliSubprocess(["monitor", "status", "--json"], tmpHome);
    assert.equal(monStatus.status, 0);
    const monStatusJson = JSON.parse(monStatus.stdout);
    assert.equal(monStatusJson.workerPatch.targets.length, 1);
    assert.equal(monStatusJson.workerPatch.targets[0].status, "unpatched");
    assert.ok(monStatusJson.issues.length >= 1);

    const monStatusHuman = runCliSubprocess(["monitor", "status"], tmpHome);
    assert.equal(monStatusHuman.status, 0);
    assert.equal(monStatusHuman.stderr, "");
    assert.ok(monStatusHuman.stdout.includes("worker_unreachable"));
    assert.equal(monStatusHuman.stdout.includes("undefined"), false);

    // 3. monitor run --notify none --no-auto-patch --log-file <tmpLog> --json：stdout 纯 JSON 且 stderr 为空
    const logFile = path.join(dataDir, "logs", "cli-monitor.log");
    const monRunWithLog = runCliSubprocess(
      ["monitor", "run", "--notify", "none", "--no-auto-patch", "--log-file", logFile, "--json"],
      tmpHome,
    );
    assert.equal(monRunWithLog.status, 0);
    assert.equal(monRunWithLog.stderr, "");
    const monRunLogJson = JSON.parse(monRunWithLog.stdout);
    assert.equal(monRunLogJson.action.type, "alert");
    assert.equal(fs.readFileSync(workerPath, "utf8"), SAMPLE_WORKER_JS);
    assert.ok(fs.readFileSync(logFile, "utf8").includes("[ALERT]"));

    // 4. 不带 --log-file 但触发自动补丁与健康告警事件：monitor run --notify none --json 的 stdout 仍为纯合法 JSON
    // 重置状态确保本轮同时触发补丁事件与告警日志事件
    fs.rmSync(path.join(dataDir, "state"), { recursive: true, force: true });
    const monRunNoLog = runCliSubprocess(["monitor", "run", "--notify", "none", "--json"], tmpHome);
    assert.equal(monRunNoLog.status, 0);
    assert.equal(monRunNoLog.stderr, "");
    const monRunNoLogJson = JSON.parse(monRunNoLog.stdout);
    assert.equal(monRunNoLogJson.action.type, "alert");
    assert.ok(monRunNoLogJson.patchResult && monRunNoLogJson.patchResult.patchedFiles.length === 1);
    assert.ok(Array.isArray(monRunNoLogJson.logs) && monRunNoLogJson.logs.length >= 2);
    assert.ok(monRunNoLogJson.logs.some((l) => l.includes("[ALERT]")));

    // 4b. monitor run --log-file 运行期异常时，脱敏错误写入 logFile 且 stderr 为空
    const errLogFile = path.join(dataDir, "logs", "cli-monitor-err.log");
    const brokenDataDir = path.join(tmpHome, "broken-data");
    fs.mkdirSync(path.join(brokenDataDir, "state", "health-monitor-state.json"), { recursive: true });
    fs.writeFileSync(
      path.join(brokenDataDir, "settings.json"),
      JSON.stringify({ CLAUDE_MEM_WORKER_HOST: "127.0.0.1", CLAUDE_MEM_WORKER_PORT: "1" }),
      "utf8",
    );
    const monRunErr = runCliSubprocess(
      ["monitor", "run", "--notify", "none", "--no-auto-patch", "--data-dir", brokenDataDir, "--log-file", errLogFile],
      tmpHome,
    );
    assert.equal(monRunErr.status, 1);
    assert.equal(monRunErr.stderr, "");
    assert.match(fs.readFileSync(errLogFile, "utf8"), /\[ERROR\]/);

    // 5. monitor test-notify --notify none（退出码 0）与 CI=true --notify auto（严格模式退出码 1）
    const notifyNone = runCliSubprocess(["monitor", "test-notify", "--notify", "none", "--json"], tmpHome);
    assert.equal(notifyNone.status, 0);
    assert.equal(JSON.parse(notifyNone.stdout).skipped, true);

    const notifyCiFail = runCliSubprocess(["monitor", "test-notify", "--notify", "auto"], tmpHome, { CI: "true" });
    assert.equal(notifyCiFail.status, 1);
    assert.ok(notifyCiFail.stderr.length > 0);

    // 6. schedule install/uninstall --dry-run --json 与自定义 Relay 提示
    if (process.platform === "darwin" || process.platform === "win32") {
      const schedInstall = runCliSubprocess(["schedule", "install", "--dry-run", "--json"], tmpHome);
      assert.equal(schedInstall.status, 0);
      const schedInstallJson = JSON.parse(schedInstall.stdout);
      assert.equal(schedInstallJson.dryRun, true);
      assert.equal(schedInstallJson.installed, false);

      const schedRelayHuman = runCliSubprocess(
        ["schedule", "install", "--relay", "http://127.0.0.1:20200", "--dry-run"],
        tmpHome,
      );
      assert.equal(schedRelayHuman.status, 0);
      assert.ok(schedRelayHuman.stdout.includes("schedule install"));

      const schedUninstall = runCliSubprocess(["schedule", "uninstall", "--dry-run", "--json"], tmpHome);
      assert.equal(schedUninstall.status, 0);
      const schedUninstallJson = JSON.parse(schedUninstall.stdout);
      assert.equal(schedUninstallJson.dryRun, true);
      assert.equal(schedUninstallJson.uninstalled, false);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runCli monitor test-notify 与 monitor run 正确透传 --log-file/默认日志 openPath 与通知分组", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cli-notify-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const customLog = path.join(dataDir, "logs", "custom-alert.log");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "settings.json"),
      JSON.stringify({ CLAUDE_MEM_WORKER_HOST: "127.0.0.1", CLAUDE_MEM_WORKER_PORT: "1" }),
      "utf8",
    );

    // 1. monitor test-notify 支持 --data-dir 与 --log-file，优先使用显式 --log-file 并带 test 分组。
    const testCalls = [];
    let out1 = "";
    const code1 = await runCli(
      ["monitor", "test-notify", "--data-dir", "/Users/demo/.claude-mem", "--log-file", "/Users/demo/.claude-mem/logs/custom-alert.log", "--json"],
      {
        platform: "darwin",
        homeDir: "/Users/demo",
        env: { HOME: "/Users/demo" },
        stdout: (t) => { out1 += t; },
        stderr: () => {},
        sendNotification: (payload, opts) => {
          testCalls.push({ payload, opts });
          return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
        },
      },
    );
    assert.equal(code1, 0);
    assert.equal(JSON.parse(out1).channel, "terminal-notifier");
    assert.equal(testCalls.length, 1);
    assert.equal(testCalls[0].opts.group, "com.claude-mem.health-monitor.test");
    assert.equal(testCalls[0].opts.openPath, "/Users/demo/.claude-mem/logs/custom-alert.log");

    // 2. monitor test-notify 未传 --data-dir/--log-file 时，按目标平台拼接默认 <homeDir>/.claude-mem/logs/health-monitor.log。
    const defaultCalls = [];
    const code2 = await runCli(
      ["monitor", "test-notify", "--json"],
      {
        platform: "darwin",
        homeDir: "/Users/demo",
        env: { HOME: "/Users/demo" },
        stdout: () => {},
        stderr: () => {},
        sendNotification: (payload, opts) => {
          defaultCalls.push({ payload, opts });
          return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
        },
      },
    );
    assert.equal(code2, 0);
    assert.equal(defaultCalls.length, 1);
    assert.equal(defaultCalls[0].opts.group, "com.claude-mem.health-monitor.test");
    assert.equal(defaultCalls[0].opts.openPath, "/Users/demo/.claude-mem/logs/health-monitor.log");

    // 3. monitor run 触发告警时透传 health 分组与 --log-file 路径。
    const runCalls = [];
    const code3 = await runCli(
      ["monitor", "run", "--no-auto-patch", "--data-dir", dataDir, "--claude-dir", claudeDir, "--log-file", customLog, "--json"],
      {
        platform: process.platform,
        homeDir: tmpHome,
        env: { HOME: tmpHome, USERPROFILE: tmpHome },
        stdout: () => {},
        stderr: () => {},
        sendNotification: (payload, opts) => {
          runCalls.push({ payload, opts });
          return { delivered: true, skipped: false, degraded: false, channel: "terminal-notifier" };
        },
      },
    );
    assert.equal(code3, 0);
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].opts.group, "com.claude-mem.health-monitor.health");
    assert.equal(runCalls[0].opts.openPath, customLog);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
