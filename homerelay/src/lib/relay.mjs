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
