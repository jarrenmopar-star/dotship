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
