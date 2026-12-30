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
