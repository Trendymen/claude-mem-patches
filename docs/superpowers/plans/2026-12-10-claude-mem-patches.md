# `claude-mem-patches` 实现计划

> **For agentic workers:** 按任务顺序执行本计划；每项任务均遵循 TDD 与对应级别独立代码审查门禁，步骤使用复选框（`- [ ]`）跟踪。

**Goal:** 构建零外部依赖的跨平台（macOS + Windows）Node ESM 公开仓库 `Trendymen/claude-mem-patches`，提供统一单入口补丁 CLI、可配置 Relay 策略、可选双平台后台健康监控/自动重打及双平台 CI。

**Architecture:** 保留经线上验证的 `scripts/patch-worker-cache-key.mjs`（17 个导出）与 `scripts/health-monitor.mjs`（12 个导出）核心逻辑，抽离 3 个薄模块 `scripts/lib/{relay-policy,platform,scheduler}.mjs` 与 `scripts/lib/run-hidden.vbs`，通过 `bin/claude-mem-patches.mjs` 暴露统一单入口 CLI。默认 Relay 策略与既有 `v3` 补丁保持字节一致实现零停机迁移，自定义 Relay 切为带 8 位指纹的精确边界锚定正则并复用验真 `.bak` 自动重打。

**Tech Stack:** Node.js >= 20（ESM、`node:test`、`node:assert/strict`、全局 `fetch`、`AbortSignal.timeout`、`vm.Script`），零 npm 运行时依赖；macOS `launchctl`/`osascript`/`plutil`；Windows PowerShell 5.1（UTF-8 CIM / WinRT Toast）、`schtasks.exe`、`wscript.exe` / `conhost.exe`；GitHub Actions（`macos-latest` + `windows-latest`）。

**Spec:** `docs/superpowers/specs/2026-12-10-claude-mem-patches-design.md`

## Global Constraints

- 运行环境：`Node.js >= 20`，`"type": "module"`，零第三方 npm `dependencies` / `devDependencies`。
- 测试命令兼容修正（对比 Spec 第 6.1 节文案 `node --test test/*.test.mjs`）：Windows `cmd.exe` 不展开 `*` 通配符且 Node 20 不支持 `node --test` 原生 glob 展开，经本机 Node 20 验证将 `package.json` 的 `scripts.test` 设为 `node --test test`，在 macOS/Windows × Node 20/22 下均自动发现并运行 `test/` 全部 7 个 `.test.mjs` 测试套件。
- 代码与文档语言：所有面向用户文本、CLI 输出、README 与注释使用简体中文，遵循 `shuorenhua` `minimal`；JSDoc 首句简短直白（单分句 ≤ 25 字、整句 ≤ 35 字），无返回值方法不写 `@returns`，不使用生造黑话。
- 隐私红线：仓库内所有跟踪文本文件禁止包含真实本机用户名/绝对路径（允许示例名 `demo` / `test` / `user` / `example` / `alice` / `runner` / `runneradmin`）、真实密钥实值、私有模型名或私人辅助脚本名；`test/sanitized.test.mjs` 优先基于 `git ls-files` 全仓零豁免通过。
- 向后兼容：`scripts/patch-worker-cache-key.mjs` 保留全部 17 个导出、`PATCH_VERSION = "v3"`、`PATCH_ENGINE_REV = 4`、`PATCH_MARKER = "/*cmem-relay-cache-key-v3*/"` 与 `manifest.json` `version: 1`；`scripts/health-monitor.mjs` 保留全部 12 个导出；macOS LaunchAgent 沿用 Label `com.claude-mem.health-monitor`。
- 安全边界：`deploy` 仅允许按 5 文件白名单原子镜像，绝不触碰目标目录其他文件；上游锚点漂移、残缺标记、语法失败或备份缺失/篡改时一律拒绝修改。
- 定时巡检下限：`--interval` 最小值为 `60` 秒；Windows 任务 XML 必须为 UTF-16LE 带 BOM 且绑定当前用户 `<UserId>` + `LeastPrivilege`。
- 换行规范：`.gitattributes` 锁定 `*.mjs`/`*.md`/`*.yml`/`*.json` 为 LF，`*.vbs` 为 CRLF。
- 仓库分支：直接在 `main` 分支按 Task 提交，不额外创建 worktree（遵循用户明确偏好）。

## Review Focus

1. **Windows 非 ASCII 与带空格路径的进程探查**：`Get-CimInstance` 输出含非 ASCII 或空格路径时若未强制 UTF-8 输出或未兼容引号路径，会导致 `activeDaemonPath` 为 `null` 并漏重启 → 由 **Task 3 (`test/platform.test.mjs`)** 钉死。
2. **自定义 Relay 边界绕过与空参数误用**：`http://localhost:10100.evil.com`、`http://localhost:10100@evil.com`、`http://localhost:101000`、`http://evil.com/http://localhost:10100` 不得命中；显式 `--relay ""` 或空段必须报错退出 `1` 而空环境变量回退默认 → 由 **Task 2 (`test/relay-policy.test.mjs`)** 与 **Task 7 (`test/cli.test.mjs`)** 钉死。
3. **Windows 进程探查超时误清 `pendingRestart`**：`getProcessCommandLine` 超时失败但 `worker.pid` 仍存活时，`reconcileWorkerPatches` 不得清除 `pendingRestart` → 由 **Task 4 (`test/patch-worker-cache-key.test.mjs`)** 钉死。
4. **Windows 路径大小写差异引发重复目标、缓存失效或清单重复项**：同一 `worker-service.cjs` 以不同盘符/目录大小写被多路发现时，必须去重为单目标并复用同一缓存与 `manifest.json` 键 → 由 **Task 4 (`test/patch-worker-cache-key.test.mjs`)** 钉死。
5. **非管理员 Windows 计划任务 XML 合法性与 `deploy` 隔离**：`deploy` 不得改动或删除白名单外同目录文件；`installSchedule({ dryRun: true })` 必须零落盘；Windows XML 必须含当前用户 `<UserId>`、`LeastPrivilege`、双触发器、UTF-16LE BOM 且拒绝 `--interval < 60` → 由 **Task 6 (`test/scheduler.test.mjs`)** 钉死。

---

## File Structure

| 文件路径 | 职责 |
|---|---|
| `package.json` | ESM 元数据、`engines.node >= 20`、`bin.claude-mem-patches`、`npm test`（`node --test test`）、零依赖 |
| `.gitignore` / `.gitattributes` / `LICENSE` | 忽略规则、跨平台行尾锁定（LF / `.vbs` CRLF）、MIT 许可 |
| `scripts/lib/relay-policy.mjs` | Relay origin 解析、`new URL()` 校验、端口范围展开、指纹计算、默认 `v3` 等价与自定义线性正则编译 |
| `scripts/lib/platform.mjs` | 双平台进程命令行探查、命令行解析、Bun / 稳定 Node（`>= 20`）发现、PATH 合并、原子替换重试、全链路路径归一、跨平台通知、5 MB 日志轮转 |
| `scripts/patch-worker-cache-key.mjs` | 补丁引擎、策略切换与旧版升级编排、双层语法验证、备份清单、互斥锁、重启与还原（保留 17 个导出） |
| `scripts/health-monitor.mjs` | 健康采集、状态机判定、自动补丁联调、通知降级/回滚、`--log-file` 独立落盘与轮转（保留 12 个导出） |
| `scripts/lib/scheduler.mjs` | 5 文件白名单 `deploy`、macOS LaunchAgent 与 Windows Task Scheduler XML 生成/安装/卸载/跨语言状态查询、Linux 提示 |
| `scripts/lib/run-hidden.vbs` | Windows 隐藏窗口执行包装器（零黑窗闪烁、透出子进程退出码） |
| `bin/claude-mem-patches.mjs` | 统一单入口 CLI（`status`/`apply`/`restore`/`monitor`/`deploy`/`schedule`、`--help`/`--version`/`--json`） |
| `test/*.test.mjs` | 7 个测试套件（继承 7 + 17 组核心测试 + 5 组新增跨平台/策略/调度/CLI/脱敏测试） |
| `README.md` | 中文主文档（原理、macOS/Windows 快速开始、CLI 参考、自定义 Relay 同步说明、安全与回滚） |
| `.github/workflows/ci.yml` | `macos-latest` + `windows-latest` × Node `20`/`22` 双平台矩阵 CI + 跨平台 Node 冒烟验证 |

---

### Task 1: 初始化仓库骨架与全仓隐私脱敏扫描测试

**Files:**
- Create: `package.json`
- Create: `.gitignore`
- Create: `.gitattributes`
- Create: `LICENSE`
- Create: `test/sanitized.test.mjs`

**Interfaces:**
- Consumes: 无
- Produces:
  - `npm test` 命令：`node --test test`（兼容 Windows `cmd.exe` + Node 20/22）
  - `test/sanitized.test.mjs` 导出 `scanTextForSensitivePatterns(text, relPath): Array<{ rule: string, match: string }>`

- [ ] **Step 1: 初始化 Git 仓库并创建工程配置文件**

在仓库根目录执行 `git init -b main`，使用原生编辑工具创建：
- `package.json`：`name: "claude-mem-patches"`，`version: "1.0.0"`，`type: "module"`，`license: "MIT"`，`engines: { node: ">=20.0.0" }`，`bin: { "claude-mem-patches": "./bin/claude-mem-patches.mjs" }`，`scripts: { test: "node --test test" }`，无 `dependencies`。
- `.gitignore`：忽略 `.superpowers/`、`coverage/`、`*.log`、`.DS_Store`、`node_modules/`。
- `.gitattributes`：`* text=auto eol=lf`、`*.vbs text eol=crlf`。
- `LICENSE`：标准 MIT License（2026 `Trendymen`）。

- [ ] **Step 2: 编写 `test/sanitized.test.mjs`（扫描规则自测 + 跟踪文本文件零豁免全仓扫描）**

扫描规则与断言（测试文件自身不得硬编码个人真实信息，自测负样本通过运行时字符串拼接构造）：
1. **本机绝对路径规则**（支持 ASCII 与非 ASCII 用户名，跳过 `<...>` 占位符）：匹配 `/Users/<name>/...` 与 `<Drive>:\Users\<name>\...`，仅放行白名单示例用户名（`demo`、`test`、`user`、`example`、`alice`、`runner`、`runneradmin`），拒绝非白名单 ASCII 及中文等非 ASCII 用户名；
2. **真实密钥实值规则**：检出连续真实密钥字面量（以正则构造匹配 `sk-`+12 位以上、`AIza`+12 位以上、`ghp_`+20 位以上、`ocx_data_`+8 位以上及非脱敏 `Bearer`+12 位以上 token）；不误伤脱敏正则代码中的短前缀枚举（如 `ocx_data|sk|AIza`）与 `Bearer ***` / 模板插值 `${...}`；
3. **非本项目辅助脚本与内部代号规则**：检出备份残留后缀（`before-restore` 接时间戳数字）、任何指向 `.claude-mem/scripts/<name>.mjs` 且不在本项目允许清单（`patch-worker-cache-key[.test].mjs`、`health-monitor[.test].mjs` 及测试示例名 `custom-hook.mjs`/`helper.mjs`）的脚本引用，以及非通用实验模型命名模式（`gpt-<数字>.<数字>-<英文代号>`）；
4. **文件范围**：优先执行 `git ls-files -z` 获取仓库已跟踪文本文件（并纳入当前未暂存但已跟踪文件）；若无 `.git` 目录才回退目录遍历（跳过 `.git/`、`node_modules/`、`.superpowers/`、`*.log`），全仓零文件豁免，断言命中问题数为 `0`。

- [ ] **Step 3: 暂存初始文件并运行脱敏测试验证基线通过**

先 `git add` 配置文件与已有 `docs/superpowers/{specs,plans}/*.md` 及 `test/sanitized.test.mjs`，再运行：
Run: `node --test test/sanitized.test.mjs`
Expected: PASS（0 failed；验证 `git ls-files` 模式下 Spec、Plan 与工程配置文件均 0 违规）。

- [ ] **Step 4: 提交 Task 1**

```bash
git add package.json .gitignore .gitattributes LICENSE docs/superpowers/specs/2026-12-10-claude-mem-patches-design.md docs/superpowers/plans/2026-12-10-claude-mem-patches.md test/sanitized.test.mjs
git commit -m "chore: 初始化仓库骨架、设计文档与隐私脱敏扫描测试"
```

---

### Task 2: 实现 Relay 策略解析与线性边界正则模块

**Files:**
- Create: `scripts/lib/relay-policy.mjs`
- Create: `test/relay-policy.test.mjs`

**Interfaces:**
- Consumes: 无（仅 Node 内置 `node:crypto`）
- Produces（`scripts/lib/relay-policy.mjs` 命名导出）:
  - `DEFAULT_RELAY_SPEC = "localhost:10100-10101,127.0.0.1:10100-10101"`
  - `DEFAULT_RELAY_URL_RE_LITERAL = "/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):1010[01](?:\\/|$)/i"`
  - `DEFAULT_RELAY_POLICY`: 冻结对象 `{ isDefault: true, fingerprint: "default", marker: "/*cmem-relay-cache-key-v3*/", origins: [...], urlRegexLiteral: DEFAULT_RELAY_URL_RE_LITERAL, urlRegex: RegExp, cliSpec: "" }`
  - `parseRelayPolicy(input, options = {})`:
    - `input`: `string | string[] | null | undefined`（来自 `--relay`）
    - `options`: `{ envValue?: string, explicit?: boolean }`（`explicit: true` 时传入空字符串、纯空白、空数组或含空段如 `"http://localhost:10100,"` / `["http://localhost:10100", ""]` 均直接抛出 `Error`；否则空值回退 `envValue`，`envValue` 也为空白则回退 `DEFAULT_RELAY_POLICY`）
    - 返回：`{ isDefault: boolean, fingerprint: string, marker: string, origins: string[], urlRegexLiteral: string, urlRegex: RegExp, cliSpec: string }`
  - `formatRelayCliSpec(policy): string`（默认策略返回 `""`，自定义策略返回 `policy.origins.join(",")`）

- [ ] **Step 1: 编写失败测试 `test/relay-policy.test.mjs`**

覆盖断言：
1. 未传输入或 `envValue: "  "` 返回 `DEFAULT_RELAY_POLICY`，验证 `isDefault === true`、`fingerprint === "default"`、`cliSpec === ""`、`marker === "/*cmem-relay-cache-key-v3*/"`、`urlRegexLiteral === "/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):1010[01](?:\\/|$)/i"`；
2. 显式传入与默认集合等价的规格（如 `["127.0.0.1:10101", "localhost:10100-10101", "127.0.0.1:10100"]`）归一化后仍判定 `isDefault === true` 且 `cliSpec === ""`；
3. 显式传空与空段报错：`parseRelayPolicy("", { explicit: true })`、`parseRelayPolicy("http://localhost:10100,", { explicit: true })`、`parseRelayPolicy(["http://localhost:10100", ""], { explicit: true })` 均抛错；
4. 自定义多 origin（如 `http://10.0.0.5:8080-8082,https://relay.example.com,http://[::1]:10100`）：
   - `isDefault === false`，`fingerprint` 为 8 位小写十六进制，`marker === \`/*cmem-relay-cache-key-v3:cfg-${fingerprint}*/\``，`cliSpec === origins.join(",")`；
   - `origins` 为标准 `url.origin` 排序数组（`https://relay.example.com` 省略 `:443`）；
   - `urlRegex` 命中 `http://10.0.0.5:8080/v1/chat/completions`、`https://relay.example.com/v1`、`https://relay.example.com:443/v1`、`http://[::1]:10100/v1`、`http://10.0.0.5:8081?x=1`；
   - **Review Focus #2 防绕过断言**：拒绝 `http://10.0.0.5:8080.evil.com/v1`、`http://10.0.0.5:8080@evil.com/v1`、`http://10.0.0.5:80800/v1`、`http://evil.com/http://10.0.0.5:8080`、`https://10.0.0.5:8080/v1`；
   - 编译出的 `urlRegexLiteral` 能在无 `URL` 全局对象的裸 `vm.runInNewContext` 中正确求值；
5. 非法输入全部抛明确中文错误：携带路径（`http://localhost:10100/v1`）、查询串/片段（`http://localhost:10100?a=1`）、凭据（`http://u:p@localhost:10100`）、非法协议（`ftp://localhost:10100`）、端口范围倒序或跨度超 64（`localhost:10000-10100`）、正则元字符注入（`localhost:10100|evil.com`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/relay-policy.test.mjs`
Expected: FAIL（模块 `../scripts/lib/relay-policy.mjs` 不存在）。

- [ ] **Step 3: 实现 `scripts/lib/relay-policy.mjs`**

关键规则：
- 单条 token 支持 `[http(s)://]<host>[:port[-portEnd]]`，拆分后逐项以 `new URL()` 校验协议（仅 `http:`/`https:`）、无 `username`/`password`、无非根 `pathname`（仅 `""` 或 `"/"`）、无 `search`/`hash`；
- 编译 `urlRegexLiteral` 时对主机名执行完整正则转义（含 IPv6 `[` `]` 与点号 `.`），对 `http` 无端口拼 `(?::80)?`、对 `https` 无端口拼 `(?::443)?`，统一用 `^(?:...)(?:\/|\?|#|$)` + `i` 标志生成字面量（转义 `/` 为 `\/`）。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test test/relay-policy.test.mjs test/sanitized.test.mjs`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 2**

```bash
git add scripts/lib/relay-policy.mjs test/relay-policy.test.mjs
git commit -m "feat: 实现可配置 Relay 策略解析与边界锚定正则编译"
```

---

### Task 3: 实现跨平台适配层（macOS + Windows）

**Files:**
- Create: `scripts/lib/platform.mjs`
- Create: `test/platform.test.mjs`

**Interfaces:**
- Consumes: 无（仅 Node 内置 `node:child_process`、`node:crypto`、`node:fs`、`node:os`、`node:path`、`node:url`）
- Produces（`scripts/lib/platform.mjs` 命名导出）:
  - `resolveCanonicalPath(filePath): string`
  - `normalizePathKey(filePath, platform = process.platform): string`
  - `isMainModule(importMetaUrl, argv1 = process.argv[1], platform = process.platform): boolean`
  - `isPidAlive(pid): boolean`
  - `getProcessCommandLine(pid, options = {}): { ok: boolean, commandLine: string | null, probeFailed: boolean, error: string | null }`
  - `parseDaemonCommandLine(commandLine): { bunPath: string | null, workerPath: string | null }`
  - `resolveBunBinary(options = {}): string | null`
  - `resolveStableNodeBinary(options = {}): { nodePath: string, version: string | null, source: string }`
  - `buildSubprocessEnv(options = {}): NodeJS.ProcessEnv`
  - `atomicReplaceFile(tmpPath, targetPath, options = {}): void`
  - `writeJsonAtomic(filePath, data, options = {}): void`
  - `rotateLogIfNeeded(logPath, options = {}): { rotated: boolean, error?: string }`
  - `buildOsascriptArgs(payload): string[]`
  - `escapeXml(text): string`
  - `buildWindowsToastScript(): string`
  - `sendNotification(payload, options = {}): { delivered: boolean, skipped: boolean, degraded: boolean, reason?: string }`

- [ ] **Step 1: 编写失败测试 `test/platform.test.mjs`**

覆盖断言（通过 `platform` / `execFile` / `env` / `sleepMs` 依赖注入，在 macOS 与 Windows 上双边运行）：
1. **Review Focus #1 进程探查与命令行解析**：
   - `darwin` 调用 `/bin/ps`（超时 `3_000ms`），当 `ps` 退出码 `1` 且输出为空时返回 `{ ok: true, commandLine: null, probeFailed: false, error: null }`（进程已退出），当超时或 `ENOENT`/非 `1` 错误时返回 `{ ok: false, commandLine: null, probeFailed: true }`；
   - `win32` 调用 `powershell.exe`（不可用时回退 `pwsh.exe`），命令首句包含 `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);`，使用 `Get-CimInstance Win32_Process`，`windowsHide: true`，超时 `12_000ms`；返回空串时 `probeFailed: false`，超时或报错时 `probeFailed: true`；拒绝非正整数 `pid`；
   - `parseDaemonCommandLine` 正确解析 POSIX 路径、含空格 POSIX 路径、带引号与不带引号 Windows 路径（含白名单中文子目录 `C:\Users\demo\中文目录\.claude\...\worker-service.cjs` 及运行时拼接的非 ASCII 用户名路径）、正斜杠 Windows 路径、UNC 路径与大小写混合 `BUN.EXE`，同时拒绝相对路径 `bun` / `bun.exe`；
2. **路径与环境**：
   - `normalizePathKey` 在 `win32` 下将 `C:\Users\Demo\file.cjs` 与 `c:\users\demo\file.cjs` 归一为一致键；
   - `buildSubprocessEnv` 在 `win32` 下合并去重 `Path` 与 `PATH` 为单个 `PATH`（`;` 分隔）并同时设置 `HOME` 与 `USERPROFILE`；
   - `resolveBunBinary` 按顺序查找并支持 `PATH` 扫描兜底，拒绝目录与相对路径；
   - `resolveStableNodeBinary` 跳过 `-v` 主版本 `< 20` 的候选（如 `v18.20.0`），选中首个 `>= 20` 候选，并包含 `~/.local/share/mise/shims/node`；
3. **原子替换重试与日志轮转**：
   - `atomicReplaceFile` 在 `win32` 下对 `EBUSY`/`EPERM`/`EACCES` 最多尝试 5 次（4 次退避重试），第 3 次成功时不抛错；遇 `EPERM`/`EACCES` 在重试前调用 `chmodSync(targetPath, 0o666)` 清除只读；超过 5 次后清理 `tmpPath` 并抛出原错误；
   - `rotateLogIfNeeded` 在文件达到阈值时按 `.3 ← .2 ← .1 ← .log` 轮转并保留 3 份；轮转抛错时返回 `{ rotated: false, error }` 不中断主流程；
4. **跨平台通知契约**：
   - `notifyMode: "none"` 返回 `{ delivered: false, skipped: true, degraded: false, reason: "disabled" }`；
   - `darwin` 调 `/usr/bin/osascript` 与 `buildOsascriptArgs`；
   - `win32` 固定调 Windows PowerShell 5.1（`<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`）、传 `-EncodedCommand`（解码后含内置 AUMID `{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`）与 XML 转义后的 `CMEM_TOAST_*` 环境变量、`windowsHide: true`；
   - 无桌面/CI 环境（`win32` + `CI=true` 或 `SESSIONNAME=Services`，`linux` 无 `DISPLAY`/`WAYLAND_DISPLAY` 或缺 `notify-send`）：`strict: false` 返回 `{ delivered: false, skipped: false, degraded: true }`，`strict: true` 抛错；
   - 具备桌面通道但 `execFile` 抛错时，无论 `strict` 取值一律抛错。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/platform.test.mjs`
Expected: FAIL（模块 `../scripts/lib/platform.mjs` 不存在）。

- [ ] **Step 3: 实现 `scripts/lib/platform.mjs`**

要点：
- `getProcessCommandLine` 在 POSIX 下将 `err.status === 1` 且 `stdout`/`stderr` 为空识别为进程不存在（`probeFailed: false`），其余异常（`ETIMEDOUT`、`ENOENT`、`status !== 1`）一律标为 `probeFailed: true`；
- `atomicReplaceFile` 在 Windows 上使用 `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)` 做退避等待（支持 `options.sleepMs` 注入），捕获最终失败时尝试 `fs.rmSync(tmpPath, { force: true })` 再重抛原错误；
- 路径辅助内部按 `platform === "win32" ? path.win32 : path.posix` 处理跨平台单测路径。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test test/platform.test.mjs test/sanitized.test.mjs`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 3**

```bash
git add scripts/lib/platform.mjs test/platform.test.mjs
git commit -m "feat: 实现 macOS 与 Windows 跨平台适配层"
```

---

### Task 4: 升级补丁核心引擎与继承全部补丁单测

**Files:**
- Create: `scripts/patch-worker-cache-key.mjs`（迁移自本机已有 `~/.claude-mem/scripts/patch-worker-cache-key.mjs` 并升级跨平台与 Relay 策略）
- Create: `test/patch-worker-cache-key.test.mjs`（迁移自本机已有 `~/.claude-mem/scripts/patch-worker-cache-key.test.mjs` 并扩展）

**Interfaces:**
- Consumes:
  - `scripts/lib/relay-policy.mjs`: `DEFAULT_RELAY_POLICY`, `parseRelayPolicy`
  - `scripts/lib/platform.mjs`: `atomicReplaceFile`, `buildSubprocessEnv`, `getProcessCommandLine`, `isMainModule`, `isPidAlive`, `normalizePathKey`, `parseDaemonCommandLine`, `resolveBunBinary`, `resolveCanonicalPath`, `writeJsonAtomic`
- Produces（保留全部 17 个导出，向后兼容扩展）:
  - `PATCH_VERSION = "v3"`, `PATCH_ENGINE_REV = 4`, `PATCH_MARKER = "/*cmem-relay-cache-key-v3*/"`
  - `sha256Text`, `findMatchingDelimiter`, `splitTopLevelArguments`, `locateOpenAICompatClass`, `verifyJavaScriptSyntax`
  - `applyCacheKeyPatch(code, relayPolicy = DEFAULT_RELAY_POLICY)`（新增 `status: "policy_changed"` 返回，附 `currentFingerprint`、`expectedFingerprint`）
  - `readAutoPatchControl`, `writeAutoPatchControl`, `parseDaemonCommandLine`, `resolveBunBinary`
  - `discoverWorkerTargets(options)`（新增 `pidProbeFailed: boolean`, `pidAlive: boolean`；当显式传 `options.homeDir` 且未传 `claudeDir`/`dataDir` 时从 `options.homeDir` 推导，避免被宿主机 `CLAUDE_CONFIG_DIR`/`CLAUDE_MEM_DATA_DIR` 污染；CLI 层按 `flag > env > homeDir` 显式传入）
  - `restartWorkerDaemon(options)`（使用 `buildSubprocessEnv` 与 `windowsHide: true`）
  - `reconcileWorkerPatches(options)`（支持 `relayPolicy`、`platform`；缓存校验 `policyFingerprint`；保护 `pendingRestart`；处理 `policy_changed` 与 `policy_change_ready:<from>-><to>`；写入 `changedPolicyFrom`/`changedPolicyTo`；`manifest.json` `version: 1` 落盘保留 `resolveCanonicalPath` 规范路径原大小写，所有查找/更新/回滚通过 `findManifestEntryKey` 按 `normalizePathKey` 匹配，可选附加 `policyFingerprint`/`relayOrigins`）
  - `restoreWorkerPatches(options)`（`manifest.json` 与 `isActiveDaemon` 均按 `normalizePathKey` 匹配，写入用 `atomicReplaceFile`）

- [ ] **Step 1: 迁移既有 7 组单测并补充新场景与直调 CLI 测试到 `test/patch-worker-cache-key.test.mjs`**

在 `test/patch-worker-cache-key.test.mjs` 中：
1. 从 `~/.claude-mem/scripts/patch-worker-cache-key.test.mjs` 完整迁移既有 7 组核心测试（692 行），仅做 4 处必要调整：
   - import 指向 `../scripts/patch-worker-cache-key.mjs`（并从 `../scripts/lib/platform.mjs` 引入 `resolveCanonicalPath`）；
   - 替换内联示例模型名为 `example-model`；
   - 测试 7 的 `fakeExecFile` 按 `process.platform` 兼容 `/bin/ps` 与 PowerShell 探查，并使用当前平台格式 `bun` 路径；
   - 将测试 7 中校验 `activeDaemonPath` 与索引 `manifest.entries` 的 `fs.realpathSync(cacheWorker)` 替换为 `resolveCanonicalPath(cacheWorker)`，兼容 `windows-latest` 8.3 短路径（`RUNNER~1`）且不削弱任何断言；
2. 新增用例验证 `policy_changed` 全链路：
   - 正常 `v3` 默认补丁文件遇自定义 `relayPolicy` 返回 `policy_changed`；残缺或语法损坏的异指纹文件返回 `incompatible`；
   - `reconcileWorkerPatches` 在 `dryRun: true` 下返回 `policy_change_ready:default-><hash8>`；`dryRun: false` 时验真 `.bak` 并重打，结果含 `changedPolicyFrom: "default"` 与 `changedPolicyTo: "<hash8>"`，切回默认策略后重新恢复与原始 `v3` 字节一致；
   - 缺 `.bak` 遇 `policy_changed` 降级为 `incompatible`；
3. **Review Focus #3 用例**：模拟 `getProcessCommandLine` 超时失败（`probeFailed: true`）且 `worker.pid` 为当前存活进程（`process.pid`）时，`reconcileWorkerPatches` 保留 `pendingRestart: true` 不误清；
4. **Review Focus #4 用例**：在模拟 `platform: "win32"` 环境下，同一路径以不同大小写键写入 `prevPatchState.files` 与 `manifest.json`，验证 `discoverWorkerTargets` 去重为单目标、缓存命中、`manifest.json` 原地更新无重复条目、回滚与 `restoreWorkerPatches` 正常；
5. **直调脚本 CLI 测试**：通过子进程运行 `node scripts/patch-worker-cache-key.mjs --data-dir <tmp> --claude-dir <tmp> [--apply|--restore|--relay ...]`，验证 JSON 输出、`--relay` 透传与 `0/1/2` 退出码。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/patch-worker-cache-key.test.mjs`
Expected: FAIL（模块 `../scripts/patch-worker-cache-key.mjs` 不存在）。

- [ ] **Step 3: 实现 `scripts/patch-worker-cache-key.mjs`**

以 `~/.claude-mem/scripts/patch-worker-cache-key.mjs` 为基线，接入 `relay-policy.mjs` 与 `platform.mjs`：
- 扩展 `ANY_PATCH_MARKER_RE = /\/\*cmem-relay-cache-key-(v\d+)(?::cfg-([a-f0-9]{8}))?\*\//g`；
- `v3` 标记分支在区分 `already_patched` 与 `policy_changed` 前，统一校验类体内标记、三头、`prompt_cache_key` 与 `vm.Script` 语法；
- 封装 `findManifestEntryKey(entries, targetPath, platform)` 与 `findCacheEntry(prevFiles, targetPath, platform)`，落盘保留 `resolveCanonicalPath` 规范路径并清理大小写重复键；
- `verifyFileWithNodeCheck` 与 `restartWorkerDaemon` 统一附加 `windowsHide: true`；
- 直调 CLI 解析 `--apply`、`--restore`、`--restart`、`--force`、`--force-restart`、`--keep-auto-patch`、`--relay`、`--data-dir`、`--claude-dir`，入口使用 `isMainModule(import.meta.url)`。

- [ ] **Step 4: 运行全量已有测试验证通过**

Run: `node --test test/patch-worker-cache-key.test.mjs test/relay-policy.test.mjs test/platform.test.mjs test/sanitized.test.mjs`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 4**

```bash
git add scripts/patch-worker-cache-key.mjs test/patch-worker-cache-key.test.mjs
git commit -m "feat: 实现跨平台补丁核心引擎与 Relay 策略切换"
```

---

### Task 5: 升级健康监控核心与继承全部监控单测

**Files:**
- Create: `scripts/health-monitor.mjs`（迁移自本机已有 `~/.claude-mem/scripts/health-monitor.mjs` 并升级）
- Create: `test/health-monitor.test.mjs`（迁移自本机已有 `~/.claude-mem/scripts/health-monitor.test.mjs` 并扩展）

**Interfaces:**
- Consumes:
  - `scripts/patch-worker-cache-key.mjs`: `readAutoPatchControl`, `reconcileWorkerPatches`
  - `scripts/lib/platform.mjs`: `buildOsascriptArgs`, `isMainModule`, `rotateLogIfNeeded`, `sendNotification`, `writeJsonAtomic`
  - `scripts/lib/relay-policy.mjs`: `DEFAULT_RELAY_POLICY`, `parseRelayPolicy`
- Produces（保留全部 12 个导出，向后兼容）:
  - `redactSecrets`, `formatErrorMessage`, `buildModelsProbeUrl`, `parseLogTimestampMs`, `readFileTail`, `countRecentApiErrorsInText`, `evaluateHealth`, `buildOsascriptArgs`, `sendMacNotification`, `collectSnapshot`, `buildPatchNotifications`, `runMonitorOnce`
  - `runMonitorOnce(deps)` 扩展支持 `claudeDir`、`relayPolicy`、`notifyMode`、`logFile`、`enableAutoPatch`；当 `logFile` 存在时调用 `rotateLogIfNeeded(logFile)` 并将运行日志与错误日志仅追加写入 `logFile`

- [ ] **Step 1: 迁移既有 17 组单测并补充新场景与直调 CLI 测试到 `test/health-monitor.test.mjs`**

在 `test/health-monitor.test.mjs` 中：
1. 从 `~/.claude-mem/scripts/health-monitor.test.mjs` 完整迁移既有 17 组核心测试（686 行），仅做 3 处调整：
   - import 指向 `../scripts/health-monitor.mjs` 与 `../scripts/patch-worker-cache-key.mjs`；
   - 替换第 33 行示例模型名为 `example-model`；
   - 将测试 `redactSecrets` 所用的模拟密钥样本（`ocx_data_...`）改为运行时字符串拼接构造（保持原断言内容不变，确保 `sanitized.test.mjs` 零豁免通过）；
2. 新增用例覆盖：
   - `buildPatchNotifications` 收到含 `changedPolicyFrom` 的 `patchedFiles` 时，输出明确的 Relay 策略更新通知文案；
   - `runMonitorOnce` 将 `claudeDir` 与 `relayPolicy` 正确转发给 `reconcilePatch`；
   - `runMonitorOnce` 通知降级（`notify` 返回 `{ delivered: false, skipped: false, degraded: true, reason: "headless" }`）时，记录 `[WARN]` 日志、正常落盘状态且不抛错；而通知抛错时继续按既有语义回滚 `status`/`lastAlertAt`/`lastAlertSignature` 并向外抛错；
   - `runMonitorOnce` 传入 `logFile` 时，先检查轮转并将告警/错误日志仅写入该文件而不写 `stdout`/`stderr`；
3. **直调脚本 CLI 测试**：通过子进程运行 `node scripts/health-monitor.mjs` 验证 `--status`、`--dry-run`、`--relay`、`--notify none`、`--no-auto-patch`、`--log-file <tmpLog>`、`--data-dir`、`--claude-dir` 参数解析与转发，且 `--log-file` 生效时连同顶层报错也写入 `<tmpLog>` 而不污染 `stderr`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/health-monitor.test.mjs`
Expected: FAIL（模块 `../scripts/health-monitor.mjs` 不存在）。

- [ ] **Step 3: 实现 `scripts/health-monitor.mjs`**

要点：
- 保留 `buildOsascriptArgs`（转导出自 `platform.mjs`）与 `sendMacNotification`（直接调用 `/usr/bin/osascript`，100% 兼容既有单测）；
- `runMonitorOnce` 默认 `notify` 封装 `sendNotification(payload, { notifyMode, strict: false })`，区分 `degraded` 降级日志与真实发送失败抛错；
- 传入 `--log-file <path>` 时，自动创建父目录，先执行 `rotateLogIfNeeded(logFile)`，将 `runMonitorOnce` 的普通/错误日志以及 `main().catch` 顶层致命错误均**仅追加写入 `logFile`**（仅当 `logFile` 本身不可写时兜底输出到 `stderr`）；
- 直调 CLI 解析 `--status`、`--dry-run`、`--test-notify`、`--relay`、`--notify <auto|none>`、`--no-auto-patch`、`--log-file <path>`、`--data-dir`、`--claude-dir`（`--status`/`--dry-run` 同样透传 `claudeDir` 与 `relayPolicy`）；`--test-notify` 在 `notifyMode !== "none"` 时以 `strict: true` 调用 `sendNotification`；入口使用 `isMainModule(import.meta.url)`。

- [ ] **Step 4: 运行全量测试验证通过**

Run: `node --test test/health-monitor.test.mjs test/patch-worker-cache-key.test.mjs test/sanitized.test.mjs`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 5**

```bash
git add scripts/health-monitor.mjs test/health-monitor.test.mjs
git commit -m "feat: 实现跨平台健康监控、通知降级与日志轮转"
```

---

### Task 6: 实现白名单部署与双平台定时巡检（macOS + Windows）

**Files:**
- Create: `scripts/lib/run-hidden.vbs`
- Create: `scripts/lib/scheduler.mjs`
- Create: `test/scheduler.test.mjs`

**Interfaces:**
- Consumes:
  - `scripts/lib/platform.mjs`: `atomicReplaceFile`, `escapeXml`, `resolveStableNodeBinary`
  - `scripts/lib/relay-policy.mjs`: `DEFAULT_RELAY_POLICY`, `formatRelayCliSpec`
- Produces（`scripts/lib/scheduler.mjs` 命名导出）:
  - `DEPLOY_WHITELIST = ["patch-worker-cache-key.mjs", "health-monitor.mjs", "lib/platform.mjs", "lib/relay-policy.mjs", "lib/run-hidden.vbs"]`
  - `MACOS_LAUNCHD_LABEL = "com.claude-mem.health-monitor"`
  - `WINDOWS_TASK_NAME = "ClaudeMemHealthMonitor"`
  - `MIN_SCHEDULE_INTERVAL_SECONDS = 60`
  - `deployRuntimeScripts(options = {}): { targetDir: string, dryRun: boolean, files: Array<{ relPath: string, status: "updated" | "unchanged" | "would_update", sha256: string }> }`
  - `buildMacosLaunchAgentPlist(config): string`
  - `buildWindowsTaskXml(config): { xml: string, buffer: Buffer }`（UTF-16LE + BOM `0xFF 0xFE`）
  - `installSchedule(options = {}): object`
  - `uninstallSchedule(options = {}): object`
  - `getScheduleStatus(options = {}): object`

- [ ] **Step 1: 编写失败测试 `test/scheduler.test.mjs`**

覆盖断言：
1. **Review Focus #5 白名单 `deploy` 隔离**：向临时 `<dataDir>/scripts/` 预放两个无关自定义脚本（如 `custom-hook.mjs`、`helper.mjs`），运行 `deployRuntimeScripts` 后仅写入白名单 5 个文件，两次重复执行第 2 次全为 `unchanged`，两个无关脚本内容与存在性完全未变；`--dry-run` 不写任何文件；
2. **参数校验**：`interval < 60`（如 `30`）或非整数抛错；非 Windows 平台传 `launcher`（如 `vbs`）抛错；Windows 传非法 `launcher` 抛错；
3. **macOS LaunchAgent 生成、安装、卸载与状态查询**：
   - 生成的 plist 包含 Label `com.claude-mem.health-monitor`、稳定 Node 路径、`--log-file <dataDir>/logs/health-monitor.log`、独立 `StandardErrorPath`（`health-monitor.stderr.log`）、XML 特殊字符转义，以及非默认 `relayPolicy` / `dataDir` / `claudeDir` 自动固化写入 `ProgramArguments`；
   - 安装时按 `bootout` → `enable` → `bootstrap` 顺序调用（模拟首轮 `bootstrap` 报 `Input/output error` 后重试成功）；
   - `installSchedule({ dryRun: true })` 透传 `dryRun: true` 给 `deployRuntimeScripts`，不写 `<dataDir>/scripts/`、不写 plist、不调用 `launchctl`；
   - `uninstallSchedule` 执行 `bootout` 并删除 plist，任务已卸载/plist 不存在时保持幂等返回，`dryRun: true` 不删除文件；
   - `getScheduleStatus` 解析 `plutil -convert json` 与 `launchctl print` 返回 `installed`、`loaded`、`intervalSeconds`、`nodePath`、`scriptPath`、`args`；
4. **Review Focus #5 Windows Task Scheduler XML 生成、安装、卸载与跨语言状态查询**：
   - `buffer` 前两字节为 UTF-16LE BOM（`0xFF, 0xFE`），解码后含 `<?xml version="1.0" encoding="UTF-16"?>`、`<Principal id="Author">` 下的 `<UserId>` / `<LogonType>InteractiveToken</LogonType>` / `<RunLevel>LeastPrivilege</RunLevel>`、带相同 `<UserId>` 的 `<LogonTrigger>`、带本地时区偏移 `<StartBoundary>` 的 `<TimeTrigger>`、`PT1M`（60s）与 `PT90S`（90s）间隔、`IgnoreNew`、`Hidden`、电池选项；
   - 三种启动器（`vbs` / `conhost` / `direct`）均使用 `<SystemRoot>\System32\...` 路径并正确传递 `--log-file` 及非默认 `--relay` / `--data-dir` / `--claude-dir`；
   - 安装时将 UTF-16LE XML 写入临时文件传给 `schtasks.exe /Create /TN ClaudeMemHealthMonitor /XML ... /F` 并在 `finally` 中删除临时文件；`installSchedule({ dryRun: true })` 零落盘且不调用 `schtasks`；
   - `uninstallSchedule` 调用 `schtasks.exe /Delete /TN ClaudeMemHealthMonitor /F`，任务不存在时幂等返回 `uninstalled: false, alreadyAbsent: true`，`dryRun: true` 不调用 `schtasks`；
   - `getScheduleStatus` 结合 `schtasks /Query /XML` 与 UTF-8 PowerShell `Get-ScheduledTask`/`Get-ScheduledTaskInfo | ConvertTo-Json` 输出统一状态字段（不依赖本地化 `schtasks /FO LIST`）；
5. **Linux 平台**：`installSchedule` 与 `uninstallSchedule` 均抛出含手动 `crontab` 操作提示的明确错误；`getScheduleStatus` 返回 `{ supported: false, installed: false, cronExample: ... }`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/scheduler.test.mjs`
Expected: FAIL（模块 `../scripts/lib/scheduler.mjs` 不存在）。

- [ ] **Step 3: 创建 `scripts/lib/run-hidden.vbs` 并实现 `scripts/lib/scheduler.mjs`**

要点：
- `scripts/lib/run-hidden.vbs`（CRLF 换行）：至少接收 1 个参数（Node 可执行文件路径），将 `WScript.Arguments` 逐项双引号转义拼接后执行 `WScript.CreateObject("WScript.Shell").Run(cmd, 0, True)` 并 `WScript.Quit exitCode`；
- `scheduler.mjs` 格式化 `<TimeTrigger><StartBoundary>` 时使用本地时间 + 本地时区偏移（如 `+08:00`）；
- `installSchedule` 默认先执行 `deployRuntimeScripts({ ..., dryRun })`（传入 `noDeploy: true` 时跳过），当 `relayPolicy`、`dataDir` 或 `claudeDir` 非默认时均固化写入定时任务 CLI 参数，并在 `relayPolicy.isDefault === false` 时返回提醒字段供 CLI 提示“修改 Relay 后需重新运行 `schedule install`”。

- [ ] **Step 4: 运行测试验证通过**

Run: `node --test test/scheduler.test.mjs test/sanitized.test.mjs`
Expected: PASS（全部用例通过）。

- [ ] **Step 5: 提交 Task 6**

```bash
git add scripts/lib/run-hidden.vbs scripts/lib/scheduler.mjs test/scheduler.test.mjs
git commit -m "feat: 实现 5 文件白名单部署与 macOS/Windows 定时巡检调度"
```

---

### Task 7: 实现统一单入口 CLI、中文文档与双平台 CI

**Files:**
- Create: `bin/claude-mem-patches.mjs`
- Create: `test/cli.test.mjs`
- Create: `README.md`
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes:
  - `scripts/patch-worker-cache-key.mjs`: `readAutoPatchControl`, `reconcileWorkerPatches`, `restoreWorkerPatches`, `writeAutoPatchControl`
  - `scripts/health-monitor.mjs`: `collectSnapshot`, `evaluateHealth`, `runMonitorOnce`
  - `scripts/lib/relay-policy.mjs`: `parseRelayPolicy`
  - `scripts/lib/platform.mjs`: `isMainModule`, `sendNotification`
  - `scripts/lib/scheduler.mjs`: `deployRuntimeScripts`, `installSchedule`, `uninstallSchedule`, `getScheduleStatus`
- Produces:
  - 可执行单入口 `bin/claude-mem-patches.mjs`（带 `#!/usr/bin/env node`，`chmod +x`），导出 `runCli(argv, io)` 便于单测与直接子进程调用
  - 完整子命令与退出码契约（见 Spec 第 5.3 节）

- [ ] **Step 1: 编写失败测试 `test/cli.test.mjs`**

通过真实 `execFileSync(process.execPath, [binPath, ...args])` 在隔离临时 `tmpHome` 下测试：
1. `--help` / `-h` 与 `--version` / `-v` 输出完整用法与 `package.json` 版本号，退出码 `0`；
2. 未知子命令、未知选项、**Review Focus #2 空 `--relay ""`**、`--interval 30`、非法 `--launcher invalid`（以及非 Windows 宿主上传入 `--launcher vbs`）均打印清晰中文错误并以退出码 `1` 退出；
3. `status --json` / 人类可读 `status` → `apply --json` → 二次 `apply --json`（幂等 `patchedCount: 0`）→ `apply --relay http://127.0.0.1:20200 --json`（策略切换）→ `restore --json`（恢复原版并置 `autoPatchPaused: true`）→ 再次 `apply --json`（解除暂停 `autoPatchPaused: false`）；
4. 目标为不兼容文件时，`status` 与 `apply` 返回退出码 `2`；
5. `deploy --dry-run --json` 与 `deploy --json` 正确镜像 5 文件且不碰同目录其他文件；
6. `monitor status --json`、`monitor run --notify none --no-auto-patch --log-file <tmpLog> --json`（验证 `stdout` 为合法 JSON 且日志不污染 `stdout`/`stderr`）、**不带 `--log-file` 但触发补丁/告警事件的 `monitor run --notify none --json`**（验证 `stdout` 仍为纯合法 JSON，纯文本日志不混入 `stdout`）、`monitor test-notify --notify none --json`（退出码 `0`），以及 `CI=true` 环境下 `monitor test-notify --notify auto`（严格模式退出码 `1`）；
7. `schedule install --dry-run --json`、`schedule uninstall --dry-run --json` 在当前平台正常返回结构化结果。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/cli.test.mjs`
Expected: FAIL（`bin/claude-mem-patches.mjs` 不存在）。

- [ ] **Step 3: 实现 `bin/claude-mem-patches.mjs`、`README.md` 与 `.github/workflows/ci.yml`**

要点：
- `bin/claude-mem-patches.mjs` 严格解析所有选项（支持 `--opt=val` 与 `--opt val`、重复 `--relay`），遵循 Spec 第 5.3 节目录优先级（`--data-dir` > `CLAUDE_MEM_DATA_DIR` > `~/.claude-mem`；`--claude-dir` > `CLAUDE_CONFIG_DIR` > `~/.claude`）和 `0/1/2` 退出码；在 `monitor run --json` 且未传 `--log-file` 时，注入 `log`/`logError` 收集到 JSON 返回的 `logs` / `warnings` 数组，保证 `stdout` 永远输出单一合法 JSON；
- `README.md` 用简洁直白中文写清：解决什么问题、macOS / Windows 快速开始、全部 CLI 子命令示例、自定义 Relay 用法及修改后重跑 `schedule install` 的同步提示、安全回滚机制、卸载与零停机迁移说明（通过 `shuorenhua` `minimal` 自查，无空话与套话）；
- `.github/workflows/ci.yml`：矩阵 `os: [macos-latest, windows-latest]` × `node: [20, 22]`，执行 `node --version`、`npm test`，以及使用跨平台 `node -e` 创建临时目录并验证 `--help`、`--version`、`status --json`、`deploy --dry-run --json`、`schedule install --dry-run --json` 冒烟（不依赖 `mktemp` 等 POSIX shell 语法）。

- [ ] **Step 4: 运行全量测试与 CLI 冒烟验证**

Run: `npm test`
Expected: PASS（`node --test test` 执行 7 个测试文件全部通过，`test/sanitized.test.mjs` 0 违规）。

- [ ] **Step 5: 提交 Task 7**

```bash
git add bin/claude-mem-patches.mjs test/cli.test.mjs README.md .github/workflows/ci.yml
git commit -m "feat: 实现统一 CLI、使用文档与双平台 CI 工作流"
```

---

## 整分支终审与发布迁移收尾（所有 Task 完成后执行）

1. **整分支独立终审**：以 Git 空树（`4b825dc642cb6eb9a060e54bf8d69288fbee4904`）为基准覆盖 Task 1–7 全部分支提交，派发独立 `SPEC_COMPLIANCE` 与 `CODE_QUALITY` 审查员执行整分支终审，修复所有阻塞项直到双 `PASS`。
2. **创建公开仓库并验证双平台 CI**：通过 `gh repo create Trendymen/claude-mem-patches --public --source=. --remote=origin --push` 推送 `main`，确认 GitHub Actions `macos-latest` 与 `windows-latest`（Node 20 & 22）全绿。
3. **已有 macOS 环境零停机迁移**：按 Spec 第 6.3 节执行 `deploy`、`schedule install`，执行 `status --json`、`monitor status --json` 与 `schedule status --json` 核验所有目标为 `patched`、运行中 Worker PID 未变且定时任务已加载；旧目录中已迁入仓库 `test/` 的两份测试副本（`~/.claude-mem/scripts/patch-worker-cache-key.test.mjs` 与 `~/.claude-mem/scripts/health-monitor.test.mjs`）经用户确认后再可选清理，绝不触碰同目录其他文件。
