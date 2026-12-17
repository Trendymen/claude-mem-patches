import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { resolveCanonicalPath } from "../scripts/lib/platform.mjs";
import { DEFAULT_RELAY_POLICY, parseRelayPolicy } from "../scripts/lib/relay-policy.mjs";
import {
  PATCH_ENGINE_REV,
  PATCH_MARKER,
  PATCH_VERSION,
  applyCacheKeyPatch,
  discoverWorkerTargets,
  findMatchingDelimiter,
  parseDaemonCommandLine,
  readAutoPatchControl,
  reconcileWorkerPatches,
  resolveBunBinary,
  restartWorkerDaemon,
  restoreWorkerPatches,
  sha256Text,
  splitTopLevelArguments,
} from "../scripts/patch-worker-cache-key.mjs";

const PATCH_SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/patch-worker-cache-key.mjs",
);

// 构造包含干扰类 OpenRouterProvider 与目标类 OpenAICompatProvider 的模拟压缩源码。
function buildSampleWorkerBundle(opts = {}) {
  const {
    queryCfgVar = "r",
    cfgVar = "e",
    keyVar = "r",
    msgVar = "n",
    maxTokVar = "o",
    reqIdVar = "i",
    sigVar = "s",
    liveVar = "a",
    sessVar = "l",
    reasonVar = "c",
    labelVar = "u",
    hdrVar = "d",
    ctxVar = "s",
    tailArg = `${ctxVar}?.sessionId`,
    modelExpr = `${cfgVar}.model`,
    extraHeader = "",
    extraBody = "",
    providerName = "OpenAI-compatible",
  } = opts;

  return [
    "#!/usr/bin/env bun",
    "const observerGenerationId = 'gen-ref';",
    "class BaseProvider {}",
    // 干扰类：也包含同名 requestChatCompletion，确保补丁不会误伤它。
    `var ORProvider = class extends BaseProvider {`,
    `  providerName="OpenRouter";`,
    `  async requestChatCompletion(a,b,c){ return sendReq({url:a,headers:{"Content-Type":"application/json","x-client-request-id":b},body:{model:c,messages:[]}}); }`,
    `};`,
    `var CompatProvider = class extends BaseProvider {`,
    `  providerName="${providerName}";`,
    `  missingApiKeyError(){ return new Error("missing"); }`,
    `  async query(e,${queryCfgVar},n,o,i,${ctxVar}){`,
    `    const templateText = \`hello \${{nested:1}.nested}\`;`,
    `    const regexTest = /foo\\}bar/i;`,
    `    let x = 1; const divCheck = x++ / 2; const propDiv = ({in: 4}).in / 2;`,
    `    if(!${queryCfgVar}.apiUrl||!${queryCfgVar}.model)throw this.missingApiKeyError();`,
    `    return await runPool({poolId:"p"},({key:k,poolSize:ps})=>this.queryChatCompletions(e,k,ps,${queryCfgVar},n,o,i,${tailArg}));`,
    `  }`,
    `  async requestChatCompletion(${cfgVar},${keyVar},${msgVar},${maxTokVar},${reqIdVar},${sigVar},${liveVar},${sessVar},${reasonVar}){`,
    `    let ${labelVar}=${cfgVar}.preset.label,${hdrVar}=${cfgVar}.preset.sessionHeader,p=${reasonVar}!==void 0;`,
    `    let f=m=>sendReq({`,
    `      url:${cfgVar}.apiUrl,`,
    `      headers:{"Content-Type":"application/json","x-client-request-id":${reqIdVar},...${keyVar}?{Authorization:\`Bearer \${${keyVar}}\`}:{},...${hdrVar}&&${sessVar}?{[${hdrVar}]:${sessVar}}:{}${extraHeader}},`,
    `      body:{model:${modelExpr},messages:${msgVar},temperature:.3${extraBody},...m?${reasonVar}:{}},`,
    `      maxOutputTokens:${maxTokVar}`,
    `    });`,
    `    return await f(p);`,
    `  }`,
    `  async queryChatCompletions(e,k,ps,r,n,o,i,sess){`,
    `    return this.requestChatCompletion(r,k,e,1024,"req-1",n,null,sess,void 0);`,
    `  }`,
    `};`,
    "globalThis.__CompatProvider = CompatProvider;",
    "globalThis.__ORProvider = ORProvider;",
  ].join("\n");
}

function executePatchedBundle(code) {
  const captured = [];
  const sandbox = {
    runPool: async (_opts, fn) => fn({ key: "test-api-key", poolSize: 1 }),
    sendReq: async (req) => {
      captured.push(req);
      return { ok: true };
    },
  };
  const stripped = code.replace(/^#![^\r\n]*/, "");
  vm.runInNewContext(stripped, sandbox);
  return {
    CompatProvider: sandbox.__CompatProvider,
    ORProvider: sandbox.__ORProvider,
    captured,
  };
}

test("词法扫描正确处理字符串、模板插值、注释、正则、自增除法与成员除法", () => {
  const sample = `class X { a = "}"; b = \`x \${ { k: "}" } }\`; /* } */ c = /\\}/g; d = a++ / b; e = a-- / b; f = o.in / 2; g() { return 1; } } const tail = 2;`;
  const openIdx = sample.indexOf("{");
  const closeIdx = findMatchingDelimiter(sample, openIdx, "{", "}");
  assert.equal(sample.slice(closeIdx, closeIdx + 17), "} const tail = 2;");

  const callSample = `fn(a, /',"/g, \`t \${foo(1, 2)}\`, s?.sessionId)`;
  const args = splitTopLevelArguments(callSample, callSample.indexOf("("), callSample.lastIndexOf(")"));
  assert.deepEqual(args.map((x) => x.text.trim()), ["a", "/',\"/g", "`t ${foo(1, 2)}`", "s?.sessionId"]);
});

test("补丁精准注入且对外部端点与带 sessionHeader 预设保持零改变", async () => {
  const source = buildSampleWorkerBundle();
  const first = applyCacheKeyPatch(source);
  assert.equal(first.status, "patchable");
  assert.equal(first.changed, true);
  assert.ok(first.code.includes(PATCH_MARKER));

  // 二次执行必须判定为已打补丁且不再改动。
  const second = applyCacheKeyPatch(first.code);
  assert.equal(second.status, "already_patched");
  assert.equal(second.changed, false);
  assert.equal(second.code, first.code);

  const { CompatProvider, ORProvider, captured } = executePatchedBundle(first.code);
  const compat = new CompatProvider();

  // 1. 本机 10100 Relay（custom 预设）：优先使用 generationId 并写入三头 + prompt_cache_key。
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sess-fallback-111", generationId: "gen-uuid-999" },
  );
  assert.equal(captured[0].headers.session_id, "gen-uuid-999");
  assert.equal(captured[0].headers["session-id"], "gen-uuid-999");
  assert.equal(captured[0].headers["thread-id"], "gen-uuid-999");
  assert.equal(captured[0].body.prompt_cache_key, "gen-uuid-999");

  // 2. 本机 127.0.0.1:10101 缺失 generationId 时退回 sessionId。
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://127.0.0.1:10101/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sha256-session-abc" },
  );
  assert.equal(captured[1].headers.session_id, "sha256-session-abc");
  assert.equal(captured[1].headers["session-id"], "sha256-session-abc");
  assert.equal(captured[1].headers["thread-id"], "sha256-session-abc");
  assert.equal(captured[1].body.prompt_cache_key, "sha256-session-abc");

  // 3. 外部无 sessionHeader 端点（Gemini）和本地其他端口（8080）零改变。
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: "gemini", preset: { label: "Gemini" } },
    null,
    1000,
    null,
    { sessionId: "sess-1", generationId: "gen-1" },
  );
  assert.equal("session_id" in captured[2].headers, false);
  assert.equal("session-id" in captured[2].headers, false);
  assert.equal("thread-id" in captured[2].headers, false);
  assert.equal("prompt_cache_key" in captured[2].body, false);

  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://localhost:8080/v1/chat/completions", model: "local", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sess-1", generationId: "gen-1" },
  );
  assert.equal("session_id" in captured[3].headers, false);
  assert.equal("prompt_cache_key" in captured[3].body, false);

  // 4. 外部带 preset.sessionHeader 的预设（如内置 opencode-go）：必须继续发送原 sessionId，零改变。
  await compat.query(
    [{ role: "user", content: "hi" }],
    {
      apiUrl: "https://opencode.ai/inference/go/openai/v1/chat/completions",
      model: "glm-5",
      preset: { label: "OpenCode Go", sessionHeader: "x-opencode-session" },
    },
    null,
    1000,
    null,
    { sessionId: "stable-sha256-session", generationId: "ephemeral-gen-uuid" },
  );
  assert.equal(captured[4].headers["x-opencode-session"], "stable-sha256-session");
  assert.equal("session_id" in captured[4].headers, false);
  assert.equal("session-id" in captured[4].headers, false);
  assert.equal("thread-id" in captured[4].headers, false);
  assert.equal("prompt_cache_key" in captured[4].body, false);

  // 5. 即使本机 10100 配了自带 sessionHeader 的预设，也不破坏原 sessionId 且不注入额外字段。
  await compat.query(
    [{ role: "user", content: "hi" }],
    {
      apiUrl: "http://localhost:10100/v1/chat/completions",
      model: "example-model",
      preset: { label: "OpenCode", sessionHeader: "x-opencode-session" },
    },
    null,
    1000,
    null,
    { sessionId: "stable-sess-2", generationId: "gen-ignored" },
  );
  assert.equal(captured[5].headers["x-opencode-session"], "stable-sess-2");
  assert.equal("session-id" in captured[5].headers, false);
  assert.equal("thread-id" in captured[5].headers, false);
  assert.equal("prompt_cache_key" in captured[5].body, false);

  // 6. 非法会话键（含空白）不注入。
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "bad key with spaces" },
  );
  assert.equal("session-id" in captured[6].headers, false);
  assert.equal("prompt_cache_key" in captured[6].body, false);

  // 7. 干扰类 OpenRouterProvider 未受任何影响。
  const orProvider = new ORProvider();
  await orProvider.requestChatCompletion("http://localhost:10100/v1/chat/completions", "req-or", "m");
  assert.equal("session-id" in captured[7].headers, false);
  assert.equal("prompt_cache_key" in captured[7].body, false);
});

test("未来版本重新混淆变量名后依然能机械化识别并正确补丁", async () => {
  const renamedSource = buildSampleWorkerBundle({
    queryCfgVar: "qCfg",
    cfgVar: "cfgObj",
    keyVar: "apiSecret",
    msgVar: "msgList",
    maxTokVar: "maxOut",
    reqIdVar: "attemptId",
    sigVar: "abortSig",
    liveVar: "streamLive",
    sessVar: "convKey",
    reasonVar: "reasonOpt",
    labelVar: "lbl",
    hdrVar: "sessHdr",
    ctxVar: "metaCtx",
  });

  const res = applyCacheKeyPatch(renamedSource);
  assert.equal(res.status, "patchable");
  assert.equal(res.details.queryConfigVar, "qCfg");
  assert.equal(res.details.configVar, "cfgObj");
  assert.equal(res.details.sessionHeaderVar, "sessHdr");
  assert.equal(res.details.sessionKeyVar, "convKey");

  const { CompatProvider, captured } = executePatchedBundle(res.code);
  await new CompatProvider().query(
    [{ role: "user", content: "hello" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    500,
    null,
    { sessionId: "s-old", generationId: "g-new" },
  );
  assert.equal(captured[0].headers.session_id, "g-new");
  assert.equal(captured[0].headers["session-id"], "g-new");
  assert.equal(captured[0].headers["thread-id"], "g-new");
  assert.equal(captured[0].body.prompt_cache_key, "g-new");
});

test("代码结构大变、复合 model 表达式、旧版自家标记与上游自带 prompt_cache_key 均准确区分", () => {
  // 1. 尾参结构变化。
  const brokenCall = buildSampleWorkerBundle({ tailArg: "buildSessionObject(s)" });
  assert.equal(applyCacheKeyPatch(brokenCall).status, "incompatible");

  // 2. 复合 model 表达式（如 e.model.trim() / e.model || "fallback"）必须判不兼容。
  const trimModel = buildSampleWorkerBundle({ modelExpr: "e.model.trim()" });
  assert.equal(applyCacheKeyPatch(trimModel).status, "incompatible");
  const fallbackModel = buildSampleWorkerBundle({ modelExpr: 'e.model || "fallback"' });
  assert.equal(applyCacheKeyPatch(fallbackModel).status, "incompatible");

  // 3. 缺少 preset.sessionHeader。
  const brokenHeader = buildSampleWorkerBundle().replace(".preset.sessionHeader", ".preset.customKeyHeader");
  assert.equal(applyCacheKeyPatch(brokenHeader).status, "incompatible");

  // 4. 上游自身已出现 prompt_cache_key（无论是否含粘性头）一律停下提示人工核对。
  const upstreamWithKeys = buildSampleWorkerBundle({
    tailArg: "s?.generationId||s?.sessionId",
    extraHeader: ',"session-id":l,"thread-id":l',
    extraBody: ",prompt_cache_key:l",
  });
  const upstreamRes = applyCacheKeyPatch(upstreamWithKeys);
  assert.equal(upstreamRes.status, "incompatible");
  assert.match(upstreamRes.reason, /prompt_cache_key/);

  // 5. 自家旧版标记（v1/v2）必须判为 legacy_patched。
  const patchedV3 = applyCacheKeyPatch(buildSampleWorkerBundle()).code;
  const legacyV2 = patchedV3.replace(PATCH_MARKER, "/*cmem-relay-cache-key-v2*/");
  const legacyRes = applyCacheKeyPatch(legacyV2);
  assert.equal(legacyRes.status, "legacy_patched");
  assert.equal(legacyRes.legacyVersion, "v2");

  // 6. 残缺当前版本标记。
  const halfMarker = buildSampleWorkerBundle().replace("temperature:.3", `temperature:.3${PATCH_MARKER}`);
  assert.equal(applyCacheKeyPatch(halfMarker).status, "incompatible");
});

test("parseDaemonCommandLine 与 resolveBunBinary 拒绝相对路径和目录并兼容位置参数", () => {
  const normal = parseDaemonCommandLine(
    "/Users/demo/.bun/bin/bun --no-install /Users/demo/.claude/plugins/cache/thedotmack/claude-mem/17.2.1/scripts/worker-service.cjs --daemon",
  );
  assert.equal(normal.bunPath, "/Users/demo/.bun/bin/bun");
  assert.equal(
    normal.workerPath,
    "/Users/demo/.claude/plugins/cache/thedotmack/claude-mem/17.2.1/scripts/worker-service.cjs",
  );

  // 路径含空格且后跟位置参数（如 start），以及相对 bun 名应被忽略。
  const spacedStart = parseDaemonCommandLine(
    "bun --no-install /Users/demo user/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs start",
  );
  assert.equal(spacedStart.bunPath, null);
  assert.equal(
    spacedStart.workerPath,
    "/Users/demo user/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs",
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-bun-resolve-"));
  try {
    const dirAsBun = path.join(tmpDir, "fake-bun-dir");
    fs.mkdirSync(dirAsBun, { mode: 0o755 });
    const fakeBun = path.join(tmpDir, "real-bun");
    fs.writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });

    // 目录与相对路径不得被选中，应落到真正的可执行文件。
    assert.equal(
      resolveBunBinary({ homeDir: tmpDir, activeBunPath: dirAsBun, envBunPath: "bun" }),
      resolveBunBinary({ homeDir: tmpDir, activeBunPath: null, envBunPath: "" }),
    );
    assert.equal(
      resolveBunBinary({ homeDir: tmpDir, activeBunPath: dirAsBun, envBunPath: fakeBun }),
      fakeBun,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("restartWorkerDaemon 严格校验新 PID 变化、非 JSON 错误响应与精简 PATH 注入", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-restart-test-"));
  try {
    const dataDir = path.join(tmpDir, ".claude-mem");
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeWorker = path.join(tmpDir, "worker-service.cjs");
    const fakeBun = path.join(tmpDir, "bun");
    fs.writeFileSync(fakeWorker, "// ok\n");
    fs.writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });

    let capturedEnvPath = "";
    let capturedWindowsHide = null;
    const fakeExec = (_cmd, _args, opts) => {
      capturedEnvPath = opts.env.PATH;
      capturedWindowsHide = opts.windowsHide;
      return "ok";
    };

    // 1. 新 PID 不同：重启成功并拼接 bun 与 node 目录到 PATH，附加 windowsHide。
    const okRes = await restartWorkerDaemon({
      homeDir: tmpDir,
      dataDir,
      bunPath: fakeBun,
      workerScript: fakeWorker,
      oldPid: 1001,
      execFile: fakeExec,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: "ok", pid: 2002, version: "17.2.1" }),
      }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.newPid, 2002);
    assert.equal(capturedWindowsHide, true);
    assert.ok(capturedEnvPath.includes(path.dirname(fakeBun)));
    assert.ok(capturedEnvPath.includes(path.dirname(process.execPath)));

    // 2. PID 未变化：必须判失败，防止旧进程继续运行却清掉 pendingRestart。
    const samePidRes = await restartWorkerDaemon({
      homeDir: tmpDir,
      dataDir,
      bunPath: fakeBun,
      workerScript: fakeWorker,
      oldPid: 1001,
      execFile: fakeExec,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: "ok", pid: 1001, version: "17.2.1" }),
      }),
    });
    assert.equal(samePidRes.ok, false);
    assert.match(samePidRes.error, /PID 未变化/);

    // 3. HTTP 502 返回纯文本 HTML 时保留真实状态码，不抛 JSON SyntaxError。
    const html502Res = await restartWorkerDaemon({
      homeDir: tmpDir,
      dataDir,
      bunPath: fakeBun,
      workerScript: fakeWorker,
      oldPid: 1001,
      execFile: fakeExec,
      fetch: async () => ({
        ok: false,
        status: 502,
        text: async () => "<html>Bad Gateway</html>",
      }),
    });
    assert.equal(html502Res.ok, false);
    assert.match(html502Res.error, /HTTP 502/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reconcileWorkerPatches 覆盖全流程：发现、补丁、版本缓存失效、旧版升级、失败清理、锁与还原暂停", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-patch-test-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const v1721Dir = path.join(claudeDir, "plugins/cache/thedotmack/claude-mem/17.2.1/scripts");
    const v1710Dir = path.join(claudeDir, "plugins/cache/thedotmack/claude-mem/17.1.0/scripts");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(v1721Dir, { recursive: true });
    fs.mkdirSync(v1710Dir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });

    const sampleCode = buildSampleWorkerBundle();
    const cacheWorker = path.join(v1721Dir, "worker-service.cjs");
    const orphanWorker = path.join(v1710Dir, "worker-service.cjs");
    const marketWorker = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(cacheWorker, sampleCode, "utf8");
    fs.writeFileSync(orphanWorker, sampleCode, "utf8");
    fs.writeFileSync(path.join(claudeDir, "plugins/cache/thedotmack/claude-mem/17.1.0/.orphaned_at"), "1", "utf8");
    fs.writeFileSync(marketWorker, sampleCode, "utf8");

    fs.writeFileSync(
      path.join(claudeDir, "plugins/installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "claude-mem@thedotmack": [
            { scope: "user", installPath: path.join(claudeDir, "plugins/cache/thedotmack/claude-mem/17.2.1"), version: "17.2.1" },
          ],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(dataDir, "worker.pid"), JSON.stringify({ pid: 43210, port: 37777 }), "utf8");

    const fakeBunCmd = process.platform === "win32"
      ? "C:\\Users\\test\\.bun\\bin\\bun.exe"
      : "/Users/test/.bun/bin/bun";
    const formatCmdLine = (workerFile) => (
      process.platform === "win32"
        ? `"${fakeBunCmd}" --no-install "${workerFile}" --daemon\n`
        : `${fakeBunCmd} --no-install ${workerFile} --daemon\n`
    );

    let activePid = 43210;
    let psLine = formatCmdLine(cacheWorker);
    let failNodeCheck = false;
    const fakeExecFile = (cmd, args, opts) => {
      if (cmd === "/bin/ps" || /powershell|pwsh/i.test(cmd)) return psLine;
      if (cmd === process.execPath && args[0] === "--check") {
        assert.ok(args[1].endsWith(".cjs"), `临时文件应保留 .cjs 后缀: ${args[1]}`);
        if (failNodeCheck) throw new Error("syntax check boom");
        return execFileSync(cmd, args, opts);
      }
      throw new Error(`unexpected execFile: ${cmd}`);
    };

    // 0. 若 PID 被无关进程复用，discoverWorkerTargets 不得误认该 PID。
    psLine = "/usr/sbin/syslogd\n";
    const unrelatedDiscovered = discoverWorkerTargets({ homeDir: tmpHome, dataDir, claudeDir, execFile: fakeExecFile });
    assert.equal(unrelatedDiscovered.runningPid, null);
    assert.equal(unrelatedDiscovered.activeDaemonPath, null);
    psLine = formatCmdLine(cacheWorker);

    // 1. 正常发现跳过 .orphaned_at 并准确标出 activeDaemon。
    const discovered = discoverWorkerTargets({ homeDir: tmpHome, dataDir, claudeDir, execFile: fakeExecFile });
    assert.equal(discovered.targets.length, 2);
    assert.equal(discovered.activeDaemonPath, resolveCanonicalPath(cacheWorker));

    // 2. node --check 失败时清理临时文件、回滚清单（无新增条目）、原文件不动。
    failNodeCheck = true;
    const failedCheckRes = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      execFile: fakeExecFile,
    });
    assert.equal(failedCheckRes.errors.length, 2);
    assert.equal(fs.readFileSync(cacheWorker, "utf8"), sampleCode);
    assert.equal(fs.readdirSync(v1721Dir).some((name) => name.includes(".patch-tmp.")), false);
    const rolledBackManifest = JSON.parse(fs.readFileSync(path.join(dataDir, "backups/worker-patches/manifest.json"), "utf8"));
    assert.deepEqual(rolledBackManifest.entries, {});
    failNodeCheck = false;

    // 3. 预设一份损坏旧备份，验证 ensureBackup 会检测哈希并重写干净备份；同时测试重启失败保留 pendingRestart。
    const backupDir = path.join(dataDir, "backups/worker-patches");
    fs.mkdirSync(backupDir, { recursive: true });
    const origSha = sha256Text(sampleCode);
    fs.writeFileSync(path.join(backupDir, `${origSha.slice(0, 16)}.worker-service.cjs.bak`), "CORRUPTED", "utf8");

    let restartShouldFail = true;
    let restartCalls = 0;
    const fakeRestart = async () => {
      restartCalls += 1;
      if (restartShouldFail) return { ok: false, oldPid: activePid, newPid: activePid, version: "17.2.1", error: "PID 未变化" };
      activePid += 1;
      return { ok: true, oldPid: activePid - 1, newPid: activePid, version: "17.2.1" };
    };

    const t0 = 1_700_000_000_000;
    const applyRes = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: true,
      nowMs: t0,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(applyRes.patchedFiles.length, 2);
    assert.equal(applyRes.restartResult.ok, false);
    assert.equal(applyRes.nextPatchState.pendingRestart, true);
    assert.equal(
      sha256Text(fs.readFileSync(path.join(backupDir, `${origSha.slice(0, 16)}.worker-service.cjs.bak`), "utf8")),
      origSha,
    );

    // 4. 缓存必须校验 patchVersion / engineRev；同版本命中缓存，旧版本缓存立即失效重评。
    const cachedHit = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: false,
      nowMs: t0 + 60_000,
      prevPatchState: applyRes.nextPatchState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(cachedHit.targets.every((t) => t.cached === true && t.status === "patched"), true);

    const staleVerState = structuredClone(cachedHit.nextPatchState);
    for (const entry of Object.values(staleVerState.files)) {
      entry.patchVersion = "v2";
    }
    const staleMiss = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: false,
      nowMs: t0 + 70_000,
      prevPatchState: staleVerState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(staleMiss.targets.every((t) => t.cached === false && t.status === "patched"), true);

    // 5. 外部已手动重启出新 PID 时，应自动清除 pendingRestart 不再重复重启。
    fs.writeFileSync(path.join(dataDir, "worker.pid"), JSON.stringify({ pid: 55555, port: 37777 }), "utf8");
    restartShouldFail = false;
    const extRestarted = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: true,
      nowMs: t0 + 400_000,
      prevPatchState: applyRes.nextPatchState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(extRestarted.nextPatchState.pendingRestart, false);
    assert.equal(restartCalls, 1);

    // 6. 模拟磁盘是旧版自家补丁 v2：基于验真的原版备份自动平滑升级到当前 PATCH_VERSION。
    const v2Code = fs.readFileSync(cacheWorker, "utf8").replace(PATCH_MARKER, "/*cmem-relay-cache-key-v2*/");
    fs.writeFileSync(cacheWorker, v2Code, "utf8");
    // 推进 mtime 避免 Windows 15.6ms 时间戳粒度下与同长 v3 文件误命中缓存。
    const futureTime = new Date(Date.now() + 2000);
    fs.utimesSync(cacheWorker, futureTime, futureTime);
    const manifestPath = path.join(backupDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.entries[resolveCanonicalPath(cacheWorker)].patchedSha256 = sha256Text(v2Code);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const upgradedFromV2 = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: true,
      nowMs: t0 + 800_000,
      prevPatchState: extRestarted.nextPatchState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(upgradedFromV2.patchedFiles.length, 1);
    assert.equal(upgradedFromV2.patchedFiles[0].upgradedFromLegacy, "v2");
    assert.ok(fs.readFileSync(cacheWorker, "utf8").includes(PATCH_MARKER));
    assert.equal(restartCalls, 2);

    // 7. 上游自带 prompt_cache_key 按不兼容处理，且缓存命中时继续透出以便首轮通知失败后重试。
    const upstreamCode = buildSampleWorkerBundle({
      tailArg: "s?.generationId||s?.sessionId",
      extraHeader: ',"session-id":l,"thread-id":l',
      extraBody: ",prompt_cache_key:l",
    });
    fs.writeFileSync(marketWorker, upstreamCode, "utf8");
    const upFirst = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      nowMs: t0 + 900_000,
      prevPatchState: upgradedFromV2.nextPatchState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(upFirst.incompatibleFiles.length, 1);
    assert.equal(upFirst.incompatibleFiles[0].alreadyNotified, false);
    assert.equal(fs.readFileSync(marketWorker, "utf8"), upstreamCode);

    const upSecond = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      nowMs: t0 + 960_000,
      prevPatchState: upFirst.nextPatchState,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(upSecond.incompatibleFiles.length, 1);
    assert.equal(upSecond.incompatibleFiles[0].alreadyNotified, false);

    // 8. 并发锁：锁文件被当前活进程持有时，reconcile 安全跳过不写文件。
    const lockPath = path.join(dataDir, "state/worker-patch.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const lockedRes = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      execFile: fakeExecFile,
    });
    assert.equal(lockedRes.skippedBecauseLocked, true);
    fs.rmSync(lockPath, { force: true });

    // 9. 备份被篡改时拒绝还原；备份完好时正常还原并置 autoPatchPaused = true。
    const backupFilePath = path.join(backupDir, `${origSha.slice(0, 16)}.worker-service.cjs.bak`);
    const savedGoodBackup = fs.readFileSync(backupFilePath, "utf8");
    const beforeTamperedRestore = fs.readFileSync(cacheWorker, "utf8");
    fs.writeFileSync(backupFilePath, "TAMPERED_BACKUP", "utf8");
    const tamperedRestore = await restoreWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      execFile: fakeExecFile,
    });
    assert.equal(tamperedRestore.errors.length, 1);
    assert.match(tamperedRestore.errors[0].error, /哈希校验不匹配/);
    assert.equal(fs.readFileSync(cacheWorker, "utf8"), beforeTamperedRestore);

    fs.writeFileSync(backupFilePath, savedGoodBackup, "utf8");
    const restoreRes = await restoreWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      restart: true,
      execFile: fakeExecFile,
      restartWorker: fakeRestart,
    });
    assert.equal(restoreRes.errors.length, 0);
    assert.equal(restoreRes.restored.length, 1);
    assert.equal(restoreRes.autoPatchPaused, true);
    assert.equal(readAutoPatchControl(dataDir).paused, true);
    assert.equal(sha256Text(fs.readFileSync(cacheWorker, "utf8")), origSha);
    assert.equal(PATCH_VERSION, "v3");
    assert.equal(PATCH_ENGINE_REV, 5);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("policy_changed 全链路：策略切换重打、切回默认字节一致、残缺损坏拒绝与缺备份降级", async () => {
  const source = buildSampleWorkerBundle();
  const defaultPatched = applyCacheKeyPatch(source, DEFAULT_RELAY_POLICY);
  assert.equal(defaultPatched.status, "patchable");

  const customPolicy = parseRelayPolicy("http://127.0.0.1:20200", { explicit: true });
  const changed = applyCacheKeyPatch(defaultPatched.code, customPolicy);
  assert.equal(changed.status, "policy_changed");
  assert.equal(changed.currentFingerprint, "default");
  assert.equal(changed.expectedFingerprint, customPolicy.fingerprint);

  // 异指纹文件若残缺或语法损坏，以及畸形前缀或未来高版本标记，均必须判 incompatible。
  const brokenMarker = source.replace("temperature:.3", `temperature:.3${customPolicy.marker}`);
  assert.equal(applyCacheKeyPatch(brokenMarker, DEFAULT_RELAY_POLICY).status, "incompatible");
  const syntaxBroken = `${defaultPatched.code}\nfunction (`;
  assert.equal(applyCacheKeyPatch(syntaxBroken, customPolicy).status, "incompatible");
  const malformedPrefix = source.replace("temperature:.3", "temperature:.3/*cmem-relay-cache-key-v3:cfg-BAD*/");
  assert.equal(applyCacheKeyPatch(malformedPrefix, DEFAULT_RELAY_POLICY).status, "incompatible");
  const futureV4 = defaultPatched.code.replace(PATCH_MARKER, "/*cmem-relay-cache-key-v4*/");
  assert.equal(applyCacheKeyPatch(futureV4, DEFAULT_RELAY_POLICY).status, "incompatible");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-policy-switch-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    const workerFile = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerFile, source, "utf8");

    // 1. 先按默认策略打补丁。
    const firstApply = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      relayPolicy: DEFAULT_RELAY_POLICY,
    });
    assert.equal(firstApply.patchedFiles.length, 1);
    const defaultDiskSha = sha256Text(fs.readFileSync(workerFile, "utf8"));
    assert.equal(defaultDiskSha, sha256Text(defaultPatched.code));

    // 2. 切自定义策略干跑：返回 policy_change_ready:default-><hash8>。
    const dryCustom = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: true,
      relayPolicy: customPolicy,
      prevPatchState: firstApply.nextPatchState,
    });
    assert.equal(dryCustom.targets[0].status, `policy_change_ready:default->${customPolicy.fingerprint}`);

    // 3. 切自定义策略实跑：基于 .bak 重打并验证运行时只对 20200 生效。
    const applyCustom = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      relayPolicy: customPolicy,
      prevPatchState: firstApply.nextPatchState,
    });
    assert.equal(applyCustom.patchedFiles.length, 1);
    assert.equal(applyCustom.patchedFiles[0].changedPolicyFrom, "default");
    assert.equal(applyCustom.patchedFiles[0].changedPolicyTo, customPolicy.fingerprint);
    assert.equal(applyCustom.targets[0].status, "patched_now");
    assert.equal(applyCustom.targets[0].changedPolicyFrom, "default");
    assert.equal(applyCustom.targets[0].changedPolicyTo, customPolicy.fingerprint);

    const customCode = fs.readFileSync(workerFile, "utf8");
    assert.ok(customCode.includes(customPolicy.marker));
    const { CompatProvider, captured } = executePatchedBundle(customCode);
    const compat = new CompatProvider();
    await compat.query(
      [{ role: "user", content: "hi" }],
      { apiUrl: "http://127.0.0.1:20200/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
      null,
      1000,
      null,
      { sessionId: "s-1", generationId: "g-20200" },
    );
    await compat.query(
      [{ role: "user", content: "hi" }],
      { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
      null,
      1000,
      null,
      { sessionId: "s-2", generationId: "g-10100" },
    );
    assert.equal(captured[0].body.prompt_cache_key, "g-20200");
    assert.equal("prompt_cache_key" in captured[1].body, false);

    // 4. 切回默认策略后恢复与原始 v3 完全字节一致。
    const backToDefault = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      relayPolicy: DEFAULT_RELAY_POLICY,
      prevPatchState: applyCustom.nextPatchState,
    });
    assert.equal(backToDefault.patchedFiles.length, 1);
    assert.equal(backToDefault.patchedFiles[0].changedPolicyFrom, customPolicy.fingerprint);
    assert.equal(backToDefault.patchedFiles[0].changedPolicyTo, "default");
    assert.equal(sha256Text(fs.readFileSync(workerFile, "utf8")), defaultDiskSha);

    // 5. 缺失备份时切策略必须降级为 incompatible 且不锁死缓存，补回备份后带 prevPatchState 可立即成功。
    const backupDir = path.join(dataDir, "backups/worker-patches");
    const savedBackupDir = path.join(tmpHome, "saved-backups");
    fs.cpSync(backupDir, savedBackupDir, { recursive: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    const missingBak = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      relayPolicy: customPolicy,
      ignoreCache: true,
    });
    assert.equal(missingBak.incompatibleFiles.length, 1);
    assert.equal(sha256Text(fs.readFileSync(workerFile, "utf8")), defaultDiskSha);

    fs.cpSync(savedBackupDir, backupDir, { recursive: true });
    const afterRestoreBak = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      relayPolicy: customPolicy,
      prevPatchState: missingBak.nextPatchState,
    });
    assert.equal(afterRestoreBak.patchedFiles.length, 1);
    assert.equal(afterRestoreBak.targets[0].cached, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("进程探查超时且旧 PID 存活时保留 pendingRestart，并验证 Windows 大小写归一去重与清单兼容", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-win-guard-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    const workerFile = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerFile, buildSampleWorkerBundle(), "utf8");
    fs.writeFileSync(path.join(dataDir, "worker.pid"), JSON.stringify({ pid: process.pid, port: 37777 }), "utf8");

    const timeoutExec = (cmd, args, opts) => {
      if (cmd === "/bin/ps" || /powershell|pwsh/i.test(cmd)) {
        const err = new Error("ETIMEDOUT");
        err.code = "ETIMEDOUT";
        err.killed = true;
        throw err;
      }
      return execFileSync(cmd, args, opts);
    };

    const discovered = discoverWorkerTargets({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      execFile: timeoutExec,
    });
    assert.equal(discovered.pidProbeFailed, true);
    assert.equal(discovered.pidAlive, true);
    assert.equal(discovered.workerPid, process.pid);
    assert.equal(discovered.runningPid, null);

    // 1. 探查超时当轮打补丁时必须自动置 pendingRestart = true，并在重启时携带 workerPid / pendingRestartOldPid。
    let capturedRestartOldPid = "unset";
    const firstTimeoutPatch = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: true,
      execFile: timeoutExec,
      restartWorker: async (opts) => {
        capturedRestartOldPid = opts.oldPid;
        return { ok: false, oldPid: opts.oldPid, newPid: opts.oldPid, version: "17.2.1", error: "PID 未变化" };
      },
    });
    assert.equal(firstTimeoutPatch.patchedFiles.length, 1);
    assert.equal(capturedRestartOldPid, process.pid);
    assert.equal(firstTimeoutPatch.nextPatchState.pendingRestart, true);
    assert.equal(firstTimeoutPatch.nextPatchState.pendingRestartOldPid, process.pid);

    // 2. 已有 pendingRestart 且再次探查超时但旧 PID 仍存活时保留状态并向 restartWorker 传入原 oldPid。
    let retryCapturedOldPid = "unset";
    const res = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      dryRun: false,
      restartIfNeeded: true,
      nowMs: Date.now() + 10 * 60_000,
      execFile: timeoutExec,
      restartWorker: async (opts) => {
        retryCapturedOldPid = opts.oldPid;
        return { ok: false, oldPid: opts.oldPid, newPid: opts.oldPid, version: "17.2.1", error: "PID 未变化" };
      },
      prevPatchState: {
        files: firstTimeoutPatch.nextPatchState.files,
        pendingRestart: true,
        pendingRestartOldPid: process.pid,
        lastRestartAttemptAt: 0,
        lastRestartAt: 0,
      },
    });
    assert.equal(retryCapturedOldPid, process.pid);
    assert.equal(res.nextPatchState.pendingRestart, true);
    assert.equal(res.nextPatchState.pendingRestartOldPid, process.pid);

    // 3. 实测 discoverWorkerTargets(platform: "win32") 在多路大小写路径并存时去重为单目标（兼容大小写敏感与不敏感卷）。
    const cacheDir1721 = path.join(claudeDir, "plugins/cache/thedotmack/claude-mem/17.2.1");
    fs.mkdirSync(path.join(cacheDir1721, "scripts"), { recursive: true });
    const cacheWorker = path.join(cacheDir1721, "scripts", "worker-service.cjs");
    fs.writeFileSync(cacheWorker, buildSampleWorkerBundle(), "utf8");
    const isCaseInsensitiveFs = fs.existsSync(cacheWorker.toUpperCase());
    const altInstallPath = isCaseInsensitiveFs ? cacheDir1721.toUpperCase() : cacheDir1721;
    const altDaemonWorker = isCaseInsensitiveFs ? cacheWorker.toUpperCase() : cacheWorker;
    fs.writeFileSync(
      path.join(claudeDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        plugins: { "claude-mem@thedotmack": [{ installPath: altInstallPath }] },
      }),
    );
    const winDiscovered = discoverWorkerTargets({
      platform: "win32",
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      execFile: () => `"C:\\Users\\demo\\.bun\\bin\\bun.exe" --no-install "${altDaemonWorker}" --daemon`,
    });
    const cacheMatches = winDiscovered.targets.filter(
      (t) => t.realPath.toLowerCase() === resolveCanonicalPath(cacheWorker).toLowerCase(),
    );
    assert.equal(cacheMatches.length, 1);
    assert.equal(cacheMatches[0].isActiveDaemon, true);
    assert.equal(cacheMatches[0].sources.includes("active-daemon"), true);
    assert.equal(cacheMatches[0].sources.includes("plugin-cache:17.2.1"), true);

    // 4. 模拟 Windows 大小写差异键：prevPatchState.files 命中，写入失败时 manifest 回滚恢复原大写键，成功时原地迁移无重复。
    const canonicalWorker = resolveCanonicalPath(workerFile);
    const upperKey = canonicalWorker.toUpperCase();
    const stat = fs.statSync(canonicalWorker);
    const winCacheHit = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      platform: "win32",
      dryRun: false,
      restartIfNeeded: false,
      discovered: {
        targets: [{ path: canonicalWorker, realPath: canonicalWorker, sources: ["marketplace"], isActiveDaemon: false }],
        activeDaemonPath: null,
        activeBunPath: null,
        runningPid: null,
        workerPid: null,
        pidProbeFailed: false,
        pidAlive: false,
      },
      prevPatchState: {
        files: {
          [upperKey]: {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            sha256: sha256Text(fs.readFileSync(canonicalWorker, "utf8")),
            patchVersion: PATCH_VERSION,
            engineRev: PATCH_ENGINE_REV,
            policyFingerprint: "default",
            status: "patched",
            reason: "已缓存",
            checkedAt: Date.now(),
          },
        },
      },
    });
    assert.equal(winCacheHit.targets[0].cached, true);
    assert.equal(winCacheHit.targets[0].status, "patched");

    const backupDir = path.join(dataDir, "backups/worker-patches");
    const manifestPath = path.join(backupDir, "manifest.json");
    const rawManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const origEntry = rawManifest.entries[canonicalWorker];
    delete rawManifest.entries[canonicalWorker];
    rawManifest.entries[upperKey] = { ...origEntry, targetPath: upperKey };
    fs.writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2));

    // 已有大写键条目策略切换时触发 node --check 失败，验证清单回滚保留原大写键且无重复键。
    const customPolicy = parseRelayPolicy("http://127.0.0.1:20300", { explicit: true });
    const failedWinSwitch = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      platform: "win32",
      dryRun: false,
      ignoreCache: true,
      relayPolicy: customPolicy,
      execFile: (cmd, args) => {
        if (cmd === process.execPath && args[0] === "--check") {
          throw new Error("forced check fail");
        }
        return "";
      },
      discovered: {
        targets: [{ path: canonicalWorker, realPath: canonicalWorker, sources: ["marketplace"], isActiveDaemon: false }],
        activeDaemonPath: null,
        activeBunPath: null,
        runningPid: null,
        workerPid: null,
        pidProbeFailed: false,
        pidAlive: false,
      },
    });
    assert.equal(failedWinSwitch.errors.length, 1);
    const rolledBackWinManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.deepEqual(Object.keys(rolledBackWinManifest.entries), [upperKey]);
    assert.equal(rolledBackWinManifest.entries[upperKey].patchedSha256, origEntry.patchedSha256);

    const winSwitch = await reconcileWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      platform: "win32",
      dryRun: false,
      ignoreCache: true,
      relayPolicy: customPolicy,
      discovered: {
        targets: [{ path: canonicalWorker, realPath: canonicalWorker, sources: ["marketplace"], isActiveDaemon: false }],
        activeDaemonPath: null,
        activeBunPath: null,
        runningPid: null,
        workerPid: null,
        pidProbeFailed: false,
        pidAlive: false,
      },
    });
    assert.equal(winSwitch.patchedFiles.length, 1);
    const updatedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.deepEqual(Object.keys(updatedManifest.entries), [canonicalWorker]);

    // 还原时 manifest 与 activeDaemonPath 均用大写键，验证大小写不敏感匹配与单独 forceRestart 生效。
    const afterSwitchEntry = updatedManifest.entries[canonicalWorker];
    delete updatedManifest.entries[canonicalWorker];
    updatedManifest.entries[upperKey] = { ...afterSwitchEntry, targetPath: upperKey };
    fs.writeFileSync(manifestPath, JSON.stringify(updatedManifest, null, 2));

    let forceRestartCalled = 0;
    const winRestore = await restoreWorkerPatches({
      homeDir: tmpHome,
      dataDir,
      claudeDir,
      platform: "win32",
      forceRestart: true,
      restartWorker: async () => {
        forceRestartCalled += 1;
        return { ok: true, oldPid: 1, newPid: 2, version: "17.2.1" };
      },
      discovered: {
        targets: [{ path: canonicalWorker, realPath: canonicalWorker, sources: ["marketplace"], isActiveDaemon: true }],
        activeDaemonPath: upperKey,
        activeBunPath: null,
        runningPid: null,
        workerPid: null,
        pidProbeFailed: false,
        pidAlive: false,
      },
    });
    assert.equal(winRestore.errors.length, 0);
    assert.equal(winRestore.restored.length, 1);
    assert.equal(winRestore.restored[0].isActiveDaemon, true);
    assert.equal(forceRestartCalled, 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("直调 scripts/patch-worker-cache-key.mjs 支持 --apply/--restore/--relay/--data-dir/--claude-dir 与退出码", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cm-patch-cli-"));
  try {
    const dataDir = path.join(tmpHome, ".claude-mem");
    const claudeDir = path.join(tmpHome, ".claude");
    const marketDir = path.join(claudeDir, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(marketDir, { recursive: true });
    const workerFile = path.join(marketDir, "worker-service.cjs");
    fs.writeFileSync(workerFile, buildSampleWorkerBundle(), "utf8");

    const cleanEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      CLAUDE_MEM_RELAY_ORIGINS: "",
      CLAUDE_MEM_DATA_DIR: "",
      CLAUDE_CONFIG_DIR: "",
    };
    const runRaw = (args, cwd = tmpHome) => execFileSync(
      process.execPath,
      [PATCH_SCRIPT_PATH, ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: cleanEnv, windowsHide: true },
    );
    const runDirect = (args) => runRaw(["--data-dir", dataDir, "--claude-dir", claudeDir, ...args]);

    const dryJson = JSON.parse(runDirect([]));
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.targets[0].status, "unpatched");

    const applyJson = JSON.parse(runDirect(["--apply", "--relay", "http://127.0.0.1:20200"]));
    assert.equal(applyJson.patchedCount, 1);
    assert.equal(applyJson.policyFingerprint, parseRelayPolicy("http://127.0.0.1:20200", { explicit: true }).fingerprint);

    const switchBackJson = JSON.parse(runDirect(["--apply"]));
    assert.equal(switchBackJson.targets[0].status, "patched_now");
    assert.equal(switchBackJson.targets[0].changedPolicyTo, "default");

    const restoreJson = JSON.parse(runDirect(["--restore"]));
    assert.equal(restoreJson.restored.length, 1);
    assert.equal(restoreJson.autoPatchPaused, true);

    // 显式空 --relay / 空目录参数 / 互斥参数均返回退出码 1。
    assert.throws(
      () => runDirect(["--relay", ""]),
      (err) => err.status === 1 && /Relay/.test(String(err.stderr || "")),
    );
    assert.throws(
      () => runRaw(["--data-dir", ""]),
      (err) => err.status === 1 && /--data-dir/.test(String(err.stderr || "")),
    );
    assert.throws(
      () => runRaw(["--claude-dir="]),
      (err) => err.status === 1 && /--claude-dir/.test(String(err.stderr || "")),
    );
    assert.throws(
      () => runRaw(["--data-dir", "--apply"]),
      (err) => err.status === 1 && /缺少参数值/.test(String(err.stderr || "")),
    );
    assert.throws(
      () => runDirect(["--apply", "--restore"]),
      (err) => err.status === 1 && /不能同时使用/.test(String(err.stderr || "")),
    );
    assert.throws(
      () => runDirect(["--restore", "--relay", "http://127.0.0.1:20200"]),
      (err) => err.status === 1 && /不能同时使用/.test(String(err.stderr || "")),
    );

    // 相对路径 --data-dir / --claude-dir 直调必须落盘绝对 backupPath，跨目录切换与还原均成功。
    const dirA = path.join(tmpHome, "direct-cwd-a");
    const dirB = path.join(tmpHome, "direct-cwd-b");
    const relDataAbs = path.join(dirA, "rel-data");
    const relClaudeAbs = path.join(dirA, "rel-claude");
    const relMarket = path.join(relClaudeAbs, "plugins/marketplaces/thedotmack/plugin/scripts");
    fs.mkdirSync(relDataAbs, { recursive: true });
    fs.mkdirSync(relMarket, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const relWorker = path.join(relMarket, "worker-service.cjs");
    fs.writeFileSync(relWorker, buildSampleWorkerBundle(), "utf8");

    const relApply = JSON.parse(runRaw(["--apply", "--data-dir", "./rel-data", "--claude-dir", "./rel-claude"], dirA));
    assert.equal(relApply.patchedCount, 1);
    const relManifest = JSON.parse(
      fs.readFileSync(path.join(relDataAbs, "backups", "worker-patches", "manifest.json"), "utf8"),
    );
    assert.equal(path.isAbsolute(Object.values(relManifest.entries)[0].backupPath), true);

    const relSwitch = JSON.parse(
      runRaw(["--apply", "--data-dir", relDataAbs, "--claude-dir", relClaudeAbs, "--relay", "http://127.0.0.1:20200"], dirB),
    );
    assert.equal(relSwitch.patchedCount, 1);
    const relRestore = JSON.parse(
      runRaw(["--restore", "--data-dir", relDataAbs, "--claude-dir", relClaudeAbs], dirB),
    );
    assert.equal(relRestore.restored.length, 1);

    // 不兼容目标返回退出码 2。
    fs.writeFileSync(workerFile, "console.log('broken');\n", "utf8");
    assert.throws(
      () => runDirect([]),
      (err) => err.status === 2,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// 构造模拟 v17.13+ 结构的压缩源码（query 经 failover 传参、queryChatCompletions 解 sessionId、body 走构建器闭包）。
function buildSampleV1713WorkerBundle(opts = {}) {
  const {
    queryCfgVar = "r",
    candCfgVar = "g",
    queryLabelVar = "i",
    qccCfgVar = "o",
    qccLabelVar = "c",
    qccSessVar = "u",
    qccSessRhs = `${qccLabelVar}?.sessionId`,
    passSessToReq = true,
    cfgVar = "e",
    keyVar = "r",
    msgVar = "n",
    maxTokVar = "o",
    reqIdVar = "i",
    sigVar = "a",
    liveVar = "c",
    sessVar = "l",
    reasonVar = "u",
    hdrVar = "g",
    builderFnVar = "y",
    helperFnVar = "hIe",
    modelExpr = `${cfgVar}.model`,
    builderExtra = "",
    helperExtra = "",
    bodyCallSuffix = "",
  } = opts;

  const reqSessArg = passSessToReq ? qccSessVar : "void 0";
  return [
    "#!/usr/bin/env bun",
    "const observerGenerationId = 'gen-ref';",
    "class BaseProvider {}",
    `function ${helperFnVar}(t){ return { model: t.model, messages: t.messages, temperature: t.omitTemperature ? undefined : .3${helperExtra} }; }`,
    `var ORProvider = class extends BaseProvider {`,
    `  providerName="OpenRouter";`,
    `  async requestChatCompletion(a,b,c){ return sendReq({url:a,headers:{"Content-Type":"application/json","x-client-request-id":b},body:{model:c,messages:[]}}); }`,
    `};`,
    `var CompatProvider = class extends BaseProvider {`,
    `  providerName="OpenAI-compatible";`,
    `  missingApiKeyError(){ return new Error("missing"); }`,
    `  conversationToOpenAIMessages(m){ return m; }`,
    `  async query(e,${queryCfgVar},n,o,s,${queryLabelVar}){`,
    `    if(!${queryCfgVar}.apiUrl||!${queryCfgVar}.model)throw this.missingApiKeyError();`,
    `    let {result:d}=await runFailover({initial:${queryCfgVar}},(${candCfgVar})=>runPool({poolId:"p"},({key:k,poolSize:ps})=>this.queryChatCompletions(e,k,ps,${candCfgVar},n,o,s,${queryLabelVar})));`,
    `    return d;`,
    `  }`,
    `  async requestChatCompletion(${cfgVar},${keyVar},${msgVar},${maxTokVar},s,${reqIdVar},${sigVar},${liveVar},${sessVar},${reasonVar},d,p=!1,m=!1){`,
    `    let f=${cfgVar}.preset.label,${hdrVar}=${cfgVar}.preset.sessionHeader;`,
    `    let ${builderFnVar}=(A,T)=>${helperFnVar}({model:${modelExpr},messages:${msgVar},apiUrl:${cfgVar}.apiUrl,liveness:${liveVar},reasoning:${reasonVar},extraBody:${cfgVar}.extraBody,plainText:${cfgVar}.plainText,answerOnly:m,forceReasoningOff:p,omitReasoning:A,omitTemperature:T${builderExtra}});`,
    `    let b=(A,T)=>sendReq({`,
    `      url:${cfgVar}.apiUrl,`,
    `      headers:{"Content-Type":"application/json","x-client-request-id":${reqIdVar},...${keyVar}?{Authorization:\`Bearer \${${keyVar}}\`}:{},...${hdrVar}&&${sessVar}?{[${hdrVar}]:${sessVar}}:{}},`,
    `      body:${builderFnVar}(A,T)${bodyCallSuffix},`,
    `      maxOutputTokens:${maxTokVar}+(A?0:s)`,
    `    });`,
    `    try{ return await b(!1,!1); }catch(err){ inspectBody(${builderFnVar}(!0,!1)); return await b(!0,!1); }`,
    `  }`,
    `  async queryChatCompletions(e,r,n,${qccCfgVar},s,i,a,${qccLabelVar}){`,
    `    let l=this.conversationToOpenAIMessages(e),${qccSessVar}=${qccSessRhs},d=${qccCfgVar}.preset.label;`,
    `    return this.requestChatCompletion(${qccCfgVar},r,l,1024,0,"req-v1713",s,null,${reqSessArg},void 0,${qccLabelVar}?.onUsage,!1,!1);`,
    `  }`,
    `};`,
    "globalThis.__CompatProvider = CompatProvider;",
    "globalThis.__ORProvider = ORProvider;",
  ].join("\n");
}

function executeV1713PatchedBundle(code, options = {}) {
  const captured = [];
  const inspectedBodies = [];
  let failFirst = options.failFirst === true;
  const sandbox = {
    runFailover: async ({ initial }, fn) => {
      const candidate = options.failoverCandidate ?? initial;
      return { result: await fn(candidate) };
    },
    runPool: async (_opts, fn) => fn({ key: "test-api-key", poolSize: 1 }),
    inspectBody: (body) => {
      inspectedBodies.push(body);
    },
    sendReq: async (req) => {
      captured.push(req);
      if (failFirst) {
        failFirst = false;
        throw new Error("retryable temperature error");
      }
      return { ok: true };
    },
  };
  const stripped = code.replace(/^#![^\r\n]*/, "");
  vm.runInNewContext(stripped, sandbox);
  return {
    CompatProvider: sandbox.__CompatProvider,
    ORProvider: sandbox.__ORProvider,
    captured,
    inspectedBodies,
  };
}

test("v17.13+ 结构（failover 候选配置 + body 构建器）精准注入、支持重试与候选切换且幂等", async () => {
  const source = buildSampleV1713WorkerBundle();
  const first = applyCacheKeyPatch(source);
  assert.equal(first.status, "patchable");
  assert.equal(first.changed, true);
  assert.equal(first.details.sessionSource, "queryChatCompletions");
  assert.equal(first.details.bodyMode, "builder");
  assert.equal(first.details.sessionConfigVar, "o");
  assert.ok(first.code.includes(PATCH_MARKER));

  // 二次校验必须判定已打补丁，切自定义策略必须识别 policy_changed。
  const second = applyCacheKeyPatch(first.code);
  assert.equal(second.status, "already_patched");
  assert.equal(second.code, first.code);
  const customPolicy = parseRelayPolicy("http://127.0.0.1:20200", { explicit: true });
  assert.equal(applyCacheKeyPatch(first.code, customPolicy).status, "policy_changed");

  // 1. 本机 Relay（含首次抛错后重试路径）：发送头与 body 均带粘性键，且 catch 内校验闭包未被污染。
  const { CompatProvider, captured, inspectedBodies } = executeV1713PatchedBundle(first.code, { failFirst: true });
  const compat = new CompatProvider();
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sess-fallback", generationId: "gen-v1713-001" },
  );
  assert.equal(captured.length, 2);
  for (const req of captured) {
    assert.equal(req.headers.session_id, "gen-v1713-001");
    assert.equal(req.headers["session-id"], "gen-v1713-001");
    assert.equal(req.headers["thread-id"], "gen-v1713-001");
    assert.equal(req.body.prompt_cache_key, "gen-v1713-001");
  }
  assert.equal(inspectedBodies.length, 1);
  assert.equal("prompt_cache_key" in inspectedBodies[0], false);

  // 2. 缺失 generationId 时回退 sessionId；带 sessionHeader 预设与外部端点保持零改变。
  await compat.query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://127.0.0.1:10101/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sess-only-1713" },
  );
  assert.equal(captured[2].headers.session_id, "sess-only-1713");
  assert.equal(captured[2].body.prompt_cache_key, "sess-only-1713");

  await compat.query(
    [{ role: "user", content: "hi" }],
    {
      apiUrl: "http://localhost:10100/v1/chat/completions",
      model: "example-model",
      preset: { label: "OpenCode Go", sessionHeader: "x-opencode-session" },
    },
    null,
    1000,
    null,
    { sessionId: "stable-sess", generationId: "gen-ignored" },
  );
  assert.equal(captured[3].headers["x-opencode-session"], "stable-sess");
  assert.equal("session_id" in captured[3].headers, false);
  assert.equal("prompt_cache_key" in captured[3].body, false);

  // 3. failover 切到本机 Relay 时应按实际候选配置注入；从 Relay 切到外部端点时不得注入。
  const hopToRelay = executeV1713PatchedBundle(first.code, {
    failoverCandidate: {
      apiUrl: "http://127.0.0.1:10100/v1/chat/completions",
      model: "example-model",
      preset: { label: "Custom" },
    },
  });
  await new hopToRelay.CompatProvider().query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "https://api.example.com/v1/chat/completions", model: "example-model", preset: { label: "External" } },
    null,
    1000,
    null,
    { sessionId: "sess-ext", generationId: "gen-hop-relay" },
  );
  assert.equal(hopToRelay.captured[0].headers.session_id, "gen-hop-relay");
  assert.equal(hopToRelay.captured[0].body.prompt_cache_key, "gen-hop-relay");

  const hopToExternal = executeV1713PatchedBundle(first.code, {
    failoverCandidate: {
      apiUrl: "https://api.example.com/v1/chat/completions",
      model: "example-model",
      preset: { label: "External" },
    },
  });
  await new hopToExternal.CompatProvider().query(
    [{ role: "user", content: "hi" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "sess-relay", generationId: "gen-hop-ext" },
  );
  assert.equal("session_id" in hopToExternal.captured[0].headers, false);
  assert.equal("prompt_cache_key" in hopToExternal.captured[0].body, false);
});

test("v17.13+ 重命名混淆变量可自动绑定，结构漂移与上游自带 prompt_cache_key 严格拒绝", async () => {
  const renamed = buildSampleV1713WorkerBundle({
    queryCfgVar: "primaryCfg",
    candCfgVar: "hopCfg",
    queryLabelVar: "reqMeta",
    qccCfgVar: "targetCfg",
    qccLabelVar: "metaObj",
    qccSessVar: "stickyKey",
    cfgVar: "cfgArg",
    keyVar: "secretKey",
    msgVar: "msgArr",
    maxTokVar: "maxOut",
    reqIdVar: "attemptId",
    sigVar: "abortSig",
    liveVar: "liveOpt",
    sessVar: "convKey",
    reasonVar: "reasonOpt",
    hdrVar: "sessHdr",
    builderFnVar: "makeBody",
    helperFnVar: "composePayload",
  });
  const okRes = applyCacheKeyPatch(renamed);
  assert.equal(okRes.status, "patchable");
  assert.equal(okRes.details.sessionConfigVar, "targetCfg");
  assert.equal(okRes.details.configVar, "cfgArg");
  assert.equal(okRes.details.sessionHeaderVar, "sessHdr");
  assert.equal(okRes.details.sessionKeyVar, "convKey");

  const { CompatProvider, captured } = executeV1713PatchedBundle(okRes.code);
  await new CompatProvider().query(
    [{ role: "user", content: "hello" }],
    { apiUrl: "http://localhost:10100/v1/chat/completions", model: "example-model", preset: { label: "Custom" } },
    null,
    1000,
    null,
    { sessionId: "s-1", generationId: "g-renamed" },
  );
  assert.equal(captured[0].headers.session_id, "g-renamed");
  assert.equal(captured[0].body.prompt_cache_key, "g-renamed");

  // 1. 构建器入参对象或外部辅助函数已出现 prompt_cache_key 时必须停下拒绝。
  const builderHasKey = buildSampleV1713WorkerBundle({ builderExtra: ",prompt_cache_key:l" });
  const builderHasKeyRes = applyCacheKeyPatch(builderHasKey);
  assert.equal(builderHasKeyRes.status, "incompatible");
  assert.match(builderHasKeyRes.reason, /prompt_cache_key/);

  const helperHasKey = buildSampleV1713WorkerBundle({ helperExtra: ",prompt_cache_key:t.sessionKey" });
  const helperHasKeyRes = applyCacheKeyPatch(helperHasKey);
  assert.equal(helperHasKeyRes.status, "incompatible");
  assert.match(helperHasKeyRes.reason, /prompt_cache_key/);

  // 2. 复合 model 表达式、body 调用后存在复合表达式、sessionId 复合右值或未传给 requestChatCompletion 均拒绝。
  assert.equal(applyCacheKeyPatch(buildSampleV1713WorkerBundle({ modelExpr: "e.model.trim()" })).status, "incompatible");
  assert.equal(applyCacheKeyPatch(buildSampleV1713WorkerBundle({ bodyCallSuffix: " || {}" })).status, "incompatible");
  assert.equal(applyCacheKeyPatch(buildSampleV1713WorkerBundle({ qccSessRhs: "c?.sessionId.trim()" })).status, "incompatible");
  assert.equal(applyCacheKeyPatch(buildSampleV1713WorkerBundle({ passSessToReq: false })).status, "incompatible");
});
