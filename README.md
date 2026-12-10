# claude-mem-patches

面向 `claude-mem` 的跨平台（macOS / Windows）运行时补丁与可选后台健康监控工具，零第三方依赖，不 fork 上游源码。

## 解决什么问题

当 `claude-mem` 使用 `openai-compatible` 协议对接本地 Relay（如 `http://localhost:10100`）时，其 `worker-service.cjs` 请求体默认不带 `prompt_cache_key`，也不带会话粘性请求头，会导致 Relay 侧无法按会话复用 Prompt 缓存。

本工具以词法定位方式向本地已安装的 `worker-service.cjs` 注入最小增量补丁：

- 仅当请求目标匹配配置的本地 Relay origin（默认 `localhost:10100-10101` 与 `127.0.0.1:10100-10101`）且当前预设未配置 `sessionHeader` 时，注入稳定 `prompt_cache_key` 并附带 `session_id` / `session-id` / `thread-id` 请求头（优先使用 `generationId`，缺失时回退请求标识）；
- 命中外部上游或其他预设时保持零改动；
- 若 `claude-mem` 未来升级导致代码结构大变或上游已自带 `prompt_cache_key`，直接跳过并报警，绝不硬改损坏文件。

## 环境要求

- Node.js `>= 20`（运行 CLI 与单测）
- macOS（支持 LaunchAgent 定时巡检与通知）或 Windows 10/11（支持 Task Scheduler 无黑窗定时巡检与 WinRT Toast 通知）
- Linux 支持手动执行 `status` / `apply` / `restore` / `deploy` / `monitor`，定时任务可按输出提示手动写入 `crontab -e`

## 快速开始

先克隆本仓库：

```bash
git clone https://github.com/Trendymen/claude-mem-patches.git
cd claude-mem-patches
```

### 1. 只打补丁（不装后台任务）

macOS / Windows（PowerShell 或 CMD）命令一致：

```bash
# 查看扫描到的 worker-service.cjs 与当前补丁状态
node bin/claude-mem-patches.mjs status

# 备份原版、应用补丁并在需要时自动重启运行中的 Worker
node bin/claude-mem-patches.mjs apply --restart
```

### 2. 加装可选后台监控与升级自动重打

当 `claude-mem` 自动升级覆盖了插件文件时，后台定时任务会在 1 分钟内自动重新打补丁并检查 Worker 与 API 健康状态。

**macOS：**

```bash
# 镜像运行脚本并安装 LaunchAgent（com.claude-mem.health-monitor）
node bin/claude-mem-patches.mjs schedule install

# 查看后台任务与健康状态
node bin/claude-mem-patches.mjs schedule status
node bin/claude-mem-patches.mjs monitor status
```

**Windows（普通用户权限即可，无需管理员）：**

```powershell
# 镜像运行脚本并安装任务计划（ClaudeMemHealthMonitor，默认 vbs 无黑窗启动器）
node bin/claude-mem-patches.mjs schedule install

# 查看任务计划运行态与健康状态
node bin/claude-mem-patches.mjs schedule status
node bin/claude-mem-patches.mjs monitor status
```

若本机企业策略限制 `wscript.exe`，可切换为无头控制台启动器：

```powershell
node bin/claude-mem-patches.mjs schedule install --launcher conhost
```

## CLI 子命令速查

| 子命令 | 说明 | 常用选项 |
|---|---|---|
| `status` | 只读扫描目标文件与策略状态 | `--relay`、`--data-dir`、`--claude-dir`、`--json` |
| `apply` | 备份原版并应用补丁，解除 `restore` 暂停 | `--restart`、`--force-restart`、`--relay`、`--json` |
| `restore` | 校验备份哈希并还原原版，默认暂停后台重打 | `--restart`、`--force`、`--force-restart`、`--keep-auto-patch`、`--json` |
| `deploy` | 按固定 5 文件白名单同步运行脚本到 `<dataDir>/scripts/` | `--dry-run`、`--data-dir`、`--json` |
| `monitor status` | 只读采集健康快照、补丁状态与计划动作 | `--relay`、`--data-dir`、`--claude-dir`、`--json` |
| `monitor run` | 执行一轮完整巡检（补丁 + 健康 + 通知 + 日志轮转） | `--relay`、`--notify <auto\|none>`、`--no-auto-patch`、`--log-file <path>`、`--json` |
| `monitor test-notify` | 发送一条平台原生测试通知 | `--notify <auto\|none>`、`--json` |
| `schedule install` | 部署脚本并安装 OS 定时巡检任务 | `--interval <sec>`、`--no-deploy`、`--relay`、`--notify`、`--no-auto-patch`、`--node-path`、`--launcher`、`--dry-run`、`--json` |
| `schedule uninstall` | 停止并移除 OS 定时任务（不动补丁与备份） | `--dry-run`、`--json` |
| `schedule status` | 查看定时任务安装配置与运行态 | `--data-dir`、`--json` |

### 退出码约定

- `0`：执行成功或检查正常
- `1`：参数错误、执行出错、撞锁或测试通知发送失败
- `2`：`status` 或 `apply` 检测到结构不兼容的 `worker-service.cjs`

### 目录优先级

- 数据目录：`--data-dir` > `CLAUDE_MEM_DATA_DIR` > `~/.claude-mem`
- Claude 目录：`--claude-dir` > `CLAUDE_CONFIG_DIR` > `~/.claude`

## 自定义 Relay 地址

默认策略匹配 `localhost:10100-10101` 与 `127.0.0.1:10100-10101`。如需覆盖其他本地或内网 Relay 端口，可通过 `--relay`（可重复传入或逗号分隔）或环境变量 `CLAUDE_MEM_RELAY_ORIGINS` 指定：

```bash
# 单个端口或端口范围
node bin/claude-mem-patches.mjs apply --restart --relay "http://127.0.0.1:18080-18082"

# 多个地址（支持 http/https、IPv6 与默认端口）
node bin/claude-mem-patches.mjs apply --restart \
  --relay "http://127.0.0.1:18080" \
  --relay "http://[::1]:18081"
```

策略切换直接基于原始 `.bak` 备份重打并校验原版哈希；切回默认地址时可还原出与默认 `v3` 完全一致的补丁内容。

> **注意**：若已安装后台定时巡检（`schedule install`），定时任务会把安装时的 `--relay` 固化到任务参数中。后续修改 Relay 地址后，请同步重新运行：
>
> ```bash
> node bin/claude-mem-patches.mjs schedule install --relay "<新的 Relay 地址>"
> ```
>
> 否则下一轮后台巡检仍会按旧任务参数把补丁切回原策略。

## 安全回滚与白名单隔离

- **首次备份 + 哈希清单**：首次打补丁前将原版保存到 `<dataDir>/backups/worker-patches/`，并在 `manifest.json` 记录原版与补丁后 SHA-256；补丁写入前先经过 `node --check` 语法校验，再原子替换目标文件。
- **还原自动暂停**：执行 `restore --restart` 会先校验备份哈希再还原原版，并写入 `auto-patch-control.json` 暂停后台自动重打，避免刚还原就被下一分钟的定时任务覆盖；之后再次手动执行 `apply` 会自动解除暂停。
- **5 文件白名单部署**：`deploy` 仅同步后台运行所需的 5 个文件（`patch-worker-cache-key.mjs`、`health-monitor.mjs`、`lib/platform.mjs`、`lib/relay-policy.mjs`、`lib/run-hidden.vbs`），绝不扫描或删除 `<dataDir>/scripts/` 中用户自己的其他脚本。

## 卸载与平滑迁移

### 卸载定时任务并还原补丁

```bash
node bin/claude-mem-patches.mjs schedule uninstall
node bin/claude-mem-patches.mjs restore --restart
```

### 已有 macOS 本地脚本环境零停机迁移

若此前已按旧版手动放置 `~/.claude-mem/scripts/` 脚本并启用了 `com.claude-mem.health-monitor` LaunchAgent，默认策略与线上 `v3` 补丁字节一致，按以下顺序可直接平滑接管而不重启运行中的 Worker：

```bash
node bin/claude-mem-patches.mjs deploy
node bin/claude-mem-patches.mjs schedule install
node bin/claude-mem-patches.mjs status --json
node bin/claude-mem-patches.mjs monitor status --json
node bin/claude-mem-patches.mjs schedule status --json
```

## 开发与测试

仓库测试全部使用 Node 内置 `node:test`，无外部依赖，同时包含全仓隐私与密钥脱敏扫描（`test/sanitized.test.mjs`）：

```bash
npm test
```
