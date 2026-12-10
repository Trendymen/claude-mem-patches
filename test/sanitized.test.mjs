import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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

const POSIX_USER_PATH_RE = /(?<![A-Za-z]:)\/Users\/([^\s/"'`\\<>$,;:|()[\]{}，。、；：（）【】《》“”‘’！？]+)/g;
const WIN_USER_PATH_RE = /[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\s/"'`\\<>$,;:|()[\]{}，。、；：（）【】《》“”‘’！？]+)/gi;
const SECRET_LITERAL_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|ocx_data_[A-Za-z0-9_-]{8,})\b/g;
const BEARER_LITERAL_RE = /\bBearer\s+[A-Za-z0-9._+/=-]{12,}(?=$|[\s"'`,;)\]}，。、；：（）【】《》“”‘’！？])/gi;
const BACKUP_SUFFIX_RE = /\bbefore-restore-\d+/gi;
const SIBLING_SCRIPT_RE = /\.claude-mem(?:\\{1,2}|\/)scripts(?:\\{1,2}|\/)([^\s/"'`\\<>$,;:|()[\]{}，。、；：（）【】《》“”‘’！？]+\.mjs)(?=$|[\s/"'`\\<>$,;:|()[\]{}，。、；：（）【】《》“”‘’！？])/gi;
const INTERNAL_MODEL_RE = /\bgpt-\d+\.\d+-(?!mini(?![a-z0-9-])|nano(?![a-z0-9-])|turbo(?![a-z0-9-])|pro(?![a-z0-9-]))[a-z][a-z0-9-]*/gi;

// 判断用户名片段是否为模板占位符或允许的示例用户名。
function isAllowedUserToken(user) {
  if (!user) return true;
  if (user === "..." || user === "…" || user === "*") return true;
  if (/^%[A-Za-z0-9_]+%$/.test(user)) return true;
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
    if (!ALLOWED_CLAUDE_MEM_SCRIPTS.has(match[1].toLowerCase())) {
      findings.push({ rule: "unexpected_sibling_script", match: match[0], relPath });
    }
  }

  for (const match of text.matchAll(INTERNAL_MODEL_RE)) {
    findings.push({ rule: "internal_model_codename", match: match[0], relPath });
  }

  return findings;
}

/**
 * 按编码解码文本缓冲区，遇到二进制文件返回 null。
 * @param {Buffer} buf 文件原始字节缓冲。
 * @returns {string | null}
 */
export function decodeTextBuffer(buf) {
  if (buf.length >= 2) {
    // 识别 UTF-16LE BOM（排除 UTF-32LE 0xFF 0xFE 0x00 0x00）。
    const isUtf32Le = buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00;
    if (buf[0] === 0xff && buf[1] === 0xfe && !isUtf32Le) {
      return buf.subarray(2).toString("utf16le");
    }
    // 识别 UTF-16BE BOM，交换相邻字节对后按 UTF-16LE 解码。
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      const payload = Buffer.from(buf.subarray(2));
      const evenLen = payload.length - (payload.length % 2);
      for (let i = 0; i < evenLen; i += 2) {
        const tmp = payload[i];
        payload[i] = payload[i + 1];
        payload[i + 1] = tmp;
      }
      return payload.subarray(0, evenLen).toString("utf16le");
    }
  }

  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return null;
  }
  return buf.toString("utf8");
}

// 递归收集目录内所有文件路径，供无 .git 目录或缺少 git 命令时兜底使用。
export function walkFilesFallback(dirPath, rootDir = dirPath, acc = []) {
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

// 优先通过 git ls-files 列出已跟踪和未忽略的新增文件并去重。
export function listRepoFiles(repoRoot, execFile = execFileSync) {
  if (fs.existsSync(path.join(repoRoot, ".git"))) {
    try {
      const out = execFile(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      );
      return [...new Set(out.split("\0").filter(Boolean))];
    } catch (err) {
      if (err?.code === "ENOENT") {
        return walkFilesFallback(repoRoot);
      }
      throw err;
    }
  }
  return walkFilesFallback(repoRoot);
}

test("脱敏扫描器检出真实路径、双反斜杠、大小写变体、密钥实值、备份后缀、非本项目脚本与私有模型名", () => {
  const badPosix = ["/", "Users", "/", "realperson", "/project/app.mjs"].join("");
  const badPosixUnicode = ["/", "Users", "/", "测试用户", "/project/app.mjs"].join("");
  const badWinAscii = ["C:", "Users", "RealPerson", "file.cjs"].join("\\");
  const badWinLower = ["c:", "users", "realperson", "file.cjs"].join("\\");
  const badWinSlash = ["c:", "users", "realperson", "file.cjs"].join("/");
  const badWinJson = JSON.stringify({ p: ["C:", "Users", "RealPerson", "app.cjs"].join("\\") });
  const badWinUnicode = ["C:", "Users", "测试用户", "file.cjs"].join("\\");
  const badSk = ["sk", "1234567890abcdef"].join("-");
  const badAiza = ["AIza", "SyAbCdEf12345678"].join("");
  const badGhp = ["ghp", "1234567890abcdefghij1234"].join("_");
  const badOcx = ["ocx_data", "1234567890abcdef"].join("_");
  const badBearer = ["Bearer ", "secretToken123456"].join("");
  const badBearerLower = ["bearer ", "secretToken123456"].join("");
  const badBearerBase64 = ["Bearer ", "abc+def/ghi=123456=="].join("");
  const badBackupDot = ["script.mjs.before-restore-", "20261209034824910"].join("");
  const badBackupPlain = ["before-restore-", "20261209034824910"].join("");
  const badSibling = ["~/.claude-mem/scripts/", "private-helper", ".mjs"].join("");
  const badSiblingJson = JSON.stringify({ s: [".claude-mem", "Scripts", "私人脚本.MJS"].join("\\") });
  const badModel = ["gpt", "-6.1-", "codename"].join("");
  const badModelMiniSuffix = ["gpt", "-6.1-mini-", "codename"].join("");

  assert.equal(scanTextForSensitivePatterns(badPosix).some((f) => f.rule === "personal_posix_path"), true);
  assert.equal(scanTextForSensitivePatterns(badPosixUnicode).some((f) => f.rule === "personal_posix_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinAscii).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinLower).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinSlash).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinSlash).filter((f) => f.rule === "personal_posix_path").length, 0);
  assert.equal(scanTextForSensitivePatterns(badWinJson).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badWinUnicode).some((f) => f.rule === "personal_windows_path"), true);
  assert.equal(scanTextForSensitivePatterns(badSk).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badAiza).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badGhp).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badOcx).some((f) => f.rule === "secret_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBearer).some((f) => f.rule === "bearer_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBearerLower).some((f) => f.rule === "bearer_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBearerBase64).some((f) => f.rule === "bearer_literal"), true);
  assert.equal(scanTextForSensitivePatterns(badBackupDot).some((f) => f.rule === "backup_restore_suffix"), true);
  assert.equal(scanTextForSensitivePatterns(badBackupPlain).some((f) => f.rule === "backup_restore_suffix"), true);
  assert.equal(scanTextForSensitivePatterns(badSibling).some((f) => f.rule === "unexpected_sibling_script"), true);
  assert.equal(scanTextForSensitivePatterns(badSiblingJson).some((f) => f.rule === "unexpected_sibling_script"), true);
  assert.equal(scanTextForSensitivePatterns(badModel).some((f) => f.rule === "internal_model_codename"), true);
  assert.equal(scanTextForSensitivePatterns(badModelMiniSuffix).some((f) => f.rule === "internal_model_codename"), true);
});

test("脱敏扫描器放行白名单示例路径、占位符、中文标点紧邻、脱敏正则与允许脚本", () => {
  const safeText = [
    "/Users/demo/.bun/bin/bun",
    "/Users/test/work",
    "/Users/<name>/project",
    "/Users/${USER}/project",
    "示例路径 /Users/demo，请检查 /Users/alice。",
    "C:\\Users\\RunnerAdmin\\AppData\\Local",
    "C:\\Users\\%USERNAME%\\.claude-mem",
    "C:\\Users\\<user>\\.claude",
    JSON.stringify({ p: "C:\\Users\\demo\\中文目录\\.claude\\worker-service.cjs" }),
    "const re = /\\b(?:ocx_data|sk|AIza)[A-Za-z0-9_-]{8,}\\b/g;",
    "Authorization: Bearer ***",
    "Authorization: `Bearer ${apiKey}`",
    "~/.claude-mem/scripts/health-monitor.mjs",
    "~/.claude-mem/scripts/patch-worker-cache-key.mjs",
    JSON.stringify({ s: "C:\\Users\\demo\\.claude-mem\\scripts\\Health-Monitor.MJS" }),
    "model: gpt-4.1-mini",
    "model: gpt-5.0-pro",
  ].join("\n");

  assert.deepEqual(scanTextForSensitivePatterns(safeText), []);
});

test("decodeTextBuffer 识别 UTF-16LE/UTF-16BE 文本并跳过二进制文件", () => {
  const badPath = ["C:", "Users", "RealPerson", "task.xml"].join("\\");
  const utf16leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(badPath, "utf16le")]);
  const decodedLe = decodeTextBuffer(utf16leBuf);
  assert.equal(decodedLe, badPath);
  assert.equal(scanTextForSensitivePatterns(decodedLe).some((f) => f.rule === "personal_windows_path"), true);

  // 构造 UTF-16BE BOM 缓冲区。
  const rawLe = Buffer.from(badPath, "utf16le");
  const rawBe = Buffer.alloc(rawLe.length);
  for (let i = 0; i < rawLe.length; i += 2) {
    rawBe[i] = rawLe[i + 1];
    rawBe[i + 1] = rawLe[i];
  }
  const utf16beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), rawBe]);
  const decodedBe = decodeTextBuffer(utf16beBuf);
  assert.equal(decodedBe, badPath);
  assert.equal(scanTextForSensitivePatterns(decodedBe).some((f) => f.rule === "personal_windows_path"), true);

  const binaryBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
  assert.equal(decodeTextBuffer(binaryBuf), null);
});

test("无 .git 目录或缺少 git 命令时 walkFilesFallback 正确遍历并跳过忽略目录", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sanitized-walk-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".superpowers", "sdd"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "index.mjs"), "export const ok = 1;\n");
    fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg", "ignored.mjs"), "ignored");
    fs.writeFileSync(path.join(tmpDir, ".superpowers", "sdd", "progress.md"), "ignored");
    fs.writeFileSync(path.join(tmpDir, "debug.log"), "ignored");

    const walked = listRepoFiles(tmpDir);
    assert.deepEqual(walked, [path.join("src", "index.mjs")]);

    // 存在 .git 目录但环境中缺少 git 可执行文件（ENOENT）时同样回退目录遍历。
    fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
    const enoentExec = () => {
      const err = new Error("spawn git ENOENT");
      err.code = "ENOENT";
      throw err;
    };
    assert.deepEqual(listRepoFiles(tmpDir, enoentExec), [path.join("src", "index.mjs")]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
    const text = decodeTextBuffer(buf);
    if (text === null) continue;
    allFindings.push(...scanTextForSensitivePatterns(text, relPath));
  }

  assert.deepEqual(allFindings, []);
});
