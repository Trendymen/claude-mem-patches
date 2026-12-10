# `claude-mem-patches` 跨平台设计文档

- **目标公开仓库**：`Trendymen/claude-mem-patches`
- **日期**：2026-12-10
- **状态**：待独立复审与用户批准

---

## 1. 背景与目标

`thedotmack/claude-mem` 的运行时产物 `worker-service.cjs` 在使用 `OpenAI-compatible` provider 连接本机或自建 Relay 时，默认只传 `sessionId` 且仅在预设配置了 `preset.sessionHeader` 时携带会话头，不会给无预设头的 Relay 请求发送 `session_id` / `session-id` / `thread-id` 请求头和 `prompt_cache_key` 请求体字段，也未在连接 Relay 时优先传入 `generationId`。这会导致本机 Relay 无法命中上游提示词缓存粘性。

已有本地补丁与健康监控脚本（`patch-worker-cache-key.mjs`、`health-monitor.mjs` 及 1,378 行单元测试）虽然已稳定运行，但存在 3 个跨机器复用障碍：

1. 分散在 `~/.claude-mem/scripts/`，没有独立版本管理与公开分发仓库；
2. 进程查询、Bun 路径探测、PATH 拼接、通知通道、定时任务均为 macOS 专属实现，无法在 Windows 下直接运行；
3. Relay 地址硬编码为 `localhost` / `127.0.0.1` 的 `10100` / `10101` 端口，换机器后若 Relay 端口或地址不同，需要手动改代码。

本项目的目标是构建一个**零外部运行时依赖**的 Node ESM 公开仓库，支持在不同 macOS 和 Windows 机器上安全检查、应用、还原 `claude-mem` 运行时补丁，并按需启用跨平台后台健康监控与升级后自动重打。

---

## 2. 范围界定

### 2.1 目标（Goals）

- 提供统一单入口 CLI（`claude-mem-patches`），支持 `status`、`apply`、`restore`、`monitor`、`deploy`、`schedule` 六组子命令及 `--help` / `--version`；
- 完整支持 macOS（`darwin`）和 Windows（`win32`），包括进程命令行探查、Bun 与稳定 Node 路径发现、Windows 原子文件替换重试、无黑窗非管理员计划任务与原生系统通知；
- 支持通过 CLI 参数和环境变量自定义 Relay origin/端口范围，同时默认保持 `localhost` / `127.0.0.1:10100-10101` 与现有 `v3` 补丁字节一致；
- 提供可选（opt-in）的后台健康监控与升级后自动重打，支持 macOS `LaunchAgent` 和 Windows Task Scheduler；
- 100% 向后兼容已有运行状态（`manifest.json`、`.bak`、`auto-patch-control.json`、`health-monitor-state.json`、`com.claude-mem.health-monitor`），已有 macOS 环境迁移零停机且不触碰同目录其他脚本；
- 接入 GitHub Actions 双平台 CI（`macos-latest` + `windows-latest`），覆盖全部继承与新增单元测试及隐私脱敏静态检查。

### 2.2 非目标（Non-Goals）

- 不维护 `thedotmack/claude-mem` 的源码 fork 或自行构建 `worker-service.cjs`；
- 不在本阶段设计多补丁通用插件市场或动态注册框架（后续新增第 2 个补丁时再抽离）；
- 不把用户私人辅助脚本纳入此公开仓库；
- 不自动安装 Linux `systemd` / `cron` 定时任务（Linux 下仅提供 CLI 运行与定时配置示例）。

### 2.3 红线（Anti-Goals）

- **禁止静默覆盖损坏文件或锚点不匹配文件**：上游 `worker-service.cjs` 结构大变或自带 `prompt_cache_key` 时必须拒绝修改并返回明确错误码；
- **禁止破坏 `~/.claude-mem/scripts/` 中无关脚本**：`deploy` 只允许白名单镜像本项目运行文件，严禁清空或遍历删除同目录其他文件；
- **禁止泄漏个人隐私或密钥**：公开仓库内不得出现个人用户名、真实本机绝对路径、API Key、内部私有模型代号、私人脚本名或真实私有 Relay 域名；监控日志与通知正文必须继续脱敏；
- **禁止 Windows 后台巡检弹出黑窗或要求管理员权限**：Windows 定时任务默认以当前普通用户权限隐藏窗口执行，不闪烁控制台窗口。

---

## 3. 架构方案对比与选型

前期由两名独立架构师分别产出两套方案，结合项目目标综合出三选一：

| 方案 | 做法 | 优点 | 取舍 |
|---|---|---|---|
| **方案一：融合架构（已选定）** | 保留经线上验证的补丁与监控核心，抽离薄平台层/Relay 策略层/调度层，统一单入口 CLI，强化 Windows 与日志轮转 | 直接继承 1,378 行既有单测，迁移风险低；统一 CLI 体验好；覆盖 Windows 全链路与日志轮转 | 核心脚本仍偏大（约 1500 / 850 行），暂不做多补丁注册表 |
| **方案二：5 层模块化全新重写** | 拆分为 22–26 个模块，内置 `PatchRegistry` / `PatchPipeline`，统一升 `v4` 与 Manifest v2 | 目录最规整，面向多补丁扩展最直接 | 需重写全部核心逻辑与 1,378 行单测，初期回归风险高，且首次迁移需重启 worker |
| **方案三：最小改动双入口** | 仅抽 `platform.mjs` 与 `relay-policy.mjs`，保留两个独立脚本加 `deploy/` 目录 | 改动面最小 | 入口分裂，跨机器使用不统一，缺少日志轮转等打磨 |

### 用户已确认的决策

1. **架构方向**：采用**方案一（融合架构）**，不做 `thedotmack/claude-mem` 源码 fork；
2. **功能范围**：同时包含跨平台补丁 CLI 与可选（opt-in）双平台健康监控/自动重打；
3. **仓库标识**：公开仓库 `Trendymen/claude-mem-patches`；
4. **Relay 补丁策略**：默认保持与当前 `v3`（`/*cmem-relay-cache-key-v3*/`）完全字节一致（已有环境迁移零停机、不重启 worker）；仅在用户传入自定义 Relay 参数时，切为带配置指纹的补丁标记并基于已验真的 `.bak` 自动重打。

### 设计补充的默认约定（供审阅确认）

以下细节在未冲突前提下按工程最佳实践预设，可在审阅时调整：

1. 要求 **Node.js >= 20**（使用内置 `node:test`、全局 `fetch`、`AbortSignal.timeout`、`structuredClone`，零第三方 npm 依赖）；
2. 自定义 Relay 策略仅接受 **origin 级地址**（`[http(s)://]<host>[:port[-port]]`，不接受路径、查询串、片段或 `user:pass@`），单条端口范围上限 64 个端口，解析阶段使用 `new URL()` 严格校验；
3. 定时巡检最小间隔统一为 **60 秒**（满足 Windows Task Scheduler 2.0 `<Repetition><Interval>` 的 `PT1M` 下限并避免高频无效扫描）；
4. Windows 定时任务默认使用 `wscript.exe` + `scripts/lib/run-hidden.vbs` 隐藏窗口启动，同时提供 `--launcher conhost`（适配禁用 WSH 的企业机）和 `--launcher direct`（排错用）；
5. 定时巡检日志默认通过 `--log-file` 写入 `<dataDir>/logs/health-monitor.log`，由脚本在启动时自动轮转（单文件阈值 **5 MB**，保留最近 **3** 份 `.1` / `.2` / `.3`）。

---

## 4. 仓库布局与模块边界

```text
claude-mem-patches/
├── package.json                       # ESM, engines.node >= 20, bin: claude-mem-patches, 零 dependencies
├── LICENSE                            # MIT
├── README.md                          # 中文主文档：原理、macOS/Windows 快速开始、CLI 参考、自定义 Relay、安全与卸载
├── .gitignore                         # .superpowers/, coverage/, *.log, .DS_Store
├── .gitattributes                     # 源码与文档固定 LF，*.vbs 固定 CRLF，防 Windows CI 换行差异
├── bin/
│   └── claude-mem-patches.mjs         # 统一单入口 CLI（参数解析、人类可读/JSON 输出、子命令分发）
├── scripts/
│   ├── patch-worker-cache-key.mjs     # 补丁词法扫描、锚点替换、备份清单、互斥锁、重启与还原编排
│   ├── health-monitor.mjs             # 健康采集、状态机判定、补丁巡检集成、通知与日志落盘
│   └── lib/
│       ├── platform.mjs               # 平台抽象：进程命令行、Bun/Node 探测、原子写重试、PATH、通知、日志轮转
│       ├── relay-policy.mjs           # Relay origin 解析、校验、端口范围展开、指纹计算与匹配正则编译
│       ├── scheduler.mjs              # macOS LaunchAgent / Windows Task Scheduler 生成与管理、白名单 deploy
│       └── run-hidden.vbs             # Windows 隐藏窗口执行包装脚本（零黑窗闪烁）
├── test/
│   ├── patch-worker-cache-key.test.mjs # 继承既有 7 组单测（692 行，适配 Win32 探查 mock，替换示例模型名，不削弱断言）
│   ├── health-monitor.test.mjs         # 继承既有 17 组单测（686 行，替换示例模型名并规范脱敏夹具，全部通过）
│   ├── platform.test.mjs               # 双平台单元测试（Win32/macOS 命令行、UTF-8 编码、原子重试、Toast、日志轮转等）
│   ├── relay-policy.test.mjs           # Relay 解析、防域名/端口/IPv6 绕过、默认 v3 字节等价、策略切换重打测试
│   ├── scheduler.test.mjs              # plist / UTF-16LE XML 生成、稳定 Node >= 20 探测、白名单 deploy 隔离测试
│   ├── cli.test.mjs                    # 统一 CLI 子命令参数、输出与退出码端到端测试（全隔离 tmp 目录）
│   └── sanitized.test.mjs              # 隐私脱敏静态扫描测试（防真实本机路径、密钥、内部代号误入仓库）
├── docs/
│   └── superpowers/
│       ├── specs/
│       │   └── 2026-12-10-claude-mem-patches-design.md
│       └── plans/
│           └── 2026-12-10-claude-mem-patches.md
└── .github/
    └── workflows/
        └── ci.yml                     # macos-latest + windows-latest × Node 20 / 22 矩阵 CI
```

### 模块边界与导出兼容

- `scripts/patch-worker-cache-key.mjs` 完整保留原有 17 个命名导出（`PATCH_VERSION`、`PATCH_ENGINE_REV`、`PATCH_MARKER`、`sha256Text`、`findMatchingDelimiter`、`splitTopLevelArguments`、`locateOpenAICompatClass`、`verifyJavaScriptSyntax`、`applyCacheKeyPatch`、`readAutoPatchControl`、`writeAutoPatchControl`、`parseDaemonCommandLine`、`discoverWorkerTargets`、`resolveBunBinary`、`restartWorkerDaemon`、`reconcileWorkerPatches`、`restoreWorkerPatches`），新增可选 `relayPolicy` 参数与 `platform` 注入项。
- `scripts/health-monitor.mjs` 完整保留原有 12 个命名导出（`redactSecrets`、`formatErrorMessage`、`buildModelsProbeUrl`、`parseLogTimestampMs`、`readFileTail`、`countRecentApiErrorsInText`、`evaluateHealth`、`buildOsascriptArgs`、`sendMacNotification`、`collectSnapshot`、`buildPatchNotifications`、`runMonitorOnce`），并将默认通知通道切换为 `platform.mjs` 的跨平台 `sendNotification`。
- 直接运行 `node scripts/patch-worker-cache-key.mjs` 保持向后兼容 JSON 输出，并支持 `--apply`、`--restore`、`--restart`、`--force`、`--force-restart`、`--keep-auto-patch`、`--relay <origins>`、`--data-dir <dir>`、`--claude-dir <dir>`。
- 直接运行 `node scripts/health-monitor.mjs` 保持向后兼容 JSON 输出，并完整支持 `--status`、`--dry-run`、`--test-notify`、`--relay <origins>`、`--notify <auto|none>`、`--no-auto-patch`、`--log-file <path>`、`--data-dir <dir>`、`--claude-dir <dir>`；`runMonitorOnce(deps)` 接收并向 `reconcileWorkerPatches` 转发 `claudeDir`、`relayPolicy`、`notifyMode`、`logFile`、`enableAutoPatch`（`--status` 与 `--dry-run` 同样转发 `claudeDir` 与 `relayPolicy`）。

---

## 5. 核心机制详细设计

### 5.1 Relay 策略解析与补丁引擎（`scripts/lib/relay-policy.mjs` + `patch-worker-cache-key.mjs`）

#### 输入来源与优先级

1. CLI 参数 `--relay <spec>`（支持逗号分隔或重复传入多个 `--relay`；若显式传入空字符串 `--relay ""` 或纯空白，直接报错退出 `1`，避免静默忽略误传参数）；
2. 环境变量 `CLAUDE_MEM_RELAY_ORIGINS`（逗号分隔；未设置或纯空白时回退默认值）；
3. 默认值：`localhost:10100-10101,127.0.0.1:10100-10101`（同时允许 `http` 与 `https`）。

#### 解析与安全校验规则

- 每条输入支持 `[http(s)://]<host>[:port[-portEnd]]`，支持 IPv4、域名及 IPv6 字面量（如 `[::1]:10100`）；
- 若省略协议，展开为同时允许 `http:` 和 `https:`；若显式给出 `http://` 或 `https://`，仅允许该协议；
- 端口范围 `start-end` 须满足 `1 <= start <= end <= 65535` 且单条跨度 `<= 64`；
- 展开后的每个 `(protocol, host, port)` 必须通过原生 `new URL()` 校验，且：
  - 协议只能是 `http:` 或 `https:`；
  - 禁止携带 `username` / `password`；
  - 禁止非空路径（`/` 以外）、`search` 或 `hash`（遇到时报错提示仅传 origin，如 `http://127.0.0.1:10100`）；
- 归一化：`origins` 数组元素统一使用标准 `url.origin` 字符串（小写协议和主机；`http` 的 `80` 和 `https` 的 `443` 按标准省略端口，非默认端口保留；IPv6 保留方括号如 `http://[::1]:10100`），去重并按字典序排序。

#### 字节等价默认模式 vs 自定义指纹模式

- **默认判定**：若归一化后的 `origins` 集合与默认集合（`{http,https} × {localhost,127.0.0.1} × {10100,10101}`）完全一致：
  - `isDefault = true`
  - `fingerprint = "default"`
  - `marker = "/*cmem-relay-cache-key-v3*/"`（与常量 `PATCH_MARKER` 相同）
  - `urlRegexLiteral = "/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):1010[01](?:\\/|$)/i"`（与线上 `v3` 完全字节一致）
- **自定义模式**：当 `isDefault === false` 时：
  - `fingerprint = sha256(origins.join("\n")).slice(0, 8)`（8 位小写十六进制）
  - `marker = "/*cmem-relay-cache-key-v3:cfg-<fingerprint>*/"`
  - `urlRegexLiteral` 编译为精确边界锚定线性正则（无回溯风险，且不依赖运行环境的 `URL` 全局对象，兼容 `vm.runInNewContext` 与 Bun）：
    - 主机名经正则全转义（含 IPv6 方括号 `\[` / `\]` 与点号 `\.`）；
    - 显式非默认端口：例如 `http://10.0.0.5:8080` → `http:\/\/10\.0\.0\.5:8080`；
    - 协议默认端口（`http` 的 `80` 或 `https` 的 `443`）：自动生成可选端口段 `(?::80)?` / `(?::443)?`，同时匹配带默认端口和不带端口的 `apiUrl`；
    - 统一前缀 `^`、统一后缀 `(?:\/|\?|#|$)` 与 `i` 标志，彻底阻断 `localhost:10100.evil.com`、`localhost:10100@evil.com`、`localhost:101000` 等前缀/后缀绕过。

#### 补丁标记识别与策略切换状态机

扩展 `ANY_PATCH_MARKER_RE` 为：

```js
const ANY_PATCH_MARKER_RE = /\/\*cmem-relay-cache-key-(v\d+)(?::cfg-([a-f0-9]{8}))?\*\//g;
```

`applyCacheKeyPatch(code, relayPolicy = DEFAULT_RELAY_POLICY)` 识别顺序如下：

1. 先定位唯一 `OpenAICompatProvider` 类体（`providerName = "OpenAI-compatible"`）；
2. 检查全文所有自家补丁标记：
   - 仅 1 个标记且位于类体内、版本为 `v3` 时，**无论指纹是否一致，均先校验三头（`"session_id"` / `"session-id"` / `"thread-id"`）、`prompt_cache_key` 存在以及 `vm.Script` 语法通过**；任意一项失败即返回 `incompatible`（拒绝盲目改写损坏文件）：
     - 校验通过且配置指纹与目标 `relayPolicy.fingerprint` 一致 → 返回 `already_patched`（零修改）；
     - 校验通过但配置指纹与目标 `relayPolicy.fingerprint` 不一致 → 返回 `policy_changed`（附 `currentFingerprint` 与 `expectedFingerprint`）；
   - 仅 1 个标记且位于类体内、版本非 `v3`（如 `v1`/`v2`）→ 返回 `legacy_patched`；
   - 多个标记、标记位于类体外或残缺/语法损坏 → 返回 `incompatible`（拒绝修改）；
3. 无自家标记时，执行原有全部结构锚点校验（`async query`、`apiUrl/model` 校验、`this.queryChatCompletions` 尾参、`async requestChatCompletion`、`preset.sessionHeader`、`headers`、`body`、上游已含 `prompt_cache_key` 则报 `incompatible`、严格 `model:<cfg>.model` 边界校验），替换后执行 `vm.Script` 语法校验，返回 `patchable`。

#### `reconcileWorkerPatches` 与通知联动

- 缓存键补充 `policyFingerprint` 字段：`(cached.policyFingerprint ?? "default") === policy.fingerprint`。现有 `health-monitor-state.json` 中没有 `policyFingerprint` 字段，按 `"default"` 解释，默认策略下继续直接命中缓存；
- 遇到 `legacy_patched` 或 `policy_changed` 时，均通过 `loadVerifiedBackup(backupDir, targetPath, currentSha256)` 核验 `manifest.json` 与 `.bak` 的双哈希（`patchedSha256` 匹配当前磁盘文件、`origSha256` 匹配 `.bak`），再对原版代码重新应用目标策略：
  - 若缺少匹配且验真的 `.bak`，转为 `incompatible`（CLI 返回退出码 `2`），原因明确指出缺少匹配原版备份，需人工核查或还原；
  - 若 `dryRun: true`（`status` 命令），`legacy_patched` 返回 `upgrade_ready:<legacyVer>->v3`，`policy_changed` 返回 `policy_change_ready:<from>-><to>`（如 `policy_change_ready:default->a1b2c3d4`）；
  - 若 `dryRun: false`（`apply` 或自动巡检），写入后目标记录 `patched_now`（附 `changedPolicyFrom` / `changedPolicyTo`）；`buildPatchNotifications` 识别 `changedPolicyFrom` 字段并输出策略更新文案（区分于上游升级自动重打）；
- 写入前保留双层语法校验（`vm.Script` + `node --check` 保留 `.cjs` 后缀的临时文件）与清单先写、失败回滚机制；
- `manifest.json` 保持 `version: 1` 向后兼容，每个 entry 向后兼容地追加可选字段 `policyFingerprint`（默认 `"default"`）和 `relayOrigins`（规范数组）。

---

### 5.2 跨平台适配层（`scripts/lib/platform.mjs`）

| 能力 | macOS / POSIX（`darwin` / `linux`） | Windows（`win32`） |
|---|---|---|
| 进程命令行探查 `getProcessCommandLine(pid)` | `/bin/ps -p <pid> -o command=`，超时 `3_000ms`；返回 `{ ok, commandLine, probeFailed, error }` | 调用 `powershell.exe`（回退 `pwsh.exe`），首句固定 `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);` 防止中文用户名路径 GBK 乱码，再查 `(Get-CimInstance Win32_Process -Filter 'ProcessId=<pid>').CommandLine`（不依赖 Win11 已移除的 `wmic`），`windowsHide: true`，超时 `12_000ms`；严格校验 `pid` 为正整数 |
| 探查失败保护 `pendingRestart` | 同右 | `discoverWorkerTargets` 透出 `pidProbeFailed` 与 `pidAlive`（`isPidAlive(pid)`）；若 `pidProbeFailed === true && pidAlive === true`，`reconcileWorkerPatches` **不得**清除 `pendingRestart`，防止冷启动超时误以为旧 Worker 已退出 |
| 命令行解析 `parseDaemonCommandLine(cmdLine)` | 解析 `/…/bun` 与 `/…/worker-service.cjs`（含空格路径与位置参数） | 额外解析带引号或不带引号的 `C:\…\bun.exe`、`C:/…/bun.exe`、`\\server\share\…\worker-service.cjs`（大小写不敏感匹配 `bun.exe` / `worker-service.cjs`），同样拒绝相对路径 |
| Bun 路径查找 `resolveBunBinary()` | `activeBunPath` → `CLAUDE_MEM_BUN_PATH` → `~/.bun/bin/bun` → `/opt/homebrew/bin/bun` → `/usr/local/bin/bun` → 扫描 `PATH` 中 `bun`（校验 `stat.isFile()` 与 `X_OK`） | `activeBunPath` → `CLAUDE_MEM_BUN_PATH` → `%USERPROFILE%\.bun\bin\bun.exe` → `%LOCALAPPDATA%\bun\bin\bun.exe` → `%USERPROFILE%\scoop\shims\bun.exe` → `C:\ProgramData\chocolatey\bin\bun.exe` → 扫描 `PATH` 中 `bun.exe`（校验 `stat.isFile()` 与 `R_OK`） |
| 稳定 Node 路径查找 `resolveStableNodeBinary()` | `--node-path` / `CLAUDE_MEM_NODE_PATH` → `~/.volta/bin/node` → `/opt/homebrew/bin/node` → `/usr/local/bin/node` → `~/.asdf/shims/node` → `~/.local/share/mise/shims/node` → `process.execPath`；每个候选均执行 `-v` 验证主版本 `>= 20` | `--node-path` / `CLAUDE_MEM_NODE_PATH` → `%LOCALAPPDATA%\Volta\bin\node.exe` → `C:\Program Files\nodejs\node.exe` → `%USERPROFILE%\scoop\shims\node.exe` → `%NVM_SYMLINK%\node.exe` → `process.execPath`；每个候选均执行 `-v` 验证主版本 `>= 20` |
| 子进程环境 `buildSubprocessEnv()` | `HOME` + `:` 拼接去重 `PATH` | 同时设置 `HOME` 与 `USERPROFILE`，合并清理大小写变体 `Path`/`PATH` 后以 `;` 去重拼接，所有 `execFileSync` 统一附加 `windowsHide: true` |
| 原子替换 `atomicReplaceFile()` | `fs.renameSync(tmp, target)` | `fs.renameSync` 最多尝试 5 次（失败后退避重试 4 次，间隔 50/100/200/400ms，`Atomics.wait` 无忙等）；遇 `EPERM`/`EACCES` 先 `chmodSync(target, 0o666)` 清除只读属性再重试 |
| 路径规范与全链路比较 | `resolveCanonicalPath(p)` 优先 `fs.realpathSync.native` 兜底 `fs.realpathSync`；`normalizePathKey(p)` 返回 `path.normalize(p)` | `resolveCanonicalPath(p)` 同左；`normalizePathKey(p)` 返回 `path.normalize(p).toLowerCase()`，覆盖全部 6 处：`discoverWorkerTargets` 目标去重 Map、`prevPatchState.files` 缓存读写、`manifest.json` 查找/原地更新/失败回滚、`loadVerifiedBackup`、`restoreWorkerPatches` 活跃进程比对及 `isMainModule` 入口判断 |
| 日志轮转 `rotateLogIfNeeded(logPath)` | 启动前检查文件大小，达到 5 MB 时按 `.3` ← `.2` ← `.1` ← `.log` 轮转（保留 3 份）；轮转异常时降级打印警告，不阻断巡检主流程 | 同左，复用 `atomicReplaceFile` 重试逻辑 |

#### 跨平台系统通知契约（`sendNotification(payload, options)`）

- 返回结构：`{ delivered: boolean, skipped: boolean, degraded: boolean, reason?: string }`。
- `options`：`{ notifyMode = "auto", strict = false, platform, execFile, env }`。
- 行为分流：
  1. **`notifyMode === "none"`**：直接返回 `{ delivered: false, skipped: true, degraded: false, reason: "disabled" }`（不抛错）。
  2. **平台通道实现**：
     - `darwin`：调用 `/usr/bin/osascript` + `buildOsascriptArgs`（`on run argv`，零注入）；
     - `win32`：**固定调用 Windows PowerShell 5.1**（`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，兜底 `powershell.exe`，不使用已移除 WinRT 类型加载能力的 `pwsh.exe`），使用内置已注册 `AppUserModelID`（`{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`）调用 `ToastNotificationManager`，正文经 JS XML 转义后通过环境变量（`CMEM_TOAST_TITLE` / `CMEM_TOAST_SUBTITLE` / `CMEM_TOAST_BODY`）传递，脚本经 UTF-16LE Base64 `-EncodedCommand` 执行并附加 `windowsHide: true`；
     - `linux`：探测 `notify-send` 并以参数数组调用。
  3. **无桌面会话/无通知工具 vs 真实发送失败**：
     - 明确识别无通道/无桌面环境（Linux 缺少 `notify-send` 或无 `DISPLAY`/`WAYLAND_DISPLAY`；Windows 处于非交互服务会话 `SESSIONNAME === "Services"` 或 CI 环境变量 `CI=true`/`GITHUB_ACTIONS=true`）：
       - `strict: false`（`runMonitorOnce` 默认）：返回 `{ delivered: false, skipped: false, degraded: true, reason }`，`runMonitorOnce` 记录 `[WARN] 通知降级为仅日志` 并继续正常落盘，不阻断监控主循环；
       - `strict: true`（`monitor test-notify` 且 `notifyMode !== "none"`）：直接抛错，CLI 输出原因并以退出码 `1` 退出；
     - 在具备桌面通道的环境下实际调用失败（如 `osascript` / PowerShell Toast 返回非零退出码）：无论 `strict` 取值一律**抛错**，由此 100% 保持既有 `runMonitorOnce` 告警发送失败时回滚 `status`/`lastAlertAt`/`lastAlertSignature` 供下轮重试的契约，也确保 `monitor test-notify` 失败时返回退出码 `1`。

---

### 5.3 统一单入口 CLI（`bin/claude-mem-patches.mjs`）

支持全局选项 `--help` / `-h` 与 `--version` / `-v`，以及 6 组子命令：

| 子命令 | 作用 | 核心选项 | 退出码 |
|---|---|---|---|
| `status` | 扫描本机所有 `worker-service.cjs`、自动补丁暂停状态与当前策略状态（只读） | `--relay`、`--data-dir`、`--claude-dir`、`--json` | `0` 正常，`1` 执行错误，`2` 存在不兼容目标 |
| `apply` | 备份原版并应用补丁，解除 `restore` 留下的自动补丁暂停状态 | `--restart`、`--force-restart`、`--relay`、`--data-dir`、`--claude-dir`、`--json` | `0` 成功，`1` 错误/撞锁/重启失败，`2` 存在不兼容目标 |
| `restore` | 按 `manifest.json` 校验哈希并还原原版，默认置 `autoPatchPaused = true` | `--restart`、`--force`、`--force-restart`、`--keep-auto-patch`、`--data-dir`、`--claude-dir`、`--json` | `0` 成功，`1` 错误或重启失败 |
| `monitor status` | 只读采集健康快照 + 补丁状态 + 计划告警动作 | `--relay`、`--data-dir`、`--claude-dir`、`--json` | `0` 正常，`1` 错误 |
| `monitor run` | 执行一轮完整巡检（自动补丁 + 健康检查 + 通知 + 状态保存 + 日志轮转） | `--relay`、`--notify <auto\|none>`、`--no-auto-patch`、`--log-file <path>`、`--data-dir`、`--claude-dir`、`--json` | `0` 正常，`1` 错误 |
| `monitor test-notify` | 发送一条平台原生测试通知（`--notify none` 时仅确认禁用状态；其余模式使用 `strict: true`） | `--notify <auto\|none>`、`--json` | `0` 成功，`1` 发送失败或无桌面通道 |
| `deploy` | 按固定 5 文件白名单原子镜像运行脚本到 `<dataDir>/scripts/` | `--dry-run`、`--data-dir`、`--json` | `0` 成功，`1` 错误 |
| `schedule install` | 先执行 `deploy`（可用 `--no-deploy` 跳过），再安装并启用 OS 定时巡检任务 | `--interval <sec>`（默认 60，最小 60）、`--no-deploy`、`--relay`、`--notify <auto\|none>`、`--no-auto-patch`、`--node-path <path>`、`--launcher <vbs\|conhost\|direct>`（仅 Windows 有效）、`--dry-run`、`--data-dir`、`--claude-dir`、`--json` | `0` 成功，`1` 失败或不支持平台 |
| `schedule uninstall` | 停止并移除 OS 定时巡检任务（不动补丁、备份与状态文件） | `--dry-run`、`--data-dir`、`--json` | `0` 成功，`1` 失败 |
| `schedule status` | 查看定时任务是否已安装、运行态（已加载/Ready/Running/上次退出码）、Node 路径、脚本路径与配置参数 | `--data-dir`、`--json` | `0` 正常，`1` 查询失败 |

#### 参数与输出约定

- 默认输出面向终端用户的简洁中文摘要；传入 `--json` 时向 `stdout` 输出稳定结构化 JSON。
- `--log-file <path>` 契约：传入 `--log-file` 时，`health-monitor.mjs` / `monitor run` 先执行 `rotateLogIfNeeded(logFile)`，再将运行日志与错误日志**仅追加写入 `<path>`**（不重复写入 `stderr`）；若同时传入 `--json`，JSON 摘要仍输出到 `stdout`。
- 非法子命令或非法参数（如非法 `--relay`、空 `--relay ""`、`--interval < 60`、非 Windows 传入 `--launcher`、未知选项）打印明确中文错误和用法说明并以退出码 `1` 退出。
- 目录优先级：CLI `--data-dir` > `CLAUDE_MEM_DATA_DIR` > `~/.claude-mem`；CLI `--claude-dir` > `CLAUDE_CONFIG_DIR` > `~/.claude`。

---

### 5.4 白名单部署与双平台定时巡检（`scripts/lib/scheduler.mjs`）

#### 白名单镜像 `deployRuntimeScripts`

仅允许同步后台运行实际依赖的以下 **5 个相对路径**（从仓库 `scripts/` 到 `<dataDir>/scripts/`）：

1. `patch-worker-cache-key.mjs`
2. `health-monitor.mjs`
3. `lib/platform.mjs`
4. `lib/relay-policy.mjs`
5. `lib/run-hidden.vbs`

部署规则：
- 逐文件对比源与目标 SHA-256，内容一致则标记 `unchanged` 不重写；
- 有变更时采用 `atomicReplaceFile` 原子替换，防止后台巡检读到半截文件；
- 绝不遍历删除目标目录中的其他文件，确保用户放在 `~/.claude-mem/scripts/` 下的其他自定义脚本不受任何影响。

#### 定时任务与自定义 Relay 生效边界

- `schedule install` 若解析出非默认 `relayPolicy`（无论来自 CLI `--relay` 还是环境变量 `CLAUDE_MEM_RELAY_ORIGINS`），自动把规范化后的 `--relay <origins>` 固化写入定时任务参数，不依赖后台进程继承交互式 shell 环境变量；
- 已启用后台监控时，后续若需变更自定义 Relay 地址，必须重新执行 `claude-mem-patches schedule install --relay <新地址>` 同步后台策略（否则下一轮定时巡检仍会按旧任务参数切回原策略），此边界在 CLI 输出和 `README.md` 中明确提示。

#### macOS `LaunchAgent`

- 路径：`~/Library/LaunchAgents/com.claude-mem.health-monitor.plist`；
- Label 严格保持 `com.claude-mem.health-monitor`，覆盖旧 plist 时可平滑接管已有任务；
- `ProgramArguments`：`[stableNodePath, "<dataDir>/scripts/health-monitor.mjs", "--log-file", "<dataDir>/logs/health-monitor.log", ...可选 --relay / --notify / --no-auto-patch / --data-dir / --claude-dir]`；
- `EnvironmentVariables`：写入 `HOME` 与 `PATH`（`stableNodePath` 所在目录 + `/usr/bin:/bin:/usr/sbin:/sbin` 去重拼接）；
- `StandardErrorPath` 独立设为 `<dataDir>/logs/health-monitor.stderr.log`（仅捕获 Node 启动期致命错误，不与 `--log-file` 共享同一路径，彻底消除日志重复写入与轮转 fd 竞争）；
- 启停流程：`launchctl bootout gui/<uid>/com.claude-mem.health-monitor`（不存在时忽略）→ `launchctl enable gui/<uid>/com.claude-mem.health-monitor` → `launchctl bootstrap gui/<uid> <plistPath>`（针对 macOS 卸载落盘异步引发的偶发 `Input/output error` 做最多 2 次 200ms 退避重试）；
- 状态查询（`schedule status`）：用 `/usr/bin/plutil -convert json -o - <plistPath>` 读取 plist 配置，用 `launchctl print gui/<uid>/com.claude-mem.health-monitor` 检查 `loaded`、运行状态、上次退出码与运行次数。

#### Windows Task Scheduler

- 任务名：`ClaudeMemHealthMonitor`；
- XML 编码：UTF-16LE 带 BOM（`\uFEFF`），声明 `<?xml version="1.0" encoding="UTF-16"?>`；
- 非管理员普通用户兼容配置：
  - `<Principal id="Author">` 显式写入当前用户 `<UserId>`（`DOMAIN\User` 或 `os.userInfo().username`）、`<LogonType>InteractiveToken</LogonType>` 与 `<RunLevel>LeastPrivilege</RunLevel>`；
  - 触发器：
    1. `<LogonTrigger>`：显式绑定同一 `<UserId>`（避免请求“所有用户登录触发”导致普通用户 `Access is denied`），挂载 `<Repetition><Interval>...</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>`；
    2. `<TimeTrigger>`：`<StartBoundary>` 设为安装时刻后 1 分钟的本地 ISO 8601 时间（带本地时区偏移，如 `2026-12-10T21:50:00+08:00`），挂载相同 `<Repetition>`，确保安装后立即生效而无需重登；
  - 间隔格式：`interval >= 60`，整分钟写 `PT<N>M`，否则写 `PT<interval>S`；
  - 运行策略：`<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`、`<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`、`<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`、`<Hidden>true</Hidden>`、`<StartWhenAvailable>true</StartWhenAvailable>`、`<ExecutionTimeLimit>PT5M</ExecutionTimeLimit>`；
- 三种启动器（可执行路径基于 `process.env.SystemRoot || "C:\\Windows"` 拼接 `System32\...`，全部配置通过命令行参数传入）：
  - `vbs`（默认）：`Command = <SystemRoot>\System32\wscript.exe`，`Arguments = //B //NoLogo "<dataDir>\scripts\lib\run-hidden.vbs" "<nodePath>" "<dataDir>\scripts\health-monitor.mjs" --log-file "<dataDir>\logs\health-monitor.log" ...`；`run-hidden.vbs` 安全转义参数双引号后以窗口样式 `0`（隐藏）同步执行并透出退出码；
  - `conhost`：`Command = <SystemRoot>\System32\conhost.exe`，`Arguments = --headless "<nodePath>" "<dataDir>\scripts\health-monitor.mjs" --log-file ...`；
  - `direct`：`Command = <nodePath>`，`Arguments = "<dataDir>\scripts\health-monitor.mjs" --log-file ...`（仅调试用）；
- 安装/卸载/状态查询：
  - 安装：`schtasks.exe /Create /TN "ClaudeMemHealthMonitor" /XML "<tmpXmlPath>" /F`（用后立即清理临时 XML）；
  - 卸载：`schtasks.exe /Delete /TN "ClaudeMemHealthMonitor" /F`；
  - 状态查询：用 `schtasks.exe /Query /TN "ClaudeMemHealthMonitor" /XML` 解析配置参数，并通过 UTF-8 PowerShell 执行 `Get-ScheduledTask` + `Get-ScheduledTaskInfo | ConvertTo-Json -Compress` 获取跨系统语言一致的运行态（`state`、`lastRunTime`、`lastTaskResult`、`nextRunTime`）。

#### Linux / 其他平台

- `schedule install` 不尝试写入系统计划任务，返回退出码 `1` 并打印可直接粘贴到 `crontab -e` 的一行示例命令；
- `schedule status` 返回 `supported: false` 与退出码 `0`。

---

## 6. 测试策略、双平台 CI 与平滑迁移

### 6.1 测试覆盖

全部通过 `npm test`（`node --test test/*.test.mjs`）运行，零外部依赖：

1. **继承测试**：
   - `test/patch-worker-cache-key.test.mjs`：保留全部既有 **7** 组核心用例（692 行，覆盖词法扫描、精准注入与零误伤、混淆变量名适应、结构变化与上游自带 `prompt_cache_key` 识别、旧版 `v2` 升级、锁并发、备份篡改拒绝、还原暂停等），将内联示例模型名替换为通用占位名（如 `example-model`），并适配 `win32` 下的进程探查 mock；
   - `test/health-monitor.test.mjs`：保留全部既有 **17** 组用例（686 行，覆盖健康状态机、连续失败/积压卡死/抖动、日志扫描与脱敏、`osascript` 安全传参、通知失败回退、补丁联调与还原暂停），同步将第 33 行示例模型名替换为通用占位名（如 `example-model`），并将测试 `redactSecrets` 所用的模拟密钥样本改为分段拼接构造（不改变断言内容，避免与静态隐私扫描冲突）。
2. **新增测试**：
   - `test/relay-policy.test.mjs`：默认等价 `v3` 字节验证、自定义多 origin/端口范围/IPv6/默认端口（80/443）、空参数与空环境变量区分、非法输入拒绝（路径/查询串/凭据/超大端口范围/正则注入字符）、防 `localhost:10100.evil.com` / `@evil.com` / `:101000` 绕过、`default <-> custom` 策略切换基于 `.bak` 自动重打、损坏文件拒绝 `policy_changed`、缺 `.bak` 降级 `incompatible`；
   - `test/platform.test.mjs`：POSIX 与 Windows 双格式命令行解析（含引号/空格/UNC/相对路径拒绝）、Windows PowerShell UTF-8 探查与超时保护 `pendingRestart`、双平台 Bun 与稳定 Node（校验 `>= 20`）发现、Windows `PATH`/`Path` 大小写合并去重、`atomicReplaceFile` 重试与失败清理、Windows 全链路 `normalizePathKey` 去重与清单更新、WinRT Toast（5.1 宿主 + AUMID + XML 转义）与 `strict`/降级分流、5 MB 日志轮转；
   - `test/scheduler.test.mjs`：macOS plist XML 生成与独立 `stderr` 路径、Windows Task Scheduler UTF-16LE BOM XML（`<UserId>` + `LeastPrivilege` + `<LogonTrigger>` + `<TimeTrigger>` + `PT<N>M` + `vbs`/`conhost`/`direct` 三模式）、`--interval < 60` 拒绝、非 Windows `--launcher` 拒绝、`deploy` 5 文件白名单与同目录无关脚本零触碰验证、Linux 降级提示；
   - `test/cli.test.mjs`：通过子进程运行 `bin/claude-mem-patches.mjs` 全部子命令与 `--help`/`--version`（全隔离 `tmpHome`），核验人类可读输出、`--json` 输出、`--log-file` 独立写入、错误参数校验与 `0/1/2` 退出码；
   - `test/sanitized.test.mjs`：扫描仓库内所有跟踪文本文件，禁止真实本机用户路径（允许 `demo`/`test`/`user`/`example`/`alice`/`runner`/`runneradmin` 示例用户名）、常见真实密钥前缀与私有模型名；全仓零文件豁免。

### 6.2 双平台 CI（`.github/workflows/ci.yml`）

- 触发：`push`（`main`）、`pull_request`、`workflow_dispatch`；
- 矩阵：`os: [macos-latest, windows-latest]` × `node: [20, 22]`；
- 步骤：检出 → Setup Node → `node --version` → `npm test` → CLI 冒烟验证（`--help`、`--version`、临时隔离目录 `status --json`、`deploy --dry-run --json`、`schedule install --dry-run --json`）。

### 6.3 已有 macOS 环境零停机迁移流程

在公开仓库完成测试、审查、推送且 GitHub Actions 双平台 CI 全绿后，已有本地脚本环境按以下顺序平滑迁移：

1. 在仓库目录执行 `node bin/claude-mem-patches.mjs deploy` 将 5 个运行文件原子镜像至 `~/.claude-mem/scripts/`（不触碰同目录其他自定义脚本）；
2. 执行 `node bin/claude-mem-patches.mjs schedule install` 更新 `~/Library/LaunchAgents/com.claude-mem.health-monitor.plist`（从旧版硬编码具体小版本 Node 路径升级为稳定 shim 路径 + `--log-file` + 独立 `stderr` 日志）；
3. 执行 `node bin/claude-mem-patches.mjs status --json`、`monitor status --json` 与 `schedule status --json`，核验所有已发现的 `worker-service.cjs` 均为 `patched`、SHA-256 与现有 `v3` 一致、正在运行的 worker PID 未变化（零停机）且定时任务处于已加载状态。

---

## 7. 留给实施阶段决定的事项

以下实现细节不在 Spec 中过度锁死，交由实现计划与编码阶段落地：

- CLI 人类可读终端文案的具体排版缩进与状态标签样式；
- `run-hidden.vbs` 的内部变量命名细节；
- `README.md` 的章节编排与示例命令详略程度（需满足 `shuorenhua` `minimal` 要求并给出 macOS + Windows 完整命令）。
