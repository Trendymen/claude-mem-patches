import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  DEFAULT_RELAY_POLICY,
  DEFAULT_RELAY_SPEC,
  DEFAULT_RELAY_URL_RE_LITERAL,
  formatRelayCliSpec,
  parseRelayPolicy,
} from "../scripts/lib/relay-policy.mjs";

test("默认策略与线上 v3 正则和标记保持字节一致", () => {
  assert.equal(DEFAULT_RELAY_SPEC, "localhost:10100-10101,127.0.0.1:10100-10101");
  assert.equal(
    DEFAULT_RELAY_URL_RE_LITERAL,
    "/^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1):1010[01](?:\\/|$)/i",
  );

  for (const policy of [
    parseRelayPolicy(),
    parseRelayPolicy(null),
    parseRelayPolicy(undefined, { envValue: "   " }),
    parseRelayPolicy("  ", { envValue: "" }),
  ]) {
    assert.equal(policy, DEFAULT_RELAY_POLICY);
    assert.equal(policy.isDefault, true);
    assert.equal(policy.fingerprint, "default");
    assert.equal(policy.marker, "/*cmem-relay-cache-key-v3*/");
    assert.equal(policy.urlRegexLiteral, DEFAULT_RELAY_URL_RE_LITERAL);
    assert.equal(policy.cliSpec, "");
    assert.equal(formatRelayCliSpec(policy), "");
  }

  assert.equal(DEFAULT_RELAY_POLICY.urlRegex.test("http://localhost:10100/v1/chat/completions"), true);
  assert.equal(DEFAULT_RELAY_POLICY.urlRegex.test("https://127.0.0.1:10101"), true);
  assert.equal(DEFAULT_RELAY_POLICY.urlRegex.test("http://localhost:10102/v1"), false);
  assert.equal(DEFAULT_RELAY_POLICY.urlRegex.test("http://localhost:10100.evil.com/v1"), false);
});

test("显式传入与默认集合等价的规格时归一化为默认策略", () => {
  const equiv = parseRelayPolicy(
    ["127.0.0.1:10101", "LOCALHOST:10100-10101", "127.0.0.1:10100"],
    { explicit: true },
  );
  assert.equal(equiv, DEFAULT_RELAY_POLICY);
  assert.equal(equiv.isDefault, true);
  assert.equal(equiv.fingerprint, "default");
  assert.equal(equiv.cliSpec, "");
});

test("显式空参数或空段必须报错，环境变量非空时生效", () => {
  assert.throws(() => parseRelayPolicy("", { explicit: true }), /Relay/);
  assert.throws(() => parseRelayPolicy("   ", { explicit: true }), /Relay/);
  assert.throws(() => parseRelayPolicy([], { explicit: true }), /Relay/);
  assert.throws(() => parseRelayPolicy("http://localhost:10100,", { explicit: true }), /空/);
  assert.throws(() => parseRelayPolicy(["http://localhost:10100", ""], { explicit: true }), /空/);
  assert.throws(() => parseRelayPolicy(undefined, { envValue: "http://localhost:10100," }), /空/);

  const fromEnv = parseRelayPolicy(undefined, { envValue: "http://127.0.0.1:20200" });
  assert.equal(fromEnv.isDefault, false);
  assert.deepEqual(fromEnv.origins, ["http://127.0.0.1:20200"]);
});

test("自定义多 origin、端口范围、IPv6 与默认端口生成精确边界正则并防绕过", () => {
  const policy = parseRelayPolicy(
    "http://10.0.0.5:8080-8082,https://RELAY.Example.COM,http://[::1]:10100,http://plain.example.com:80",
    { explicit: true },
  );

  assert.equal(policy.isDefault, false);
  assert.match(policy.fingerprint, /^[a-f0-9]{8}$/);
  assert.equal(policy.marker, `/*cmem-relay-cache-key-v3:cfg-${policy.fingerprint}*/`);
  assert.deepEqual(policy.origins, [
    "http://10.0.0.5:8080",
    "http://10.0.0.5:8081",
    "http://10.0.0.5:8082",
    "http://[::1]:10100",
    "http://plain.example.com",
    "https://relay.example.com",
  ]);
  assert.equal(policy.cliSpec, policy.origins.join(","));
  assert.equal(formatRelayCliSpec(policy), policy.origins.join(","));

  // 合法匹配（含默认端口 80/443 带与不带端口、查询串、IPv6）。
  assert.equal(policy.urlRegex.test("http://10.0.0.5:8080/v1/chat/completions"), true);
  assert.equal(policy.urlRegex.test("http://10.0.0.5:8081?x=1"), true);
  assert.equal(policy.urlRegex.test("http://10.0.0.5:8082#frag"), true);
  assert.equal(policy.urlRegex.test("https://relay.example.com/v1"), true);
  assert.equal(policy.urlRegex.test("https://relay.example.com:443/v1"), true);
  assert.equal(policy.urlRegex.test("http://plain.example.com/v1"), true);
  assert.equal(policy.urlRegex.test("http://plain.example.com:80/v1"), true);
  assert.equal(policy.urlRegex.test("http://[::1]:10100/v1/chat/completions"), true);

  // 攻击与边界绕过必须全部拒绝。
  assert.equal(policy.urlRegex.test("http://10.0.0.5:8080.evil.com/v1"), false);
  assert.equal(policy.urlRegex.test("http://10.0.0.5:8080@evil.com/v1"), false);
  assert.equal(policy.urlRegex.test("http://10.0.0.5:80800/v1"), false);
  assert.equal(policy.urlRegex.test("http://evil.com/http://10.0.0.5:8080"), false);
  assert.equal(policy.urlRegex.test("https://10.0.0.5:8080/v1"), false);
  assert.equal(policy.urlRegex.test("http://relay.example.com/v1"), false);
  assert.equal(policy.urlRegex.test("http://[::1]:10101/v1"), false);

  // 在无 URL 全局对象的裸 V8 沙箱内，编译出的正则字面量也必须可直接求值且行为一致。
  const sandbox = {};
  const compiledInVm = vm.runInNewContext(`(${policy.urlRegexLiteral})`, sandbox);
  assert.equal(compiledInVm.test("http://10.0.0.5:8080/v1"), true);
  assert.equal(compiledInVm.test("http://[::1]:10100/v1"), true);
  assert.equal(compiledInVm.test("https://relay.example.com:443/v1"), true);
  assert.equal(compiledInVm.test("http://10.0.0.5:8080.evil.com/v1"), false);
  assert.equal(compiledInVm.test("http://10.0.0.5:8080@evil.com/v1"), false);
});

test("非法 Relay 输入（路径、反斜杠、通配符主机、Shell 字符、凭据、非法协议与端口）全部拒绝", () => {
  const invalidCases = [
    ["http://localhost:10100/v1", /路径|origin/],
    ["http://localhost//", /路径|origin/],
    ["http://localhost\\", /反斜杠/],
    ["http://localhost\\/", /反斜杠/],
    ["http://\\localhost:10100", /反斜杠/],
    ["\\localhost:10100", /反斜杠/],
    ["http://*.example.com:8080", /主机名/],
    ["http://10.0.0.*:8080", /主机名/],
    ["http://localhost.*:10100", /主机名/],
    ["http://(localhost):8080", /主机名/],
    ["http://localhost+:8080", /主机名/],
    ["http://localhost$:8080", /主机名/],
    ['http://a"b:8080', /主机名/],
    ["http://a'b:8080", /主机名/],
    ["http://a;b:8080", /主机名/],
    ["http://a&b:8080", /主机名/],
    ["http://a`b:8080", /主机名/],
    ["http://.:8080", /主机名/],
    ["http://..:8080", /主机名/],
    ["http://a..b.com:8080", /主机名/],
    ["http://-bad-.example.com:8080", /主机名/],
    ["http://localhost:10100?a=1", /查询|origin/],
    ["http://localhost:10100#top", /片段|origin/],
    ["http://u:p@localhost:10100", /凭据|origin/],
    ["ftp://localhost:10100", /协议/],
    ["http://", /非法|格式/],
    ["localhost:10101-10100", /端口范围/],
    ["localhost:10000-10064", /上限|64/],
    ["localhost:0", /端口/],
    ["localhost:080", /端口/],
    ["localhost:010100", /端口/],
    ["localhost:70000", /端口/],
    ["localhost:10100|evil.com", /非法|格式|端口/],
    ["localhost:10100/v1", /路径|origin/],
  ];

  for (const [raw, pattern] of invalidCases) {
    assert.throws(
      () => parseRelayPolicy(raw, { explicit: true }),
      pattern,
      `预期拒绝非法输入: ${raw}`,
    );
  }

  // 非法参数类型不静默回退默认策略，options 为 null 正常兜底。
  assert.throws(() => parseRelayPolicy(123), /字符串/);
  assert.throws(() => parseRelayPolicy(true), /字符串/);
  assert.throws(() => parseRelayPolicy({}), /字符串/);
  assert.throws(() => parseRelayPolicy(undefined, { envValue: 123 }), /字符串/);
  assert.throws(() => parseRelayPolicy(undefined, "bad-options"), /options/);
  assert.equal(parseRelayPolicy(undefined, null), DEFAULT_RELAY_POLICY);

  // 边界值验证：单端口区间、跨越 80/443、省略协议双展开、IDN Punycode、末尾单根斜杠与往返幂等。
  const maxSpan = parseRelayPolicy("http://127.0.0.1:10000-10063", { explicit: true });
  assert.equal(maxSpan.origins.length, 64);

  const edgePolicy = parseRelayPolicy(
    "localhost:20200,http://127.0.0.1:10100-10100/,http://10.0.0.1:79-81,https://中文.example.com/",
    { explicit: true },
  );
  assert.deepEqual(edgePolicy.origins, [
    "http://10.0.0.1",
    "http://10.0.0.1:79",
    "http://10.0.0.1:81",
    "http://127.0.0.1:10100",
    "http://localhost:20200",
    "https://localhost:20200",
    "https://xn--fiq228c.example.com",
  ]);
  assert.equal(edgePolicy.urlRegex.test("http://10.0.0.1/v1"), true);
  assert.equal(edgePolicy.urlRegex.test("http://10.0.0.1:80/v1"), true);
  assert.equal(edgePolicy.urlRegex.test("https://xn--fiq228c.example.com:443/v1"), true);

  const roundTrip = parseRelayPolicy(formatRelayCliSpec(edgePolicy), { explicit: true });
  assert.equal(roundTrip.fingerprint, edgePolicy.fingerprint);
  assert.deepEqual(roundTrip.origins, edgePolicy.origins);
  assert.equal(roundTrip.urlRegexLiteral, edgePolicy.urlRegexLiteral);
  assert.equal(parseRelayPolicy(DEFAULT_RELAY_SPEC, { explicit: true }), DEFAULT_RELAY_POLICY);
});
