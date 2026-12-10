/**
 * 解析并校验 Relay 地址策略，生成默认兼容 v3 或带指纹的精确边界正则。
 */
import crypto from "node:crypto";

export const DEFAULT_RELAY_SPEC = "localhost:10100-10101,127.0.0.1:10100-10101";
export const DEFAULT_RELAY_URL_RE_LITERAL = "/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):1010[01](?:\\/|$)/i";

const MAX_PORT_RANGE_SPAN = 64;
const DEFAULT_ORIGINS = Object.freeze([
  "http://127.0.0.1:10100",
  "http://127.0.0.1:10101",
  "http://localhost:10100",
  "http://localhost:10101",
  "https://127.0.0.1:10100",
  "https://127.0.0.1:10101",
  "https://localhost:10100",
  "https://localhost:10101",
]);

export const DEFAULT_RELAY_POLICY = Object.freeze({
  isDefault: true,
  fingerprint: "default",
  marker: "/*cmem-relay-cache-key-v3*/",
  origins: DEFAULT_ORIGINS,
  urlRegexLiteral: DEFAULT_RELAY_URL_RE_LITERAL,
  urlRegex: /^https?:\/\/(?:localhost|127\.0\.0\.1):1010[01](?:\/|$)/i,
  cliSpec: "",
});

// 转义正则元字符（含 IPv6 方括号与斜杠外的特殊字符）。
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 校验并解析单个端口号。
function parsePortNumber(text, rawToken) {
  if (!/^[1-9]\d{0,4}$/.test(text)) {
    throw new Error(`Relay 端口非法: ${rawToken}`);
  }
  const num = Number.parseInt(text, 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Relay 端口超出范围（1-65535）: ${rawToken}`);
  }
  return num;
}

// 校验经 new URL() 归一化后的主机名，拦截通配符、空标签与 Shell/正则元字符。
function assertValidHostname(hostname, rawToken) {
  if (!hostname) {
    throw new Error(`Relay 主机名不能为空: ${rawToken}`);
  }
  if (hostname.startsWith("[")) {
    if (!/^\[[0-9a-f:]+\]$/.test(hostname)) {
      throw new Error(`Relay IPv6 主机名非法: ${rawToken}`);
    }
    return;
  }
  const cleanHost = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  if (!cleanHost || cleanHost.length > 253 || cleanHost.endsWith(".")) {
    throw new Error(`Relay 主机名格式非法: ${rawToken}`);
  }
  const labels = cleanHost.split(".");
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      throw new Error(`Relay 主机名包含非法字符或空标签: ${rawToken}`);
    }
  }
}

// 将单条 Relay 规格拆分为已通过 new URL() 校验的标准 origin 列表。
function expandRelayToken(rawToken) {
  const token = rawToken.trim();
  if (!token) {
    throw new Error("Relay 地址列表中包含空项，请检查逗号分隔格式");
  }
  if (/\s/.test(token)) {
    throw new Error(`Relay 地址格式非法（不能含空白字符）: ${token}`);
  }
  if (token.includes("\\")) {
    throw new Error(`Relay 地址格式非法（不能含反斜杠）: ${token}`);
  }
  if (token.includes("@")) {
    throw new Error(`Relay 仅支持 origin，禁止包含用户名或密码凭据: ${token}`);
  }
  if (token.includes("?")) {
    throw new Error(`Relay 仅支持 origin，请去掉查询参数: ${token}`);
  }
  if (token.includes("#")) {
    throw new Error(`Relay 仅支持 origin，请去掉片段标识: ${token}`);
  }

  let protocols = ["http", "https"];
  let rest = token;

  const schemeIdx = token.indexOf("://");
  if (schemeIdx !== -1) {
    const scheme = token.slice(0, schemeIdx).toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      throw new Error(`Relay 仅支持 http 或 https 协议: ${token}`);
    }
    protocols = [scheme];
    rest = token.slice(schemeIdx + 3);
  }

  // 允许末尾单个根斜杠，拒绝任何非根路径。
  const slashIdx = rest.indexOf("/");
  if (slashIdx !== -1) {
    const tailPath = rest.slice(slashIdx);
    if (tailPath !== "/") {
      throw new Error(`Relay 仅支持 origin（协议/主机/端口），请去掉路径 ${tailPath}: ${token}`);
    }
    rest = rest.slice(0, slashIdx);
  }

  if (!rest) {
    throw new Error(`Relay 地址格式非法（缺少主机名）: ${token}`);
  }

  let hostPart = "";
  let portPart = "";

  if (rest.startsWith("[")) {
    const closeBracket = rest.indexOf("]");
    if (closeBracket === -1) {
      throw new Error(`Relay IPv6 地址格式非法: ${token}`);
    }
    hostPart = rest.slice(0, closeBracket + 1);
    const afterHost = rest.slice(closeBracket + 1);
    if (afterHost) {
      if (!afterHost.startsWith(":")) {
        throw new Error(`Relay 地址格式非法: ${token}`);
      }
      portPart = afterHost.slice(1);
      if (!portPart) {
        throw new Error(`Relay 端口不能为空: ${token}`);
      }
    }
  } else {
    const firstColon = rest.indexOf(":");
    if (firstColon === -1) {
      hostPart = rest;
    } else {
      if (rest.indexOf(":", firstColon + 1) !== -1) {
        throw new Error(`Relay 地址格式非法（IPv6 请用方括号包裹）: ${token}`);
      }
      hostPart = rest.slice(0, firstColon);
      portPart = rest.slice(firstColon + 1);
      if (!portPart) {
        throw new Error(`Relay 端口不能为空: ${token}`);
      }
    }
  }

  if (!hostPart) {
    throw new Error(`Relay 地址格式非法（缺少主机名）: ${token}`);
  }

  const ports = [];
  if (!portPart) {
    ports.push(null);
  } else if (portPart.includes("-")) {
    const rangeParts = portPart.split("-");
    if (rangeParts.length !== 2) {
      throw new Error(`Relay 端口范围格式非法: ${token}`);
    }
    const start = parsePortNumber(rangeParts[0], token);
    const end = parsePortNumber(rangeParts[1], token);
    if (start > end) {
      throw new Error(`Relay 端口范围起始端口不能大于结束端口: ${token}`);
    }
    const span = end - start + 1;
    if (span > MAX_PORT_RANGE_SPAN) {
      throw new Error(`Relay 单条端口范围超过上限（最多 ${MAX_PORT_RANGE_SPAN} 个端口）: ${token}`);
    }
    for (let p = start; p <= end; p += 1) {
      ports.push(p);
    }
  } else {
    ports.push(parsePortNumber(portPart, token));
  }

  const expanded = [];
  for (const proto of protocols) {
    for (const port of ports) {
      const candidate = port === null ? `${proto}://${hostPart}` : `${proto}://${hostPart}:${port}`;
      let parsed;
      try {
        parsed = new URL(candidate);
      } catch {
        throw new Error(`Relay 地址格式非法: ${token}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Relay 仅支持 http 或 https 协议: ${token}`);
      }
      if (parsed.username || parsed.password) {
        throw new Error(`Relay 仅支持 origin，禁止包含凭据: ${token}`);
      }
      if ((parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) {
        throw new Error(`Relay 仅支持 origin（不能含路径、查询或片段）: ${token}`);
      }
      assertValidHostname(parsed.hostname, token);
      expanded.push(parsed.origin);
    }
  }

  return expanded;
}

// 将归一化后的 origin 列表编译为精确边界锚定的线性正则。
function compileOriginsRegex(origins) {
  const branches = origins.map((origin) => {
    const url = new URL(origin);
    const proto = url.protocol.slice(0, -1);
    const escapedHost = escapeRegex(url.hostname);
    const portPattern = url.port
      ? `:${url.port}`
      : (proto === "http" ? "(?::80)?" : "(?::443)?");
    return `${proto}://${escapedHost}${portPattern}`;
  });

  const body = branches.length === 1 ? branches[0] : `(?:${branches.join("|")})`;
  const rawPattern = `^${body}(?:/|\\?|#|$)`;
  const literalPattern = rawPattern.replace(/\//g, "\\/");
  return {
    urlRegexLiteral: `/${literalPattern}/i`,
    urlRegex: new RegExp(rawPattern, "i"),
  };
}

// 比较两个有序字符串数组是否完全相同。
function isSameOriginList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// 将字符串或数组形式的原始 Relay 参数拆分为待解析片段。
function collectRawTokens(raw) {
  const parts = Array.isArray(raw) ? raw : [raw];
  const tokens = [];
  for (const item of parts) {
    if (typeof item !== "string") {
      throw new Error("Relay 地址参数必须为字符串");
    }
    const split = item.split(",");
    for (const piece of split) {
      tokens.push(piece);
    }
  }
  return tokens;
}

/**
 * 解析 Relay origin 策略并返回正则与配置指纹。
 * 默认集合直接返回与线上 v3 字节一致的默认策略对象。
 * @param {string | string[] | null | undefined} input CLI 传入的 Relay 规格。
 * @param {{ envValue?: string, explicit?: boolean }} [options] 环境变量兜底与显式传参开关。
 * @returns {{ isDefault: boolean, fingerprint: string, marker: string, origins: readonly string[], urlRegexLiteral: string, urlRegex: RegExp, cliSpec: string }}
 */
export function parseRelayPolicy(input, options = {}) {
  if (options !== undefined && options !== null && (typeof options !== "object" || Array.isArray(options))) {
    throw new Error("Relay 策略选项 options 必须为对象");
  }
  const opts = options ?? {};
  const explicit = opts.explicit === true;

  if (input !== undefined && input !== null && typeof input !== "string" && !Array.isArray(input)) {
    throw new Error("Relay 地址参数必须为字符串或字符串数组");
  }
  if (opts.envValue !== undefined && opts.envValue !== null && typeof opts.envValue !== "string") {
    throw new Error("Relay 环境变量值必须为字符串");
  }

  let rawSource = null;
  if (explicit) {
    if (input === null || input === undefined) {
      throw new Error("显式指定 --relay 时不能为空，请提供至少一个 Relay origin");
    }
    if (Array.isArray(input) && input.length === 0) {
      throw new Error("显式指定 --relay 时不能为空，请提供至少一个 Relay origin");
    }
    if (typeof input === "string" && !input.trim()) {
      throw new Error("显式指定 --relay 时不能为空，请提供至少一个 Relay origin");
    }
    rawSource = input;
  } else {
    const hasInput = Array.isArray(input)
      ? input.length > 0
      : (typeof input === "string" && input.trim().length > 0);
    if (hasInput) {
      rawSource = input;
    } else if (typeof opts.envValue === "string" && opts.envValue.trim().length > 0) {
      rawSource = opts.envValue;
    } else {
      return DEFAULT_RELAY_POLICY;
    }
  }

  const tokens = collectRawTokens(rawSource);
  if (tokens.length === 0) {
    throw new Error("Relay 地址不能为空");
  }

  const originSet = new Set();
  for (const token of tokens) {
    for (const origin of expandRelayToken(token)) {
      originSet.add(origin);
    }
  }

  const origins = [...originSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (isSameOriginList(origins, DEFAULT_ORIGINS)) {
    return DEFAULT_RELAY_POLICY;
  }

  const fingerprint = crypto
    .createHash("sha256")
    .update(origins.join("\n"), "utf8")
    .digest("hex")
    .slice(0, 8);
  const { urlRegexLiteral, urlRegex } = compileOriginsRegex(origins);

  return Object.freeze({
    isDefault: false,
    fingerprint,
    marker: `/*cmem-relay-cache-key-v3:cfg-${fingerprint}*/`,
    origins: Object.freeze(origins),
    urlRegexLiteral,
    urlRegex,
    cliSpec: origins.join(","),
  });
}

/**
 * 将策略对象转为可传入 --relay 的规范字符串。
 * @param {{ isDefault?: boolean, cliSpec?: string, origins?: readonly string[] } | null | undefined} policy 策略对象。
 * @returns {string}
 */
export function formatRelayCliSpec(policy) {
  if (!policy || policy.isDefault) return "";
  if (typeof policy.cliSpec === "string" && policy.cliSpec) return policy.cliSpec;
  return Array.isArray(policy.origins) ? policy.origins.join(",") : "";
}
