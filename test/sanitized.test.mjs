import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_EXAMPLE_USERS = new Set([
  "demo",
  "test",
  "user",
  "example",
  "alice",
  "runner",
  "runneradmin",
]);

const ALLOWED_CLAUDE_MEM_SCRIPTS = new Set([
  "patch-worker-cache-key.mjs",
  "patch-worker-cache-key.test.mjs",
  "health-monitor.mjs",
  "health-monitor.test.mjs",
  "custom-hook.mjs",
  "helper.mjs",
]);

const SKIP_DIRS = new Set([".git", "node_modules", ".superpowers", "coverage"]);

const POSIX_USER_PATH_RE = /\/Users\/([^\s/"'`\\<>$,;:|()[\]]+)/g;
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\([^\s/"'`\\<>$,;:|()[\]]+)/g;
const SECRET_LITERAL_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|ocx_data_[A-Za-z0-9_-]{8,})\b/g;
const BEARER_LITERAL_RE = /\bBearer\s+(?!\*\*\*|\$\{|<)[A-Za-z0-9._-]{12,}\b/g;
const BACKUP_SUFFIX_RE = /\.before-restore-\d+/g;
const SIBLING_SCRIPT_RE = /\.claude-mem[/\\]scripts[/\\]([A-Za-z0-9._-]+\.mjs)\b/g;
const INTERNAL_MODEL_RE = /\bgpt-\d+\.\d+-(?!mini\b|nano\b|turbo\b|pro\b)[a-z][a-z0-9-]*\b/gi;

// 判断用户名片段是否为模板占位符或允许的示例用户名。
function isAllowedUserToken(user) {
  if (!user) return true;
  if (user.startsWith("<") || user.startsWith("$") || user.startsWith("{")) return true;
  if (user === "..." || user === "…" || user === "*") return true;
  return ALLOWED_EXAMPLE_USERS.has(user.toLowerCase());
}

/**
 * 扫描单份文本中的个人路径、密钥字面量与非公开产物引用。
 * @param {string} text 文件文本内容。
 * @param {string} [relPath] 相对路径，仅用于结果标识。
 * @returns {Array<{rule: string, match: string, relPath: string}>}
 */
export function scanTextForSensitivePatterns(text, relPath = "") {
  const findings = [];

  for (const match of text.matchAll(POSIX_USER_PATH_RE)) {
    if (!isAllowedUserToken(match[1])) {
      findings.push({ rule: "personal_posix_path", match: match[0], relPath });
    }
  }

  for (const match of text.matchAll(WIN_USER_PATH_RE)) {
    if (!isAllowedUserToken(match[1])) {
      findings.push({ rule: "personal_windows_path", match: match[0], relPath });
    }
  }

  for (const match of text.matchAll(SECRET_LITERAL_RE)) {
    findings.push({ rule: "secret_literal", match: match[0], relPath });
  }

  for (const match of text.matchAll(BEARER_LITERAL_RE)) {
    findings.push({ rule: "bearer_literal", match: match[0], relPath });
  }

  for (const match of text.matchAll(BACKUP_SUFFIX_RE)) {
    findings.push({ rule: "backup_restore_suffix", match: match[0], relPath });
  }

  for (const match of text.matchAll(SIBLING_SCRIPT_RE)) {
    if (!ALLOWED_CLAUDE_MEM_SCRIPTS.has(match[1])) {
      findings.push({ rule: "unexpected_sibling_script", match: match[0], relPath });
    }
  }

  for (const match of text.matchAll(INTERNAL_MODEL_RE)) {
    findings.push({ rule: "internal_model_codename", match: match[0], relPath });
  }

  return findings;
}

// 递归收集目录内所有文件路径，供无 .git 目录时兜底使用。
function walkFilesFallback(dirPath, rootDir = dirPath, acc = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFilesFallback(path.join(dirPath, entry.name), rootDir, acc);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".log") || entry.name === ".DS_Store") continue;
    acc.push(path.relative(rootDir, path.join(dirPath, entry.name)));
  }
  return acc;
}

// 优先通过 git ls-files 列出已跟踪和未忽略的新增文件。
function listRepoFiles(repoRoot) {
  if (fs.existsSync(path.join(repoRoot, ".git"))) {
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: repoRoot, encoding: "utf8", windowsHide: true },
    );
    return out.split("\0").filter(Boolean);
  }
  return walkFilesFallback(repoRoot);
}

// 判断缓冲区是否为文本文件（排除含空字节的二进制文件）。
function isLikelyTextBuffer(buf) {
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

test("脱敏扫描器检出真实路径、密钥实值、备份后缀、非本项目脚本与私有模型名", () => {
  const badPosix = ["/", "Users", "/", "realperson", "/project/app.mjs"].join("");
  const badWinAscii = ["C:", "Users", "RealPerson", "file.cjs"].join("\\");
  const badWinUnicode = ["C:", "Users", "测试用户", "file.cjs"].join("\\");
  const badSk = ["sk", "1234567890abcdef"].join("-");
  const badAiza = ["AIza", "SyAbCdEf12345678"].join("");
  const badOcx = ["ocx_data", "1234567890abcdef"].join("_");
  const badBearer = ["Bearer ", "secretToken123456"].join("");
  const badBackup = ["script.mjs.before-restore-", "20261209034824910"].join("");
  const badSibling = ["~/.claude-mem/scripts/", "private-helper", ".mjs"].join("");
  const badModel = ["gpt", "-6.1-", "codename"].join("");

  assert.equal(scanTextForSensitivePatterns(badPosix).some((f) => f.rule === "personal_posix_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinAscii).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinUnicode).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badSk).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badAiza).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badOcx).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBearer).some((f) => f.rule === "bearer_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBackup).some((f) => f.rule === "backup_restore_suffix"), true);
  assert.equal(scanTextForSensitivePatterns(badSibling).some((f) => f.rule === "unexpected_sibling_script"), true);
  assert.equal(scanTextForSensitivePatterns(badModel).some((f) => f.rule === "internal_model_codename"), true);
});

test("脱敏扫描器放行白名单示例路径、脱敏正则枚举与允许的脚本路径", () => {
  const safeText = [
    "/Users/demo/.bun/bin/bun",
    "/Users/test/work",
    "C:\\Users\\runneradmin\\AppData\\Local",
    "C:\\Users\\demo\\中文目录\\.claude\\worker-service.cjs",
    "const re = /\\b(?:ocx_data|sk|AIza)[A-Za-z0-9_-]{8,}\\b/g;",
    "Authorization: Bearer ***",
    "Authorization: `Bearer ${apiKey}`",
    "~/.claude-mem/scripts/health-monitor.mjs",
    "~/.claude-mem/scripts/patch-worker-cache-key.mjs",
    "model: gpt-4o-mini",
  ].join("\n");

  assert.deepEqual(scanTextForSensitivePatterns(safeText), []);
});

test("仓库全部跟踪与未忽略文本文件零隐私与密钥违规", () => {
  const files = listRepoFiles(REPO_ROOT);
  assert.ok(files.length > 0, "仓库中应存在可扫描文件");

  const allFindings = [];
  for (const relPath of files) {
    const absPath = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(absPath)) continue;
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) continue;
    const buf = fs.readFileSync(absPath);
    if (!isLikelyTextBuffer(buf)) continue;
    const text = buf.toString("utf8");
    allFindings.push(...scanTextForSensitivePatterns(text, relPath));
  }

  assert.deepEqual(allFindings, []);
});
