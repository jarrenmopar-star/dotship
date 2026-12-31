import dns from "node:dns";
import https from "node:https";
import net from "node:net";

const NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;
const TENANT_HOST = "jarrenmopar-star.github.io";
const TENANT_PATH = "/dotship/tenant.html";
const DEFAULT_DEADLINE_MS = 10000;
const DEFAULT_MAX_BYTES = 262144;
const DEFAULT_MAX_REDIRECTS = 3;
const MAX_ADDRESSES = 16;
const DEADLINE = Symbol("deadline");

class TooLargeError extends Error {
  constructor() {
    super("too-large");
    this.code = "DOTSHIP_TOO_LARGE";
  }
}

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.code = "DOTSHIP_TIMEOUT";
  }
}

function expandIPv6(ip) {
  let s = ip.toLowerCase().trim();
  if (s.includes("%")) return null;
  if (!net.isIPv6(s)) return null;
  let work = s;
  if (s.includes(".")) {
    const colon = s.lastIndexOf(":");
    if (colon < 0) return null;
    const v4str = s.slice(colon + 1);
    if (!net.isIPv4(v4str)) return null;
    const o = v4str.split(".").map(Number);
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    work = s.slice(0, colon + 1) + hi + ":" + lo;
  }
  const idx = work.indexOf("::");
  if (idx !== -1 && work.indexOf("::", idx + 2) !== -1) return null;
  let left;
  let right;
  if (idx === -1) {
    left = work;
    right = null;
  } else {
    left = work.slice(0, idx);
    right = work.slice(idx + 2);
  }
  const parseGroups = (str) => {
    if (str === "") return [];
    const parts = str.split(":");
    if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
    return parts.map((p) => {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      return parseInt(p, 16);
    });
  };
  const leftGroups = parseGroups(left);
  const rightGroups = right === null ? null : parseGroups(right);
  if (leftGroups.some((x) => x === null)) return null;
  if (rightGroups && rightGroups.some((x) => x === null)) return null;
  const total = leftGroups.length + (rightGroups ? rightGroups.length : 0);
  if (total > 8) return null;
  if (rightGroups === null) {
    if (leftGroups.length !== 8) return null;
    return leftGroups;
  }
  const missing = 8 - total;
  if (missing < 1) return null;
  return [...leftGroups, ...new Array(missing).fill(0), ...rightGroups];
}

function parseHost(hostname) {
  let host = String(hostname).toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  const family = net.isIP(host);
  return {
    host,
    family: family === 6 ? 6 : family === 4 ? 4 : 0,
    isIp: family !== 0,
  };
}

function isBlockedHostname(host) {
  return (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home") ||
    host.endsWith(".lan")
  );
}

function analyzeUrl(raw, isRedirect) {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, reason: isRedirect ? "invalid-url" : "no-url" };
  }
  if (raw.length > 2048) return { ok: false, reason: "invalid-url" };
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid-url" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, reason: isRedirect ? "redirect-downgrade" : "invalid-url" };
  }
  if (u.username || u.password) return { ok: false, reason: "invalid-url" };
  if (u.port && u.port !== "443") return { ok: false, reason: "invalid-url" };
  const info = parseHost(u.hostname);
  if (info.host.includes("%")) return { ok: false, reason: "invalid-url" };
  if (isBlockedHostname(info.host)) return { ok: false, reason: "invalid-url" };
  if (info.isIp && !isPublicIp(info.host)) {
    return { ok: true, url: u, host: info.host, address: info.host, family: info.family, ipUnsafe: true };
  }
  return { ok: true, url: u, host: info.host, address: null, family: null, ipUnsafe: false };
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

function headerValue(headers, name) {
  const value = headers[name];
  if (Array.isArray(value)) return value.join(",");
  return value;
}

function withDeadline(promise, deadlineAt) {
  return new Promise((resolve, reject) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      reject(DEADLINE);
      return;
    }
    const timer = setTimeout(() => reject(DEADLINE), remaining);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function defaultResolve(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function createDefaultRequest(maxBytes, deadlineAt) {
  return function defaultRequest({ url, address, family, timeoutMs }) {
    return new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(url);
      } catch {
        reject(new Error("invalid-url"));
        return;
      }
      let hostname = u.hostname.toLowerCase();
      if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
      if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
      const hostIsIp = net.isIP(hostname) !== 0;
      const remaining = Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now()));
      const req = https.request(
        {
          protocol: "https:",
          host: address,
          family,
          servername: hostIsIp ? undefined : hostname,
          path: u.pathname + u.search,
          method: "GET",
          timeout: remaining,
          rejectUnauthorized: true,
          headers: {
            Host: hostIsIp && hostname.includes(":") ? "[" + hostname + "]" : hostname,
            "User-Agent": "DotShip-ClaimTriage/1.0",
            Accept: "text/html,application/xhtml+xml",
            "Accept-Encoding": "identity",
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            const headers = normalizeHeaders(res.headers);
            const statusCode = res.statusCode;
            res.destroy();
            req.destroy();
            resolve({ statusCode, headers, body: "" });
            return;
          }
          const chunks = [];
          let size = 0;
          res.on("data", (chunk) => {
            if (Date.now() > deadlineAt) {
              req.destroy(new TimeoutError());
              reject(new TimeoutError());
              res.destroy();
              return;
            }
            size += chunk.length;
            if (size > maxBytes) {
              req.destroy(new TooLargeError());
              reject(new TooLargeError());
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode,
              headers: normalizeHeaders(res.headers),
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", (error) => reject(error));
          res.on("aborted", () => reject(new Error("aborted")));
        }
      );
      req.on("timeout", () => {
        req.destroy(new TimeoutError());
        reject(new TimeoutError());
      });
      req.on("error", (error) => reject(error));
      req.end();
    });
  };
}

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  hellip: "\u2026",
  mdash: "\u2014",
  ndash: "\u2013",
};

function decodeEntities(value) {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (match, entity) => {
      if (entity[0] === "#") {
        const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code)) return match;
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      const named = NAMED_ENTITIES[entity.toLowerCase()];
      return named === undefined ? match : named;
    }
  );
}

function parseAnchorAttrs(tagText) {
  const attrs = [];
  const n = tagText.length;
  let i = 0;
  while (i < n && /[\s\/]/.test(tagText[i])) i++;
  while (i < n) {
    while (i < n && /\s/.test(tagText[i])) i++;
    if (i >= n) break;
    if (tagText[i] === ">") break;
    if (tagText[i] === "/") {
      i++;
      continue;
    }
    const start = i;
    while (i < n && !/[\s\/>=]/.test(tagText[i])) i++;
    const name = tagText.slice(start, i);
    if (name === "") {
      if (tagText[i] === "/") i++;
      continue;
    }
    while (i < n && /\s/.test(tagText[i])) i++;
    let value = null;
    if (i < n && tagText[i] === "=") {
      i++;
      while (i < n && /\s/.test(tagText[i])) i++;
      if (i < n && (tagText[i] === '"' || tagText[i] === "'")) {
        const quote = tagText[i];
        i++;
        const valueStart = i;
        while (i < n && tagText[i] !== quote) i++;
        value = tagText.slice(valueStart, i);
        if (i < n) i++;
      } else {
        const valueStart = i;
        while (i < n && !/[\s>]/.test(tagText[i])) i++;
        value = tagText.slice(valueStart, i);
      }
    }
    attrs.push({ name: name.toLowerCase(), value });
  }
  return attrs;
}

function findAnchors(html) {
  const anchors = [];
  const lower = html.toLowerCase();
  let i = 0;
  while (i < lower.length) {
    const lt = lower.indexOf("<a", i);
    if (lt === -1) break;
    const after = lt + 2;
    if (after < lower.length && !/[\s/>]/.test(lower[after])) {
      i = lt + 2;
      continue;
    }
    let j = lt + 2;
    let quote = null;
    let end = -1;
    while (j < lower.length) {
      const ch = lower[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        end = j;
        break;
      }
      j++;
    }
    if (end === -1) break;
    anchors.push(parseAnchorAttrs(html.slice(lt + 2, end)));
    i = end + 1;
  }
  return anchors;
}

function stripInactive(html) {
  let out = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  for (const tag of ["script", "style", "textarea", "template", "noscript", "title", "xmp"]) {
    out = out.replace(new RegExp("<" + tag + "\\b[^>]*>[\\s\\S]*?(?:</" + tag + "\\s*>|$)", "gi"), "");
  }
  return out;
}

function isProofHref(href, name) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.hostname !== TENANT_HOST) return false;
  if (u.pathname !== TENANT_PATH) return false;
  const params = u.searchParams.getAll("name");
  return params.length === 1 && params[0] === name;
}

export function htmlHasProofLink(html, name) {
  if (typeof html !== "string") return false;
  if (typeof name !== "string") return false;
  const active = stripInactive(html);
  for (const attrs of findAnchors(active)) {
    const href = attrs.find((a) => a.name === "href" && a.value !== null);
    if (!href) continue;
    if (isProofHref(decodeEntities(href.value), name)) return true;
  }
  return false;
}

export function isPublicIp(ip) {
  if (typeof ip !== "string") return false;
  const s = ip.trim();
  if (s.includes("%")) return false;
  if (net.isIPv4(s)) {
    const p = s.split(".").map(Number);
    const a = p[0];
    const b = p[1];
    const c = p[2];
    if (a === 0) return false;
    if (a === 10) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 192 && b === 0 && c === 2) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (net.isIPv6(s)) {
    const g = expandIPv6(s);
    if (!g) return false;
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      const n = ((g[6] << 16) | g[7]) >>> 0;
      return isPublicIp([n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255].join("."));
    }
    if (g[0] < 0x2000 || g[0] > 0x3fff) return false;
    if (g[0] === 0x2001 && g[1] === 0x0000) return false;
    if (g[0] === 0x2001 && g[1] === 0x0002) return false;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return false;
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return false;
    if (g[0] === 0x2002) return false;
    return true;
  }
  return false;
}

async function resolveTargets(u, resolve, deadlineAt) {
  const info = parseHost(u.hostname);
  if (info.isIp) {
    if (!isPublicIp(info.host)) {
      return { ok: false, status: "unreachable", reason: "private-address" };
    }
    return { ok: true, addresses: [{ address: info.host, family: info.family }] };
  }
  let resolved;
  try {
    resolved = await withDeadline(resolve(info.host), deadlineAt);
  } catch (error) {
    if (error === DEADLINE) return { ok: false, status: "unreachable", reason: "timeout" };
    return { ok: false, status: "unreachable", reason: "dns-failed" };
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, status: "unreachable", reason: "dns-failed" };
  }
  if (resolved.length > MAX_ADDRESSES) {
    return { ok: false, status: "unreachable", reason: "dns-failed" };
  }
  const addresses = [];
  for (const entry of resolved) {
    const address = entry && typeof entry === "object" ? entry.address : entry;
    if (typeof address !== "string" || net.isIP(address) === 0) {
      return { ok: false, status: "unreachable", reason: "dns-failed" };
    }
    let family = entry && typeof entry === "object" && Number.isInteger(entry.family) ? entry.family : 0;
    if (family !== 4 && family !== 6) family = net.isIPv4(address) ? 4 : 6;
    if (!isPublicIp(address)) {
      return { ok: false, status: "unreachable", reason: "private-address" };
    }
    addresses.push({ address, family });
  }
  return { ok: true, addresses };
}

function isTooLarge(error) {
  return error instanceof TooLargeError || (error && error.code === "DOTSHIP_TOO_LARGE");
}

function isTimeout(error) {
  return error instanceof TimeoutError || (error && error.code === "DOTSHIP_TIMEOUT");
}

export async function checkOwnership(name, url, deps = {}) {
  const opts = deps && typeof deps === "object" ? deps : {};
  const deadlineMs = Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0 ? opts.deadlineMs : DEFAULT_DEADLINE_MS;
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const maxRedirects = Number.isFinite(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : DEFAULT_MAX_REDIRECTS;

  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("--") || name.endsWith("-")) {
    return { status: "skipped", reason: "invalid-name" };
  }
  const initial = analyzeUrl(url, false);
  if (!initial.ok) {
    if (initial.reason === "no-url") return { status: "skipped", reason: "no-url" };
    return { status: "skipped", reason: "invalid-url" };
  }

  const deadlineAt = Date.now() + deadlineMs;
  const resolve = typeof opts.resolve === "function" ? opts.resolve : defaultResolve;
  const request = typeof opts.request === "function" ? opts.request : createDefaultRequest(maxBytes, deadlineAt);

  let current = initial;
  let currentRaw = url;
  let redirects = 0;

  for (;;) {
    if (Date.now() >= deadlineAt) return { status: "unreachable", reason: "timeout" };
    const targets = await resolveTargets(current.url, resolve, deadlineAt);
    if (!targets.ok) return { status: targets.status, reason: targets.reason };

    let response = null;
    let failed = false;
    for (let i = 0; i < targets.addresses.length; i++) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return { status: "unreachable", reason: "timeout" };
      try {
        response = await withDeadline(
          request({
            url: currentRaw,
            address: targets.addresses[i].address,
            family: targets.addresses[i].family,
            timeoutMs: remaining,
          }),
          deadlineAt
        );
        break;
      } catch (error) {
        if (isTooLarge(error)) return { status: "unreachable", reason: "too-large" };
        if (isTimeout(error) || error === DEADLINE) {
          if (Date.now() >= deadlineAt) return { status: "unreachable", reason: "timeout" };
          continue;
        }
        if (i === targets.addresses.length - 1 || Date.now() >= deadlineAt) {
          failed = true;
          break;
        }
      }
    }
    if (failed || response === null) return { status: "unreachable", reason: "fetch-failed" };

    const headers = normalizeHeaders(response.headers);
    const status = response.statusCode;
    const location = headerValue(headers, "location");

    if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
      if (typeof location !== "string" || location.length === 0) {
        return { status: "unreachable", reason: "http-status", http_status: status };
      }
      if (redirects >= maxRedirects) return { status: "unreachable", reason: "too-many-redirects" };
      let next;
      try {
        next = new URL(location, current.url.href);
      } catch {
        return { status: "unreachable", reason: "http-status", http_status: status };
      }
      const analyzed = analyzeUrl(next.href, true);
      if (!analyzed.ok) {
        if (analyzed.reason === "redirect-downgrade") return { status: "unreachable", reason: "redirect-downgrade" };
        return { status: "unreachable", reason: "invalid-url" };
      }
      current = analyzed;
      currentRaw = next.href;
      redirects++;
      continue;
    }

    if (status !== 200) {
      return { status: "unreachable", reason: "http-status", http_status: status };
    }

    const encoding = headerValue(headers, "content-encoding");
    if (encoding !== undefined && encoding.trim().toLowerCase() !== "identity") {
      return { status: "unreachable", reason: "unsupported-encoding" };
    }
    const contentType = headerValue(headers, "content-type");
    if (typeof contentType !== "string") return { status: "unreachable", reason: "unsupported-content-type" };
    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml") {
      return { status: "unreachable", reason: "unsupported-content-type" };
    }
    if (typeof response.body !== "string") return { status: "unreachable", reason: "fetch-failed" };
    if (Buffer.byteLength(response.body, "utf8") > maxBytes) return { status: "unreachable", reason: "too-large" };

    if (htmlHasProofLink(response.body, name)) {
      return { status: "verified", reason: "proof-link-found" };
    }
    return { status: "not-found", reason: "no-proof-link" };
  }
}