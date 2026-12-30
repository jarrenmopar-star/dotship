#!/bin/sh
# One-download demo bundle. Extracts embedded source to ./homerelay-demo and runs it. Fake devices only; nothing charges.
set -eu
mkdir -p homerelay-demo
mkdir -p homerelay-demo/.
cat > homerelay-demo/config.example.json <<'EOF_BUNDLE_04f215c45090'
{
  "devices": [
    {
      "id": "lamp-01",
      "name": "Living room lamp",
      "kind": "light",
      "actions": {
        "turn_on": {
          "risk": "state",
          "description": "Switch the lamp on",
          "params": {
            "brightness": { "type": "integer", "min": 0, "max": 100 }
          }
        },
        "turn_off": {
          "risk": "state",
          "description": "Switch the lamp off",
          "params": {}
        },
        "get_brightness": {
          "risk": "read",
          "description": "Read current brightness level",
          "params": {}
        }
      }
    },
    {
      "id": "thermostat-01",
      "name": "Hallway thermostat",
      "kind": "climate",
      "actions": {
        "set_temperature": {
          "risk": "state",
          "description": "Set target temperature",
          "params": {
            "temperature": { "type": "number", "required": true, "min": 40, "max": 90 },
            "mode": { "type": "enum", "values": ["heat", "cool", "auto"] }
          }
        },
        "get_temperature": {
          "risk": "read",
          "description": "Read current temperature",
          "params": {}
        }
      }
    }
  ]
}
EOF_BUNDLE_04f215c45090
mkdir -p homerelay-demo/lib
cat > homerelay-demo/lib/relay.mjs <<'EOF_BUNDLE_fb2e6bbd186f'
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SECRET_KEY = /pass(word)?|token|secret|credential|api[-_]?key|private[-_]?key/i;

// Substring match (not anchored): "http://192.168.1.5/x" must deny too.
// Full dotted-quad required so plain decimals like "10.5" stay allowed.
const PRIVATE_ADDR = [
  /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  /\b172\.(1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3}\b/,
  /\b100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
  /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  /::1\b/,
  /\blocalhost\b/i,
  /[a-z0-9-]+\.local\b/i,
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function scanValue(v) {
  if (typeof v === 'string') {
    for (const re of PRIVATE_ADDR) {
      if (re.test(v)) return 'private network address';
    }
    return null;
  }
  if (Array.isArray(v)) {
    for (const item of v) {
      const r = scanValue(item);
      if (r) return r;
    }
    return null;
  }
  if (isPlainObject(v)) {
    return scanObject(v);
  }
  return null;
}

function scanObject(obj) {
  for (const [key, value] of Object.entries(obj)) {
    if (SECRET_KEY.test(key)) return 'forbidden parameter key';
    const r = scanValue(value);
    if (r) return r;
  }
  return null;
}

function validateParams(params) {
  if (params === undefined) return null;
  if (!isPlainObject(params)) return 'params must be a plain object';
  return scanObject(params);
}

// --- Per-action param allowlist schemas -------------------------------------
// action.params = { field: { type, required?, min?, max?, minLength?,
//   maxLength?, pattern?, values? } }
// Present (even {}) => allowlist: unknown fields denied. Absent => legacy
// denylist scan only. Reasons name field + rule, never echo values.
const PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'enum']);
const SCHEMA_KEYS = new Set(['type', 'required', 'min', 'max', 'minLength', 'maxLength', 'pattern', 'values']);
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_PARAM_STRING = 10000;

function compileParamSchema(actionName, schema) {
  if (!isPlainObject(schema)) {
    throw new TypeError(`action ${actionName} params schema must be a plain object`);
  }
  const compiled = new Map();
  for (const [field, rule] of Object.entries(schema)) {
    const bad = (msg) => new TypeError(`action ${actionName} param ${field}: ${msg}`);
    if (!FIELD_NAME.test(field) || field === 'constructor' || field === 'prototype') throw bad('invalid field name');
    if (SECRET_KEY.test(field)) throw bad('secret-like field names are forbidden');
    if (!isPlainObject(rule)) throw bad('rule must be a plain object');
    for (const k of Object.keys(rule)) if (!SCHEMA_KEYS.has(k)) throw bad(`unknown schema key "${k}"`);
    if (!PARAM_TYPES.has(rule.type)) throw bad('type must be string|number|integer|boolean|enum');
    if (rule.required !== undefined && typeof rule.required !== 'boolean') throw bad('required must be boolean');
    const numeric = rule.type === 'number' || rule.type === 'integer';
    for (const bound of ['min', 'max']) {
      if (rule[bound] !== undefined) {
        if (!numeric) throw bad(`${bound} only applies to number/integer`);
        if (typeof rule[bound] !== 'number' || !Number.isFinite(rule[bound])) throw bad(`${bound} must be a finite number`);
      }
    }
    if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) throw bad('min must be <= max');
    for (const bound of ['minLength', 'maxLength']) {
      if (rule[bound] !== undefined) {
        if (rule.type !== 'string') throw bad(`${bound} only applies to string`);
        if (!Number.isSafeInteger(rule[bound]) || rule[bound] < 0) throw bad(`${bound} must be a non-negative integer`);
      }
    }
    if (rule.minLength !== undefined && rule.maxLength !== undefined && rule.minLength > rule.maxLength) {
      throw bad('minLength must be <= maxLength');
    }
    let patternRe;
    if (rule.pattern !== undefined) {
      if (rule.type !== 'string') throw bad('pattern only applies to string');
      if (typeof rule.pattern !== 'string' || rule.pattern.length === 0 || rule.pattern.length > 200) {
        throw bad('pattern must be a string of 1-200 chars');
      }
      try { patternRe = new RegExp(rule.pattern); } catch { throw bad('pattern is not a valid regular expression'); }
    }
    if (rule.type === 'enum') {
      if (!Array.isArray(rule.values) || rule.values.length === 0 || rule.values.length > 100) {
        throw bad('enum requires values: non-empty array of at most 100');
      }
      for (const v of rule.values) {
        if (!['string', 'number', 'boolean'].includes(typeof v) || (typeof v === 'number' && !Number.isFinite(v))) {
          throw bad('enum values must be string/number/boolean');
        }
      }
      if (new Set(rule.values).size !== rule.values.length) throw bad('enum values must be unique');
    } else if (rule.values !== undefined) {
      throw bad('values only applies to enum');
    }
    compiled.set(field, { ...rule, patternRe });
  }
  return compiled;
}

function validateAgainstSchema(compiled, params) {
  const given = params ?? {};
  for (const field of Object.keys(given)) {
    if (!compiled.has(field)) return `unknown param "${field}"`;
  }
  for (const [field, rule] of compiled) {
    const present = Object.prototype.hasOwnProperty.call(given, field) && given[field] !== undefined;
    if (!present) {
      if (rule.required) return `missing required param "${field}"`;
      continue;
    }
    const v = given[field];
    switch (rule.type) {
      case 'string':
        if (typeof v !== 'string') return `param "${field}" must be a string`;
        if (v.length > MAX_PARAM_STRING) return `param "${field}" exceeds maximum length`;
        if (rule.minLength !== undefined && v.length < rule.minLength) return `param "${field}" is too short`;
        if (rule.maxLength !== undefined && v.length > rule.maxLength) return `param "${field}" is too long`;
        if (rule.patternRe && !rule.patternRe.test(v)) return `param "${field}" does not match required pattern`;
        break;
      case 'number':
      case 'integer':
        if (typeof v !== 'number' || !Number.isFinite(v)) return `param "${field}" must be a finite number`;
        if (rule.type === 'integer' && !Number.isSafeInteger(v)) return `param "${field}" must be an integer`;
        if (rule.min !== undefined && v < rule.min) return `param "${field}" is below minimum`;
        if (rule.max !== undefined && v > rule.max) return `param "${field}" is above maximum`;
        break;
      case 'boolean':
        if (typeof v !== 'boolean') return `param "${field}" must be a boolean`;
        break;
      case 'enum':
        if (!rule.values.includes(v)) return `param "${field}" is not an allowed value`;
        break;
    }
  }
  return null;
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const keys = Object.keys(value).sort();
  const result = {};
  for (const k of keys) result[k] = canonicalize(value[k]);
  return result;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function hashEntry(prevHash, entryWithoutHash) {
  return createHash('sha256').update(prevHash + canonicalJson(entryWithoutHash)).digest('hex');
}

export function verifyAuditChain(entries) {
  if (!Array.isArray(entries)) return { ok: false, badSeq: 0 };
  let prevHash = '';
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== 'object') return { ok: false, badSeq: i + 1 };
    if (e.seq !== i + 1) return { ok: false, badSeq: i + 1 };
    const entryWithoutHash = { ...e };
    delete entryWithoutHash.hash;
    const expectedHash = hashEntry(prevHash, entryWithoutHash);
    if (e.hash !== expectedHash) return { ok: false, badSeq: e.seq };
    prevHash = e.hash;
  }
  return { ok: true };
}

export function createRelay(config = {}) {
  const {
    devices = [],
    executor,
    auditPath,
    statePath,
    now = () => Date.now(),
    approvalTtlMs = 300000,
    maxPendingPerActor = 10,
    requireDistinctApprover = true,
  } = config;

  if (!Array.isArray(devices)) throw new TypeError('devices must be an array');
  const deviceMap = new Map();
  const schemaMap = new Map(); // `${deviceId}\0${action}` -> compiled allowlist
  for (const device of devices) {
    if (!device || typeof device !== 'object') {
      throw new TypeError('device must be an object');
    }
    if (typeof device.id !== 'string') {
      throw new TypeError('device id must be a string');
    }
    if (deviceMap.has(device.id)) {
      throw new TypeError(`duplicate device id: ${device.id}`);
    }
    if (typeof device.name !== 'string') {
      throw new TypeError(`device ${device.id} name must be a string`);
    }
    if (typeof device.kind !== 'string') {
      throw new TypeError(`device ${device.id} kind must be a string`);
    }
    const actions = device.actions;
    if (!actions || typeof actions !== 'object' || Array.isArray(actions) || Object.keys(actions).length === 0) {
      throw new TypeError(`device ${device.id} must have at least one action`);
    }
    for (const [actionName, action] of Object.entries(actions)) {
      if (typeof actionName !== 'string') {
        throw new TypeError('action name must be a string');
      }
      if (!action || typeof action !== 'object') {
        throw new TypeError(`action ${actionName} must be an object`);
      }
      if (action.risk !== 'read' && action.risk !== 'state') {
        throw new TypeError(`action ${actionName} risk must be "read" or "state"`);
      }
      if (typeof action.description !== 'string') {
        throw new TypeError(`action ${actionName} description must be a string`);
      }
      if (action.params !== undefined) {
        schemaMap.set(`${device.id}\0${actionName}`, compileParamSchema(actionName, action.params));
      }
    }
    deviceMap.set(device.id, device);
  }

  const requests = new Map();
  const auditEntries = [];
  let seq = 0;
  let prevHash = '';

  // --- Pending-request persistence (statePath) ----------------------------
  // Opt-in durable broker state so pending approvals, execute-once replay
  // protection, and audit-chain continuity survive a restart. Fail-closed:
  // a corrupt/tampered/loose-permission/symlinked state file throws at
  // startup instead of silently starting empty (which would resurrect
  // executed requests). Writes are atomic (tmp + fsync + rename, mode 600).
  // Digest is tamper-evidence, not authentication: restored records are
  // re-validated against the CURRENT config (device/action must exist,
  // params re-scanned + re-checked against allowlists), so a recomputed
  // digest cannot smuggle secret/private/off-allowlist params back in.
  const MAX_STATE_BYTES = 16 * 1024 * 1024;
  const MAX_STORED_REQUESTS = 10000;
  const REQUEST_STATUSES = new Set(['pending', 'approved', 'rejected', 'expired', 'executed']);
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function stateDigest(body) {
    return createHash('sha256').update(canonicalJson(body)).digest('hex');
  }

  let lastStamp = null; // {ino, mtimeMs, size} of state file as we last saw it
  function stampOf(st) { return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : null; }
  function persistState() {
    if (!statePath) return;
    // Single-writer guard: if the file changed since we loaded/last wrote,
    // another broker owns it — refuse rather than overwrite its records
    // (last-writer-wins could resurrect an executed request).
    let cur = null;
    try { cur = stampOf(lstatSync(statePath)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (cur !== lastStamp) throw new Error('homerelay state file changed by another writer; refusing to overwrite');
    const body = {
      version: 1,
      savedAt: now(),
      requests: [...requests.values()].map((r) => ({
        requestId: r.requestId, deviceId: r.deviceId, action: r.action,
        actor: r.actor, params: r.params ?? null, status: r.status,
        createdAt: r.createdAt, executed: r.executed,
      })),
      audit: auditEntries,
    };
    const payload = JSON.stringify({ ...body, digest: stateDigest(body) });
    const tmp = `${statePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try { writeFileSync(fd, payload, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, statePath);
      lastStamp = stampOf(lstatSync(statePath));
      const dfd = openSync(dirname(statePath) || '.', 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* already renamed/gone */ }
      throw err;
    }
  }

  function loadState() {
    if (!statePath) return;
    if (typeof statePath !== 'string' || statePath === '') {
      throw new TypeError('statePath must be a non-empty string');
    }
    let st;
    try { st = lstatSync(statePath); } catch (err) {
      if (err.code === 'ENOENT') return; // first run: no state yet
      throw err;
    }
    const bad = (msg) => new TypeError(`homerelay state file: ${msg}`);
    if (st.isSymbolicLink()) throw bad('refusing to follow a symlink');
    if (!st.isFile()) throw bad('not a regular file');
    if (st.mode & 0o077) throw bad('must be owner-only (chmod 600)');
    if (st.size > MAX_STATE_BYTES) throw bad('exceeds 16MB cap');
    lastStamp = stampOf(st);
    let parsed;
    try { parsed = JSON.parse(readFileSync(statePath, 'utf8')); } catch { throw bad('not valid JSON'); }
    if (!isPlainObject(parsed)) throw bad('must be a JSON object');
    const keys = Object.keys(parsed).sort().join(',');
    if (keys !== 'audit,digest,requests,savedAt,version') throw bad('unknown or missing top-level keys');
    if (parsed.version !== 1) throw bad('unsupported version');
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) throw bad('savedAt must be a finite number');
    if (!Array.isArray(parsed.requests) || parsed.requests.length > MAX_STORED_REQUESTS) throw bad('requests must be an array within cap');
    if (!Array.isArray(parsed.audit) || parsed.audit.length > 100000) throw bad('audit must be an array within cap');
    const { digest, ...body } = parsed;
    if (typeof digest !== 'string' || digest !== stateDigest(body)) throw bad('digest mismatch (corrupt or tampered)');
    if (!verifyAuditChain(parsed.audit).ok) throw bad('audit chain does not verify');
    for (const e of parsed.audit) {
      if (Object.keys(e).sort().join(',') !== 'action,actor,detail,deviceId,hash,requestId,seq,ts,type'
        || typeof e.type !== 'string' || typeof e.detail !== 'string'
        || typeof e.requestId !== 'string' || typeof e.ts !== 'number' || !Number.isFinite(e.ts)) {
        throw bad('malformed audit entry');
      }
    }
    for (const r of parsed.requests) {
      if (!isPlainObject(r)
        || Object.keys(r).sort().join(',') !== 'action,actor,createdAt,deviceId,executed,params,requestId,status') {
        throw bad('malformed request record');
      }
      if (typeof r.requestId !== 'string' || !UUID_RE.test(r.requestId)) throw bad('bad requestId');
      if (requests.has(r.requestId)) throw bad('duplicate requestId');
      const device = deviceMap.get(r.deviceId);
      if (!device || !(r.action in device.actions)) throw bad('request references unknown device/action in current config');
      if (typeof r.actor !== 'string' || r.actor === '' || r.actor.length > 200) throw bad('bad actor');
      if (!REQUEST_STATUSES.has(r.status)) throw bad('bad status');
      if (typeof r.executed !== 'boolean' || r.executed !== (r.status === 'executed')) throw bad('executed flag inconsistent with status');
      if (typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt) || r.createdAt <= 0
        || r.createdAt > now() + 300000) throw bad('bad createdAt');
      if (r.params !== null && !isPlainObject(r.params)) throw bad('params must be an object or null');
      const params = r.params === null ? undefined : r.params;
      if (validateParams(params)) throw bad('restored params fail secret/private scan');
      const schema = schemaMap.get(`${r.deviceId}\0${r.action}`);
      if (schema && validateAgainstSchema(schema, params)) throw bad('restored params fail current allowlist');
      requests.set(r.requestId, { ...r, params: params === undefined ? undefined : structuredClone(params) });
    }
    for (const e of parsed.audit) auditEntries.push(e);
    seq = auditEntries.length;
    prevHash = seq ? auditEntries[seq - 1].hash : '';
  }
  loadState();

  function rollbackLastAudit() {
    auditEntries.pop();
    seq = auditEntries.length;
    prevHash = seq ? auditEntries[seq - 1].hash : '';
  }
  // Persist or roll the mutation back: never report success for a state
  // change a restart would forget.
  function commitState(rollback) {
    try { persistState(); } catch (err) { rollback(); throw err; }
  }

  function appendAudit(type, requestId, deviceId, action, actor, detail) {
    seq += 1;
    const ts = now();
    // Normalize undefined -> null so the hash survives a JSONL round-trip
    // (JSON.stringify drops undefined keys, which would break verification).
    const entry = {
      seq, ts, type, requestId,
      deviceId: deviceId ?? null, action: action ?? null,
      actor: actor ?? null, detail,
    };
    const hash = hashEntry(prevHash, entry);
    const chained = { ...entry, hash };
    if (auditPath) {
      appendFileSync(auditPath, JSON.stringify(chained) + '\n', 'utf8');
    }
    prevHash = hash;
    auditEntries.push(chained);
    return chained;
  }

  function request(input = {}) {
    const { deviceId, action, actor, params } = input;
    const requestId = randomUUID();

    if (typeof deviceId !== 'string' || !deviceMap.has(deviceId)) {
      appendAudit('deny', requestId, deviceId, undefined, actor, 'denied: unknown device');
      return { status: 'denied', requestId, reason: 'unknown device' };
    }
    const device = deviceMap.get(deviceId);
    if (typeof action !== 'string' || !(action in device.actions)) {
      appendAudit('deny', requestId, deviceId, action, actor, 'denied: unknown action');
      return { status: 'denied', requestId, reason: 'unknown action' };
    }
    if (typeof actor !== 'string' || actor === '') {
      appendAudit('deny', requestId, deviceId, action, undefined, 'denied: unknown actor');
      return { status: 'denied', requestId, reason: 'unknown actor' };
    }
    if (statePath && params !== undefined && !isPlainObject(params)) {
      appendAudit('deny', requestId, deviceId, action, actor, 'denied: params must be a plain object');
      return { status: 'denied', requestId, reason: 'params must be a plain object' };
    }
    if (statePath && params !== undefined) {
      try { JSON.stringify(params); } catch {
        appendAudit('deny', requestId, deviceId, action, actor, 'denied: params not JSON-serializable');
        return { status: 'denied', requestId, reason: 'params not JSON-serializable' };
      }
    }
    if (statePath && requests.size >= MAX_STORED_REQUESTS) {
      appendAudit('deny', requestId, deviceId, action, actor, 'denied: request store full');
      return { status: 'denied', requestId, reason: 'request store full' };
    }
    const paramsErr = validateParams(params);
    if (paramsErr) {
      appendAudit('deny', requestId, deviceId, action, actor, `denied: ${paramsErr}`);
      return { status: 'denied', requestId, reason: paramsErr };
    }
    const schema = schemaMap.get(`${deviceId}\0${action}`);
    if (schema) {
      const schemaErr = validateAgainstSchema(schema, params);
      if (schemaErr) {
        appendAudit('deny', requestId, deviceId, action, actor, `denied: ${schemaErr}`);
        return { status: 'denied', requestId, reason: schemaErr };
      }
    }

    const actionDef = device.actions[action];
    const createdAt = now();
    // Deep-copy params: caller mutation after approval must not change
    // what was approved (TOCTOU) or smuggle in unscanned values.
    const rec = {
      requestId, deviceId, action, actor,
      params: params === undefined ? undefined : structuredClone(params),
      status: 'pending', createdAt, executed: false,
    };

    if (actionDef.risk === 'read') {
      rec.status = 'approved';
      requests.set(requestId, rec);
      appendAudit('request', requestId, deviceId, action, actor, 'read action auto-approved');
      commitState(() => { requests.delete(requestId); rollbackLastAudit(); });
      return { status: 'approved', requestId };
    }

    let pendingCount = 0;
    for (const existing of requests.values()) {
      if (existing.status === 'pending' && existing.actor === actor) pendingCount += 1;
    }
    if (pendingCount >= maxPendingPerActor) {
      appendAudit('deny', requestId, deviceId, action, actor, 'denied: pending cap reached');
      return { status: 'denied', requestId, reason: 'pending cap reached' };
    }

    requests.set(requestId, rec);
    appendAudit('request', requestId, deviceId, action, actor, 'state action pending approval');
    commitState(() => { requests.delete(requestId); rollbackLastAudit(); });
    return { status: 'pending', requestId };
  }

  function approve(requestId, approver) {
    const rec = requests.get(requestId);
    if (!rec) return { ok: false, reason: 'unknown request' };
    if (typeof approver !== 'string' || approver === '') return { ok: false, reason: 'unknown approver' };
    if (rec.status !== 'pending') return { ok: false, reason: 'request not pending' };
    if (now() - rec.createdAt > approvalTtlMs) {
      rec.status = 'expired';
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: approval expired');
      return { ok: false, reason: 'approval expired' };
    }
    if (requireDistinctApprover && approver === rec.actor) {
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: self-approval not allowed');
      return { ok: false, reason: 'self-approval not allowed' };
    }
    rec.status = 'approved';
    appendAudit('approve', requestId, rec.deviceId, rec.action, rec.actor, `approved by ${approver}`);
    commitState(() => { rec.status = 'pending'; rollbackLastAudit(); });
    return { ok: true };
  }

  function reject(requestId, approver, reason) {
    const rec = requests.get(requestId);
    if (!rec) return { ok: false, reason: 'unknown request' };
    if (typeof approver !== 'string' || approver === '') return { ok: false, reason: 'unknown approver' };
    if (rec.status !== 'pending') return { ok: false, reason: 'request not pending' };
    if (now() - rec.createdAt > approvalTtlMs) {
      rec.status = 'expired';
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: rejection expired');
      return { ok: false, reason: 'approval expired' };
    }
    if (requireDistinctApprover && approver === rec.actor) {
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: self-rejection not allowed');
      return { ok: false, reason: 'self-rejection not allowed' };
    }
    rec.status = 'rejected';
    appendAudit('reject', requestId, rec.deviceId, rec.action, rec.actor, `rejected by ${approver}`);
    commitState(() => { rec.status = 'pending'; rollbackLastAudit(); });
    return { ok: true };
  }

  function execute(requestId) {
    const rec = requests.get(requestId);
    if (!rec) return { ok: false, error: 'unknown request' };
    if (rec.executed) {
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: replay not allowed');
      return { ok: false, error: 'replay not allowed' };
    }
    if (rec.status !== 'approved') {
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: request not approved');
      return { ok: false, error: 'request not approved' };
    }
    if (now() - rec.createdAt > approvalTtlMs) {
      rec.status = 'expired';
      appendAudit('deny', requestId, rec.deviceId, rec.action, rec.actor, 'denied: approval expired');
      return { ok: false, error: 'approval expired' };
    }
    rec.executed = true;
    rec.status = 'executed';
    try {
      persistState();
    } catch {
      // Fail closed: request stays consumed in memory, executor never runs.
      return { ok: false, error: 'state persistence failed; execution refused' };
    }
    const device = deviceMap.get(rec.deviceId);
    try {
      let result = executor ? executor(device, rec.action, rec.params) : { ok: false, error: 'no local adapter wired' };
      if (result && typeof result.then === 'function') {
        // Sync-only contract: an async executor would run after we report.
        result = { ok: false, error: 'executor must be synchronous' };
      } else if (!result || typeof result !== 'object') {
        result = { ok: false, error: 'executor returned invalid result' };
      }
      appendAudit('execute', requestId, rec.deviceId, rec.action, rec.actor, result.ok ? 'execution succeeded' : `execution failed: ${result.error ?? 'unknown'}`);
      try { persistState(); } catch { /* consumed flag already durable; audit tail rides next commit */ }
      return result;
    } catch (err) {
      appendAudit('execute', requestId, rec.deviceId, rec.action, rec.actor, 'execution failed: thrown error');
      try { persistState(); } catch { /* see above */ }
      return { ok: false, error: String(err.message ?? err) };
    }
  }

  function audit() {
    return auditEntries.map((e) => ({ ...e }));
  }

  return { request, approve, reject, execute, audit };
}
EOF_BUNDLE_fb2e6bbd186f
mkdir -p homerelay-demo/lib
cat > homerelay-demo/lib/dotship-bridge.mjs <<'EOF_BUNDLE_d79c05abc0f2'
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
EOF_BUNDLE_d79c05abc0f2
mkdir -p homerelay-demo/lib
cat > homerelay-demo/lib/media-adapter.mjs <<'EOF_BUNDLE_dbd35ff97f6b'
// Real local adapter for one device class: media playback via playerctl
// (MPRIS). This is the first adapter that actually touches a device, so it
// is deliberately narrow:
//
// - Fixed argv per action, spawnSync with shell:false. No request data is
//   ever interpolated into a command; params must be empty.
// - The binary must be an absolute path whose basename is exactly
//   "playerctl", a regular executable file, and not group/world-writable.
//   Pointing the adapter at /bin/rm (or any other program) fails closed at
//   config time instead of running fixed args against the wrong program.
// - Child environment is scrubbed to an allowlist (fixed PATH/LANG plus
//   XDG_RUNTIME_DIR / DBUS_SESSION_BUS_ADDRESS, which playerctl needs to
//   reach the user session bus). Broker secrets never reach the child.
// - stdout/stderr are never echoed back. Status is parsed against an
//   allowlist (playing/paused/stopped); failures map to fixed error
//   strings, so track titles, paths, or bus addresses cannot leak through
//   the bridge output scan.
// - Unsupported DotShip actions (queue-depth, eject, sync, restart, power)
//   return an honest failure and spawn nothing. playerctl cannot do them;
//   pretending otherwise would fake success.
// - play/pause confirm the resulting state with a follow-up status read and
//   report `confirmed` honestly (a player with nothing loaded may accept
//   "play" and stay stopped).
//
// Still local only: no listener, no hosting, no public device links. State
// actions only reach this adapter after HomeRelay approval, exactly once.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

export const MEDIA_SUPPORTED_ACTIONS = Object.freeze(['status', 'capabilities', 'play', 'pause']);
export const MEDIA_UNSUPPORTED_ACTIONS = Object.freeze(['queue-depth', 'eject', 'sync', 'restart', 'power']);

const OPTION_KEYS = new Set(['binary', 'player', 'timeoutMs', 'sourceEnv']);
const PLAYER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEVICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STATES = new Map([
  ['playing', 'playing'],
  ['paused', 'paused'],
  ['stopped', 'stopped'],
]);
const MAX_OUTPUT_BYTES = 4096;
const ENV_PASSTHROUGH = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.getPrototypeOf(v) === Object.prototype;
}

function validateBinary(binary) {
  if (typeof binary !== 'string' || binary === '' || /[\u0000-\u001f\u007f]/.test(binary)) {
    throw new TypeError('media adapter binary must be a non-empty path string');
  }
  if (!isAbsolute(binary)) {
    throw new TypeError('media adapter binary must be an absolute path');
  }
  if (basename(binary) !== 'playerctl') {
    throw new TypeError('media adapter binary basename must be exactly "playerctl"');
  }
  let st;
  try {
    st = lstatSync(binary);
  } catch {
    throw new TypeError('media adapter binary not found (install playerctl or pass its absolute path)');
  }
  // Resolve symlinks (distro playerctl is often a link) but require the
  // real target to be a regular file that is not group/world-writable:
  // a writable control binary is a tamper path around the approval gate.
  let real;
  try {
    real = realpathSync(binary);
    st = lstatSync(real);
  } catch {
    throw new TypeError('media adapter binary not found (install playerctl or pass its absolute path)');
  }
  if (!st.isFile()) throw new TypeError('media adapter binary must be a regular file');
  // A symlink named playerctl pointing at another program (e.g. /bin/rm)
  // must not inherit the fixed-argv trust: the real target must also be
  // named playerctl.
  if (basename(real) !== 'playerctl') {
    throw new TypeError('media adapter binary must resolve to a file named "playerctl"');
  }
  if (st.mode & 0o022) {
    throw new TypeError('media adapter binary must not be group/world-writable (chmod go-w)');
  }
  try {
    accessSync(real, constants.X_OK);
  } catch {
    throw new TypeError('media adapter binary is not executable');
  }
  return real;
}

function buildChildEnv(sourceEnv) {
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  for (const key of ENV_PASSTHROUGH) {
    const v = sourceEnv[key];
    if (typeof v !== 'string' || v === '' || v.length > 1024 || /[\u0000-\u001f\u007f]/.test(v)) continue;
    // Session bus must stay local: a tcp: bus address would turn this
    // local adapter into a network client. Runtime dir must be absolute.
    if (key === 'DBUS_SESSION_BUS_ADDRESS' && !v.startsWith('unix:')) continue;
    if (key === 'XDG_RUNTIME_DIR' && !isAbsolute(v)) continue;
    env[key] = v;
  }
  return env;
}

// createMediaAdapter({ binary?, player?, timeoutMs?, sourceEnv? })
// Returns an executor(device, action, params) for createRelay /
// createDotShipDeviceActionHandler. Throws TypeError fail-closed on any
// malformed option, before anything can execute.
export function createMediaAdapter(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('media adapter options must be a plain object');
  for (const k of Object.keys(options)) {
    if (!OPTION_KEYS.has(k)) throw new TypeError(`unknown media adapter option "${k}"`);
  }
  const binaryInput = options.binary ?? '/usr/bin/playerctl';
  const binary = validateBinary(binaryInput);
  const player = options.player;
  if (player !== undefined && (typeof player !== 'string' || !PLAYER_RE.test(player))) {
    throw new TypeError('media adapter player must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  }
  const timeoutMs = options.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30000) {
    throw new TypeError('media adapter timeoutMs must be an integer between 100 and 30000');
  }
  const sourceEnv = options.sourceEnv ?? process.env;
  if (!sourceEnv || typeof sourceEnv !== 'object' || Array.isArray(sourceEnv)) {
    throw new TypeError('media adapter sourceEnv must be an object');
  }
  const childEnv = buildChildEnv(sourceEnv);
  const prefixArgs = player === undefined ? [] : [`--player=${player}`];

  // One fixed-argv playerctl call. Returns {state} for status, {done:true}
  // for play/pause, or {error} with a fixed string. Raw child output is
  // consumed here and never returned.
  function runPlayerctl(command) {
    // Re-validate before every spawn: if the binary path was swapped
    // (symlink retargeted, permissions loosened) since config, refuse
    // instead of executing whatever now sits there.
    let current;
    try { current = validateBinary(binaryInput); } catch { return { error: 'media control binary unavailable' }; }
    if (current !== binary) return { error: 'media control binary changed since config' };
    const res = spawnSync(binary, [...prefixArgs, command], {
      shell: false,
      timeout: timeoutMs,
      killSignal: 'SIGKILL', // a child ignoring SIGTERM must not defeat the bound
      maxBuffer: MAX_OUTPUT_BYTES,
      env: childEnv,
      cwd: '/',
      input: '',
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.error) {
      if (res.error.code === 'ETIMEDOUT') return { error: 'media control timed out' };
      if (res.error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || res.error.code === 'ENOBUFS') {
        return { error: 'media control output too large' };
      }
      if (res.error.code === 'ENOENT' || res.error.code === 'EACCES') {
        return { error: 'media control binary unavailable' };
      }
      return { error: 'media control failed to start' };
    }
    if (res.status !== 0) {
      const stderr = typeof res.stderr === 'string' ? res.stderr : '';
      if (/No players found/i.test(stderr)) return { error: 'no media player found' };
      if (/No player could handle this command/i.test(stderr)) {
        return { error: 'media player cannot handle this command' };
      }
      return { error: 'media player control failed', exitCode: res.status };
    }
    if (command === 'status') {
      const raw = typeof res.stdout === 'string' ? res.stdout.trim().toLowerCase() : '';
      const state = STATES.get(raw);
      if (state === undefined) return { error: 'unrecognized player state' };
      return { state };
    }
    return { done: true };
  }

  function executor(device, action, params) {
    const name = device && typeof device === 'object'
      ? (typeof device.name === 'string' ? device.name : device.id)
      : undefined;
    const deviceName = typeof name === 'string' && DEVICE_NAME_RE.test(name) ? name : null;
    if (params !== undefined && (!isPlainObject(params) || Object.keys(params).length !== 0)) {
      return { ok: false, error: 'media adapter takes no params' };
    }
    if (action === 'capabilities') {
      return {
        ok: true,
        adapter: 'media-playerctl',
        device: deviceName,
        supported: [...MEDIA_SUPPORTED_ACTIONS],
        unsupported: [...MEDIA_UNSUPPORTED_ACTIONS],
      };
    }
    if (MEDIA_UNSUPPORTED_ACTIONS.includes(action)) {
      return { ok: false, error: `action not supported by media adapter: ${action}` };
    }
    if (action === 'status') {
      const out = runPlayerctl('status');
      if (out.error) return { ok: false, error: out.error, ...(out.exitCode !== undefined ? { exitCode: out.exitCode } : {}) };
      return { ok: true, adapter: 'media-playerctl', device: deviceName, state: out.state };
    }
    if (action === 'play' || action === 'pause') {
      const out = runPlayerctl(action);
      if (out.error) return { ok: false, error: out.error, ...(out.exitCode !== undefined ? { exitCode: out.exitCode } : {}) };
      // Confirm the effect instead of trusting exit 0: "play" with nothing
      // loaded is accepted by some players while staying stopped.
      const want = action === 'play' ? 'playing' : 'paused';
      const check = runPlayerctl('status');
      if (check.error) {
        return { ok: true, adapter: 'media-playerctl', device: deviceName, action, confirmed: false, state: null };
      }
      return {
        ok: true,
        adapter: 'media-playerctl',
        device: deviceName,
        action,
        confirmed: check.state === want,
        state: check.state,
      };
    }
    return { ok: false, error: 'unknown action for media adapter' };
  }

  return executor;
}
EOF_BUNDLE_dbd35ff97f6b
mkdir -p homerelay-demo/bin
cat > homerelay-demo/bin/homerelay.mjs <<'EOF_BUNDLE_d0be5a069070'
import { createRelay, verifyAuditChain } from '../lib/relay.mjs';
import { createDotShipDeviceActionHandler } from '../lib/dotship-bridge.mjs';
import { createMediaAdapter } from '../lib/media-adapter.mjs';
import { readFileSync } from 'node:fs';

function usage() {
  return 'Usage: homerelay <command>\n'
    + 'Commands:\n'
    + '  demo                          Run local approval-broker demo (exit 0 if all assertions hold)\n'
    + '  dotship-demo                  Run DotShip device_action bridge demo (fake device, exit 0 if all assertions hold)\n'
    + '  validate-config <file.json>   Validate a device config file\n'
    + '  audit-verify <file.jsonl>     Verify an audit JSONL hash chain\n'
    + '  media-probe [--binary=/abs/playerctl] [--player=name]\n'
    + '                                Read-only probe of the local media adapter (capabilities + status, nothing executed)';
}

function runDemo() {
  const devices = [
    {
      id: 'lamp-01',
      name: 'Living room lamp',
      kind: 'light',
      actions: {
        turn_on: { risk: 'state', description: 'Switch the lamp on' },
        get_brightness: { risk: 'read', description: 'Read current brightness level' },
      },
    },
    {
      id: 'thermostat-01',
      name: 'Hallway thermostat',
      kind: 'climate',
      actions: {
        set_temperature: { risk: 'state', description: 'Set target temperature', params: { temperature: { type: 'number', required: true, min: 40, max: 90 } } },
        get_temperature: { risk: 'read', description: 'Read current temperature' },
      },
    },
  ];

  let executed = 0;
  const relay = createRelay({
    devices,
    now: () => 1000,
    executor: (device, action) => {
      executed += 1;
      return { ok: true, device: device.id, action };
    },
  });

  let ok = true;
  function assert(cond, msg) {
    if (!cond) {
      ok = false;
      console.error(`DEMO FAIL: ${msg}`);
    } else {
      console.log(`DEMO OK: ${msg}`);
    }
  }

  // read auto-approve + execute
  const r1 = relay.request({ deviceId: 'lamp-01', action: 'get_brightness', actor: 'alice' });
  assert(r1.status === 'approved', 'read auto-approved');
  assert(typeof r1.requestId === 'string' && r1.requestId.length > 0, 'read request id present');
  const e1 = relay.execute(r1.requestId);
  assert(e1.ok === true, 'read executed once');
  assert(executed === 1, 'executor called once for read');

  // state pending
  const r2 = relay.request({ deviceId: 'lamp-01', action: 'turn_on', actor: 'alice' });
  assert(r2.status === 'pending', 'state action pending');

  // self-approve denied (distinct approver on)
  const self = relay.approve(r2.requestId, 'alice');
  assert(self.ok === false, 'self-approve denied');
  assert(self.reason === 'self-approval not allowed', 'self-approve reason');

  // distinct approve -> execute once
  const ap = relay.approve(r2.requestId, 'bob');
  assert(ap.ok === true, 'distinct approve accepted');
  const e2 = relay.execute(r2.requestId);
  assert(e2.ok === true, 'state executed once');
  assert(executed === 2, 'executor called twice total');

  // replay denied
  const e3 = relay.execute(r2.requestId);
  assert(e3.ok === false, 'replay denied');
  assert(e3.error === 'replay not allowed', 'replay reason');
  const e4 = relay.execute(r1.requestId);
  assert(e4.ok === false, 'read replay denied');

  // unknown device / action denied
  const u1 = relay.request({ deviceId: 'nonexistent', action: 'turn_on', actor: 'alice' });
  assert(u1.status === 'denied', 'unknown device denied');
  const u2 = relay.request({ deviceId: 'lamp-01', action: 'fly', actor: 'alice' });
  assert(u2.status === 'denied', 'unknown action denied');

  // param allowlist: out-of-range and unknown params denied, valid pending
  const bad1 = relay.request({ deviceId: 'thermostat-01', action: 'set_temperature', actor: 'alice', params: { temperature: 200 } });
  assert(bad1.status === 'denied', 'allowlist denies out-of-range temperature');
  const bad2 = relay.request({ deviceId: 'thermostat-01', action: 'set_temperature', actor: 'alice', params: { temperature: 72, turbo: true } });
  assert(bad2.status === 'denied', 'allowlist denies unknown param');
  const good = relay.request({ deviceId: 'thermostat-01', action: 'set_temperature', actor: 'alice', params: { temperature: 72 } });
  assert(good.status === 'pending', 'allowlist accepts valid temperature');

  // audit chain verify ok
  const entries = relay.audit();
  const vr = verifyAuditChain(entries);
  assert(vr.ok === true, `audit chain verify ok (${entries.length} entries)`);

  console.log(ok ? 'DEMO PASS' : 'DEMO FAIL');
  return ok ? 0 : 1;
}

function runDotShipDemo() {
  let executed = 0;
  const handler = createDotShipDeviceActionHandler({
    registry: { devices: [{ name: 'media-box', handle: 'media-box.dotship', role: 'Media endpoint', status: 'registered', capabilities: ['playback'] }] },
    executor: (device, action) => { executed += 1; return { ok: true, device: device.name, action }; },
  });
  let ok = true;
  const assert = (cond, msg) => { if (!cond) { ok = false; console.error(`DEMO FAIL: ${msg}`); } else console.log(`DEMO OK: ${msg}`); };
  const read = handler.deviceAction({ name: 'media-box', action: 'status' });
  assert(read.result === 'read-only' && read.ok === true && executed === 1, 'DotShip read action executes once via local adapter');
  const state = handler.deviceAction({ name: 'media-box', action: 'restart' });
  assert(state.result === 'pending-approval' && state.executed === false && executed === 1, 'DotShip state action pending, nothing executed');
  assert(handler.approve(state.requestId, 'dotship-agent').ok === false, 'requesting agent cannot self-approve');
  assert(handler.approve(state.requestId, 'owner').ok === true, 'distinct approver accepted');
  assert(handler.execute(state.requestId).ok === true && executed === 2, 'approved state action executes once');
  assert(handler.execute(state.requestId).error === 'replay not allowed' && executed === 2, 'replay denied');
  assert(handler.deviceAction({ name: 'media-box', action: 'shell' }).result === 'denied', 'non-allowlisted action denied');
  assert(verifyAuditChain(handler.audit()).ok === true, 'audit chain verify ok');
  console.log(ok ? 'DOTSHIP DEMO PASS' : 'DOTSHIP DEMO FAIL');
  return ok ? 0 : 1;
}

function runValidateConfig(file) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`Invalid JSON: ${err.message}`);
    return 1;
  }
  try {
    createRelay(config);
  } catch (err) {
    console.error(`Invalid config: ${err.message}`);
    return 1;
  }
  let actions = 0;
  let schemas = 0;
  for (const d of config.devices) {
    actions += Object.keys(d.actions).length;
    for (const a of Object.values(d.actions)) if (a.params !== undefined) schemas += 1;
  }
  console.log(`Valid config: ${config.devices.length} device(s), ${actions} action(s), ${schemas} param allowlist(s)`);
  return 0;
}

function runAuditVerify(file) {
  let entries;
  try {
    const text = readFileSync(file, 'utf8');
    entries = text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  } catch (err) {
    console.error(`Cannot read/parse audit file: ${err.message}`);
    return 1;
  }
  const vr = verifyAuditChain(entries);
  if (vr.ok) {
    console.log(`Audit chain valid: ${entries.length} entry(ies)`);
    return 0;
  }
  console.error(`Audit chain broken at seq ${vr.badSeq}`);
  return 1;
}

function runMediaProbe(args) {
  const options = {};
  for (const a of args) {
    if (a.startsWith('--binary=')) options.binary = a.slice('--binary='.length);
    else if (a.startsWith('--player=')) options.player = a.slice('--player='.length);
    else {
      console.error(`Unknown media-probe argument: ${a}`);
      return 2;
    }
  }
  let executor;
  try {
    executor = createMediaAdapter(options);
  } catch (err) {
    console.error(`Media adapter unavailable: ${err.message}`);
    return 1;
  }
  const device = { name: 'media-player' };
  const capabilities = executor(device, 'capabilities', {});
  const status = executor(device, 'status', {});
  console.log(JSON.stringify({ capabilities, status }, null, 2));
  // Binary is valid and wired; "no media player found" is a healthy probe
  // result on a machine with nothing playing, not a wiring failure.
  return 0;
}

const [, , command, arg] = process.argv;

switch (command) {
  case 'demo':
    process.exit(runDemo());
  case 'dotship-demo':
    process.exit(runDotShipDemo());
  case 'validate-config':
    if (!arg) {
      console.error('Missing <file.json>');
      process.exit(2);
    }
    process.exit(runValidateConfig(arg));
  case 'audit-verify':
    if (!arg) {
      console.error('Missing <file.jsonl>');
      process.exit(2);
    }
    process.exit(runAuditVerify(arg));
  case 'media-probe':
    process.exit(runMediaProbe(process.argv.slice(3)));
  default:
    process.stderr.write(usage() + '\n');
    process.exit(2);
}
EOF_BUNDLE_d0be5a069070
node homerelay-demo/bin/homerelay.mjs demo
