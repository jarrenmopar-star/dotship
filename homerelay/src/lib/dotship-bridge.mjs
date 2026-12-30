// DotShip `device_action` -> HomeRelay bridge (local only, no network).
//
// DotShip's public registry names devices and allowlists nine actions:
// read actions (status, capabilities, queue-depth) and state-changing
// actions (play, pause, eject, sync, restart, power). On the public MCP
// endpoint state actions return pending-approval and execute nothing.
// This bridge is the local half: it snapshots a public registry, turns it
// into a HomeRelay config (every action param-allowlisted to `{}`), and
// routes device_action calls through the broker so a state action only
// executes after a distinct approver approves it, exactly once, via an
// injected local adapter. No adapter wired => honest failure, never a
// faked success. Nothing here opens a listener or publishes an address.
import { createRelay } from './relay.mjs';

export const DOTSHIP_READ_ACTIONS = Object.freeze(['status', 'capabilities', 'queue-depth']);
export const DOTSHIP_STATE_ACTIONS = Object.freeze(['play', 'pause', 'eject', 'sync', 'restart', 'power']);
export const DOTSHIP_DEVICE_ACTIONS = Object.freeze([...DOTSHIP_READ_ACTIONS, ...DOTSHIP_STATE_ACTIONS]);

const MAX_DEVICES = 64;
const MAX_CAPABILITIES = 16;
const MAX_OUTPUT_BYTES = 16384;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTOR_RE = /^[^\u0000-\u001f\u007f]{1,80}$/;
// Only these public-registry device keys may cross into the broker. Any
// other key (address, ip, host, url, credential, ...) fails closed at
// snapshot time instead of being silently carried along.
const DEVICE_KEYS = new Set([
  'name', 'handle', 'role', 'device', 'capabilities', 'connector',
  'wantprompt_tools', 'francobase_keys', 'status', 'setup',
]);
const SECRET_KEY = /pass(word)?|token|secret|credential|api[-_]?key|private[-_]?key/i;
const PRIVATE_ADDR = [
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  /\b172\.(1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3}\b/,
  /\b100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /::1\b/,
  /\blocalhost\b/i,
  /[a-z0-9-]+\.local\b/i,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/i, // credentialed URL
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.getPrototypeOf(v) === Object.prototype;
}

function hasPrivateContent(v, depth = 0) {
  if (depth > 8) return true;
  if (typeof v === 'string') return PRIVATE_ADDR.some((re) => re.test(v));
  if (Array.isArray(v)) return v.some((item) => hasPrivateContent(item, depth + 1));
  if (isPlainObject(v)) {
    return Object.entries(v).some(([k, val]) => SECRET_KEY.test(k) || hasPrivateContent(val, depth + 1));
  }
  return false;
}

function shortString(v, max) {
  return typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : null;
}

// Validate + snapshot a DotShip public device registry. Throws TypeError
// (fail-closed) on anything private, spoofed, duplicated, or malformed.
// Returns frozen public device records; later mutation of the input
// registry cannot add devices or change handles behind the broker.
export function snapshotDotShipRegistry(registry) {
  if (!isPlainObject(registry)) throw new TypeError('registry must be a plain object');
  if (!Array.isArray(registry.devices) || registry.devices.length === 0) {
    throw new TypeError('registry.devices must be a non-empty array');
  }
  if (registry.devices.length > MAX_DEVICES) {
    throw new TypeError(`registry.devices exceeds ${MAX_DEVICES} devices`);
  }
  const seen = new Set();
  const devices = registry.devices.map((d, i) => {
    const bad = (msg) => new TypeError(`registry device ${i}: ${msg}`);
    if (!isPlainObject(d)) throw bad('must be a plain object');
    for (const k of Object.keys(d)) {
      if (!DEVICE_KEYS.has(k)) throw bad(`unknown key "${k}" (private fields never cross the bridge)`);
    }
    if (typeof d.name !== 'string' || !NAME_RE.test(d.name)) throw bad('name must match [a-z0-9][a-z0-9-]{0,63}');
    if (seen.has(d.name)) throw bad(`duplicate device name "${d.name}"`);
    seen.add(d.name);
    const handle = d.handle === undefined ? `${d.name}.dotship` : d.handle;
    if (handle !== `${d.name}.dotship`) throw bad('handle must be "<name>.dotship" (spoofed handles rejected)');
    if (hasPrivateContent(d)) throw bad('contains a private address, credentialed URL, or secret-like field');
    const capabilities = d.capabilities === undefined ? [] : d.capabilities;
    if (!Array.isArray(capabilities) || capabilities.length > MAX_CAPABILITIES
        || capabilities.some((c) => shortString(c, 80) === null)) {
      throw bad(`capabilities must be an array of at most ${MAX_CAPABILITIES} short strings`);
    }
    const role = d.role === undefined ? '' : shortString(d.role, 120);
    const status = d.status === undefined ? 'registered' : shortString(d.status, 40);
    if (role === null) throw bad('role must be a short string');
    if (status === null) throw bad('status must be a short string');
    return Object.freeze({
      name: d.name, handle, role, status,
      capabilities: Object.freeze([...capabilities]),
    });
  });
  return Object.freeze(devices);
}

// Relay config for a snapshotted registry: every DotShip action present,
// read/state risk mapped, params allowlisted to none (`{}`).
export function relayConfigFromDotShipRegistry(registry) {
  const devices = snapshotDotShipRegistry(registry).map((d) => {
    const actions = {};
    for (const a of DOTSHIP_READ_ACTIONS) {
      actions[a] = { risk: 'read', description: `DotShip read action ${a}`, params: {} };
    }
    for (const a of DOTSHIP_STATE_ACTIONS) {
      actions[a] = { risk: 'state', description: `DotShip state action ${a} (approval-gated)`, params: {} };
    }
    return { id: d.name, name: d.role || d.name, kind: 'dotship-device', actions };
  });
  return { devices };
}

function sanitizeExecutorOutput(result) {
  if (!isPlainObject(result)) return { ok: false, error: 'executor returned invalid result' };
  let json;
  try { json = JSON.stringify(result); } catch { return { ok: false, error: 'executor output blocked: not serializable' }; }
  if (json === undefined || json.length > MAX_OUTPUT_BYTES) {
    return { ok: false, error: 'executor output blocked: too large' };
  }
  if (hasPrivateContent(result)) {
    return { ok: false, error: 'executor output blocked: private or secret content' };
  }
  // Round-trip so getters/cycles/prototypes cannot smuggle live objects out.
  return JSON.parse(json);
}

// createDotShipDeviceActionHandler({ registry, executor?, auditPath?, statePath?,
//   now?, approvalTtlMs?, maxPendingPerActor? })
// executor(device, action, params) is the injected LOCAL adapter; device
// is the frozen public record ({name, handle, role, status, capabilities}).
export function createDotShipDeviceActionHandler(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('options must be a plain object');
  const { registry, executor, auditPath, statePath, now, approvalTtlMs, maxPendingPerActor } = options;
  if (executor !== undefined && typeof executor !== 'function') {
    throw new TypeError('executor must be a function');
  }
  const snapshot = snapshotDotShipRegistry(registry);
  const byName = new Map(snapshot.map((d) => [d.name, d]));
  const { devices } = relayConfigFromDotShipRegistry(registry);

  const relay = createRelay({
    devices,
    auditPath,
    statePath,
    now,
    approvalTtlMs,
    maxPendingPerActor,
    executor: executor === undefined ? undefined : (relayDevice, action, params) => {
      const pub = byName.get(relayDevice.id);
      const result = executor(pub, action, params ?? {});
      if (result && typeof result.then === 'function') {
        return { ok: false, error: 'executor must be synchronous' };
      }
      return sanitizeExecutorOutput(result);
    },
  });

  function deviceAction(input = {}) {
    if (!isPlainObject(input)) return { result: 'denied', executed: false, reason: 'input must be a plain object' };
    for (const k of Object.keys(input)) {
      if (!['name', 'action', 'actor', 'params'].includes(k)) {
        return { result: 'denied', executed: false, reason: `unknown input key "${k}"` };
      }
    }
    const actor = input.actor === undefined ? 'dotship-agent' : input.actor;
    if (typeof actor !== 'string' || !ACTOR_RE.test(actor) || actor.trim() !== actor) {
      return { result: 'denied', executed: false, reason: 'unknown actor' };
    }
    const pub = typeof input.name === 'string' ? byName.get(input.name) : undefined;
    const req = relay.request({
      deviceId: input.name, action: input.action, actor, params: input.params,
    });
    const base = {
      handle: pub ? pub.handle : null,
      action: typeof input.action === 'string' ? input.action : null,
      requestId: req.requestId,
    };
    if (req.status === 'denied') {
      return { ...base, result: 'denied', executed: false, reason: req.reason };
    }
    if (req.status === 'pending') {
      return {
        ...base, result: 'pending-approval', executed: false,
        note: 'State-changing actions need human approval; nothing executed.',
      };
    }
    // Read action: auto-approved by the broker, execute exactly once.
    const out = relay.execute(req.requestId);
    return {
      ...base, result: 'read-only', executed: true, ok: out.ok === true,
      ...(out.ok ? { output: out } : { error: out.error ?? 'execution failed' }),
    };
  }

  function approve(requestId, approver) {
    if (typeof approver !== 'string' || !ACTOR_RE.test(approver) || approver.trim() !== approver) {
      return { ok: false, requestId, reason: 'unknown approver' };
    }
    return { ...relay.approve(requestId, approver), requestId };
  }

  function reject(requestId, approver) {
    if (typeof approver !== 'string' || !ACTOR_RE.test(approver) || approver.trim() !== approver) {
      return { ok: false, requestId, reason: 'unknown approver' };
    }
    return { ...relay.reject(requestId, approver), requestId };
  }

  function execute(requestId) {
    const out = relay.execute(requestId);
    return { ...out, requestId };
  }

  return {
    deviceAction, approve, reject, execute,
    audit: () => relay.audit(),
    devices: snapshot,
  };
}
