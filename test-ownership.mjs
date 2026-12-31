import {
  checkOwnership,
  htmlHasProofLink,
  isPublicIp,
} from "./lib/ownership.mjs";

const familyOf = (address) => (address.includes(":") ? 6 : 4);

let passed = 0;
let failed = 0;

function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else {
    failed++;
    console.error("FAIL: " + msg + "\n  got:  " + a + "\n  want: " + e);
  }
}

function ok(cond, msg) {
  if (cond) passed++;
  else {
    failed++;
    console.error("FAIL: " + msg);
  }
}

function res(statusCode, headers, body) {
  return { statusCode, headers, body };
}

function makeDeps({ addresses = ["93.184.216.34"], resolve, request, ...opts } = {}) {
  const calls = { resolve: 0, request: 0, urls: [], addrs: [], families: [] };
  const deps = {
    resolve:
      resolve ||
      (async () => {
        calls.resolve++;
        return addresses.map((address) => ({ address, family: familyOf(address) }));
      }),
    request:
      request ||
      (async (r) => {
        calls.request++;
        calls.urls.push(r.url);
        calls.addrs.push(r.address);
        calls.families.push(r.family);
        return res(200, { "content-type": "text/html" }, "");
      }),
    ...opts,
  };
  return { deps, calls };
}

const PROOF = '<a href="https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc">x</a>';
const BASE = "https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc";

const publicIps = [
  "8.8.8.8",
  "1.1.1.1",
  "2606:4700:4700::1111",
  "2001:4860:4860::8888",
  "::ffff:8.8.8.8",
  "::ffff:808:808",
];

const nonPublicIps = [
  "0.0.0.0",
  "10.1.2.3",
  "100.64.0.1",
  "127.0.0.1",
  "169.254.1.1",
  "172.16.0.1",
  "172.31.255.255",
  "192.0.0.1",
  "192.0.2.1",
  "192.88.99.1",
  "192.168.1.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "239.255.255.255",
  "240.0.0.1",
  "255.255.255.255",
  "::1",
  "fe80::1",
  "fc00::1",
  "ff02::1",
  "2001:db8::1",
  "::ffff:127.0.0.1",
  "2001::1",
  "2001:2::1",
  "2001:10::1",
  "2001:20::1",
  "2002::1",
  "fe80::1%eth0",
  "not an ip",
  "",
  "12345::1",
];

for (const ip of publicIps) ok(isPublicIp(ip) === true, "isPublicIp true: " + ip);
for (const ip of nonPublicIps) ok(isPublicIp(ip) === false, "isPublicIp false: " + ip);

const proofCases = [
  ["exact", `<a href="${BASE}">x</a>`, true],
  ["amp entity extra param", `<a href="${BASE}&amp;foo=bar">x</a>`, true],
  ["numeric entity extra param", `<a href="${BASE}&#38;foo=bar">x</a>`, true],
  ["hex entity extra param", `<a href="${BASE}&#x26;foo=bar">x</a>`, true],
  ["single quotes", `<a href='${BASE}'>x</a>`, true],
  ["unquoted", `<a href=${BASE}>x</a>`, true],
  ["attribute order", `<a class="x" href="${BASE}" id="y">x</a>`, true],
  ["uppercase tag and attr", `<A HREF="${BASE}">x</A>`, true],
  ["extra params and fragment", `<a href="${BASE}&foo=bar#x">x</a>`, true],
  ["wrong name", `<a href="https://jarrenmopar-star.github.io/dotship/tenant.html?name=abd">x</a>`, false],
  ["http", `<a href="http://jarrenmopar-star.github.io/dotship/tenant.html?name=abc">x</a>`, false],
  ["wrong host", `<a href="https://example.com/dotship/tenant.html?name=abc">x</a>`, false],
  ["relative", `<a href="/dotship/tenant.html?name=abc">x</a>`, false],
  ["missing name", `<a href="https://jarrenmopar-star.github.io/dotship/tenant.html">x</a>`, false],
  ["wrong path", `<a href="https://jarrenmopar-star.github.io/dotship/other.html?name=abc">x</a>`, false],
  ["duplicate name", `<a href="${BASE}&name=abc">x</a>`, false],
  ["commented out", `<!-- <a href="${BASE}">x</a> -->`, false],
  ["inside script", `<script>var x='<a href="${BASE}">';</script>`, false],
  ["inside style", `<style>.a{background:url('${BASE}')}</style>`, false],
  ["inside textarea", `<textarea><a href="${BASE}">x</a></textarea>`, false],
  ["comment containing script", `<!-- <script><a href="${BASE}">x</a></script> -->`, false],
  ["newline and spacing in tag", `<a\n  class="x"\n  href = '${BASE}'\n>x</a>`, true],
  ["space around equals", `<a href = "${BASE}">x</a>`, true],
  ["self-closing", `<a href="${BASE}" />`, true],
  ["gt inside quoted attribute", `<a title="a>b" href="${BASE}">x</a>`, true],
];

for (const [name, html, want] of proofCases) {
  ok(htmlHasProofLink(html, "abc") === want, "proof link: " + name);
}

{
  const { deps, calls } = makeDeps({
    request: async () => {
      calls.request++;
      return res(200, { "content-type": "text/html; charset=utf-8" }, PROOF);
    },
  });
  const result = await checkOwnership("abc", "https://example.com/page", deps);
  eq(result, { status: "verified", reason: "proof-link-found" }, "checkOwnership verified end-to-end");
  eq(calls.request, 1, "verified makes one request");
  ok(!JSON.stringify(result).includes("example.com"), "verified result has no URL");
}

{
  const { deps } = makeDeps({ request: async () => res(200, { "content-type": "text/html" }, "<html>hi</html>") });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "not-found", reason: "no-proof-link" },
    "checkOwnership not-found"
  );
}

{
  const { deps, calls } = makeDeps({
    resolve: async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ],
    request: async () => {
      calls.request++;
      return res(200, {}, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "private-address" },
    "mixed DNS refused"
  );
  eq(calls.request, 0, "mixed DNS request never called");
}

{
  const { deps, calls } = makeDeps({
    resolve: async () => [{ address: "10.0.0.1", family: 4 }],
    request: async () => {
      calls.request++;
      return res(200, {}, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "private-address" },
    "DNS private only"
  );
  eq(calls.request, 0, "DNS private only no request");
}

{
  const { deps } = makeDeps({
    resolve: async () => {
      throw new Error("dns boom");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "dns-failed" },
    "DNS throws"
  );
  const empty = makeDeps({ resolve: async () => [] });
  eq(
    await checkOwnership("abc", "https://example.com/", empty.deps),
    { status: "unreachable", reason: "dns-failed" },
    "DNS empty"
  );
  const many = makeDeps({
    resolve: async () => new Array(17).fill("8.8.8.8").map((address) => ({ address, family: 4 })),
  });
  eq(
    await checkOwnership("abc", "https://example.com/", many.deps),
    { status: "unreachable", reason: "dns-failed" },
    "DNS too many addresses"
  );
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      return r.url.includes("/start")
        ? res(302, { location: "http://example.com/x" }, "")
        : res(200, {}, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", deps),
    { status: "unreachable", reason: "redirect-downgrade" },
    "redirect to http refused"
  );
  eq(calls.request, 1, "redirect downgrade makes one request");
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      if (r.url.endsWith("/next")) return res(200, { "content-type": "text/html" }, PROOF);
      return res(301, { location: "/next" }, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", deps),
    { status: "verified", reason: "proof-link-found" },
    "redirect chain to verified page"
  );
  eq(calls.request, 2, "redirect chain two requests");
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      return res(302, { location: "/next" + calls.request }, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", { ...deps, maxRedirects: 2 }),
    { status: "unreachable", reason: "too-many-redirects" },
    "too many redirects"
  );
  eq(calls.request, 3, "too many redirects request count");
  let defaultRequests = 0;
  const defaultDeps = {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    request: async () => {
      defaultRequests++;
      return res(302, { location: "/next" + defaultRequests }, "");
    },
  };
  eq(
    await checkOwnership("abc", "https://example.com/start", defaultDeps),
    { status: "unreachable", reason: "too-many-redirects" },
    "default too many redirects"
  );
  eq(defaultRequests, 4, "default too many redirects request count");
}

{
  const { deps, calls } = makeDeps({});
  eq(
    await checkOwnership("abc", "https://example.com:8443/x", deps),
    { status: "skipped", reason: "invalid-url" },
    "port 8443 skipped"
  );
  eq(calls.resolve, 0, "port 8443 no resolve");
  eq(calls.request, 0, "port 8443 no request");
}

{
  const { deps, calls } = makeDeps({});
  eq(
    await checkOwnership("abc", "https://user:pass@example.com/x", deps),
    { status: "skipped", reason: "invalid-url" },
    "credentials in URL"
  );
  eq(calls.request, 0, "credentials no request");
}

{
  const { deps, calls } = makeDeps({});
  eq(
    await checkOwnership("abc", "https://localhost/x", deps),
    { status: "skipped", reason: "invalid-url" },
    "localhost"
  );
  eq(calls.request, 0, "localhost no request");
  for (const host of ["foo.local", "foo.internal", "foo.home", "foo.lan", "LOCALHOST", "foo.LOCAL", "localhost."]) {
    const localDeps = makeDeps({});
    eq(
      await checkOwnership("abc", `https://${host}/x`, localDeps.deps),
      { status: "skipped", reason: "invalid-url" },
      "blocked host: " + host
    );
    eq(localDeps.calls.request, 0, "blocked host no request: " + host);
  }
  const httpDeps = makeDeps({});
  eq(
    await checkOwnership("abc", "http://example.com/x", httpDeps.deps),
    { status: "skipped", reason: "invalid-url" },
    "initial http"
  );
  eq(httpDeps.calls.request, 0, "initial http no request");
  const zoneDeps = makeDeps({});
  eq(
    await checkOwnership("abc", "https://[fe80::1%25eth0]/x", zoneDeps.deps),
    { status: "skipped", reason: "invalid-url" },
    "zone id URL"
  );
  eq(zoneDeps.calls.request, 0, "zone id URL no request");
}

{
  const { deps } = makeDeps({ request: async () => res(404, { "content-type": "text/html" }, "no") });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "http-status", http_status: 404 },
    "final 404 http-status"
  );
}

{
  const { deps } = makeDeps({ request: async () => res(200, { "content-type": "application/json" }, "{}") });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "unsupported-content-type" },
    "wrong content-type"
  );
}

{
  const { deps } = makeDeps({
    request: async () => res(200, { "content-type": "text/html", "content-encoding": "gzip" }, "x"),
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "unsupported-encoding" },
    "gzip content-encoding"
  );
}

{
  const { deps } = makeDeps({
    request: async () => res(200, { "content-type": "text/html" }, "x".repeat(200)),
  });
  eq(
    await checkOwnership("abc", "https://example.com/", { ...deps, maxBytes: 100 }),
    { status: "unreachable", reason: "too-large" },
    "oversized body"
  );
}

{
  const { deps } = makeDeps({
    request: async () => {
      throw new Error("network exploded with secret");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "fetch-failed" },
    "request throws"
  );
}

{
  const { deps, calls } = makeDeps({});
  for (const value of [undefined, "", null, 42]) {
    eq(
      await checkOwnership("abc", value, deps),
      { status: "skipped", reason: "no-url" },
      "no-url: " + String(value)
    );
  }
  eq(calls.request, 0, "no-url no request");
}

{
  const { deps, calls } = makeDeps({});
  for (const name of ["A", "ab", "a--b", "ab-", "1abc", "a b", "-ab", "a".repeat(31)]) {
    eq(
      await checkOwnership(name, "https://example.com/", deps),
      { status: "skipped", reason: "invalid-name" },
      "invalid-name: " + name
    );
  }
  eq(calls.request, 0, "invalid-name no request");
}

{
  let resolved = false;
  let requested = false;
  const { deps, calls } = makeDeps({
    resolve: async () => {
      resolved = true;
      return [];
    },
    request: async () => {
      requested = true;
      return res(200, {}, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://10.0.0.1/x", deps),
    { status: "unreachable", reason: "private-address" },
    "IP literal private"
  );
  eq(calls.resolve, 0, "IP literal private no resolve");
  eq(calls.request, 0, "IP literal private no request");
  ok(!resolved && !requested, "IP literal private no fetch");
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      calls.addrs.push(r.address);
      calls.families.push(r.family);
      return res(200, { "content-type": "text/html" }, PROOF);
    },
  });
  eq(
    await checkOwnership("abc", "https://8.8.8.8/x", deps),
    { status: "verified", reason: "proof-link-found" },
    "IP literal public"
  );
  eq(calls.resolve, 0, "IP literal public no resolve");
  eq(calls.addrs[0], "8.8.8.8", "IP literal public address");
}

{
  const { deps, calls } = makeDeps({
    resolve: async () => [{ address: "2606:4700:4700::1111", family: 6 }],
    request: async (r) => {
      calls.request++;
      calls.addrs.push(r.address);
      calls.families.push(r.family);
      return res(200, { "content-type": "text/html" }, PROOF);
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "verified", reason: "proof-link-found" },
    "IPv6 public"
  );
  eq(calls.addrs[0], "2606:4700:4700::1111", "IPv6 address");
  eq(calls.families[0], 6, "IPv6 family");
}

{
  const { deps } = makeDeps({ request: async () => res(301, {}, "") });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "http-status", http_status: 301 },
    "redirect without Location"
  );
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      return res(302, { location: "https://example.com:8443/x" }, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", deps),
    { status: "unreachable", reason: "invalid-url" },
    "redirect to invalid port"
  );
  eq(calls.request, 1, "redirect to invalid port one request");
}

{
  const { deps } = makeDeps({
    request: async () => res(200, { "content-type": "Text/HTML; charset=UTF-8" }, PROOF),
  });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "verified", reason: "proof-link-found" },
    "content-type parameters allowed"
  );
}

{
  const { deps } = makeDeps({ request: () => new Promise(() => {}), deadlineMs: 25 });
  eq(
    await checkOwnership("abc", "https://example.com/", deps),
    { status: "unreachable", reason: "timeout" },
    "deadline timeout"
  );
}

{
  const { deps, calls } = makeDeps({
    request: async (r) => {
      calls.request++;
      return r.url.includes("start")
        ? res(302, { location: "https://10.0.0.1/x" }, "")
        : res(200, {}, "");
    },
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", deps),
    { status: "unreachable", reason: "private-address" },
    "redirect to private IP"
  );
  eq(calls.request, 1, "redirect to private IP one request");
}

// Franco review regressions (2026-12-30): ORCHID /28, unclosed/inert proof links,
// redirect to invalid URL is unreachable (not skipped).
eq(isPublicIp("2001:1f::1"), false, "ORCHID /28 upper edge");
eq(isPublicIp("2001:2f::1"), false, "ORCHIDv2 /28 upper edge");
eq(isPublicIp("2001:30::1"), true, "past ORCHIDv2 /28 is public");
eq(htmlHasProofLink(`<script>var x='<a href="${"https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc"}">x</a>';`, "abc"), false, "unclosed script hides link");
eq(htmlHasProofLink(`<template><a href="${"https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc"}">x</a></template>`, "abc"), false, "template hides link");
eq(htmlHasProofLink(`<noscript><a href="${"https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc"}">x</a></noscript>`, "abc"), false, "noscript hides link");
eq(htmlHasProofLink(`<!-- <a href="${"https://jarrenmopar-star.github.io/dotship/tenant.html?name=abc"}">x</a>`, "abc"), false, "unclosed comment hides link");
{
  const { deps } = makeDeps({
    request: async (r) =>
      r.url.includes("start")
        ? res(302, { location: "https://example.com:8443/x" }, "")
        : res(200, {}, ""),
  });
  eq(
    await checkOwnership("abc", "https://example.com/start", deps),
    { status: "unreachable", reason: "invalid-url" },
    "redirect to non-443 port unreachable"
  );
}

console.log("PASS " + passed);
if (failed) {
  console.error("FAILED " + failed);
  process.exit(1);
}