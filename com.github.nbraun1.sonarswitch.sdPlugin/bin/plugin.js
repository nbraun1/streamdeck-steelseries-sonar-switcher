'use strict';

const { WebSocketClient } = require('./ws');
const { log } = require('./log');
const sonar = require('./sonar');
const store = require('./store');
const { buildPlan, normalizeSettings, remapDevices } = require('./settings');

const PROFILE_ACTION = 'com.github.nbraun1.sonarswitch.profile';
const SETTLE_RESEND_MS = 1500;
const RESTORE_RETRY_MS = 5000;
const RESTORE_MAX_ATTEMPTS = 60; // GG may start after Stream Deck; keep trying for ~5 minutes

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

process.on('uncaughtException', (e) => log('uncaughtException', e.stack || e));
process.on('unhandledRejection', (e) => log('unhandledRejection', (e && e.stack) || e));

// ---------------------------------------------------------------- Stream Deck connection

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^-/, '')] = argv[i + 1];
  return out;
}

const args = parseArgs(process.argv.slice(2));
const ws = new WebSocketClient(Number(args.port));
sonar.warmUp();

function send(event, context, payload, action) {
  const msg = { event, context };
  if (action) msg.action = action;
  if (payload !== undefined) msg.payload = payload;
  ws.send(JSON.stringify(msg));
}

ws.on('open', () => {
  ws.send(JSON.stringify({ event: args.registerEvent, uuid: args.pluginUUID }));
  log('registered with Stream Deck');
  restoreOnStartup();
});
ws.on('close', () => {
  log('Stream Deck connection closed');
  process.exit(0);
});
ws.on('error', (e) => log('websocket error', e));
ws.on('message', (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  handleEvent(msg).catch((e) => log('handler error', msg.event, e.stack || e));
});

// ---------------------------------------------------------------- applying plans

// Applying a plan takes several requests (and seconds after a device switch);
// running two at once would interleave them, so they run one after another.
let queue = Promise.resolve();
function exclusive(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

function isEmpty(plan) {
  return ['devices', 'mute', 'volume'].every((k) => Object.keys(plan[k] || {}).length === 0);
}

// Saved device ids can go stale (e.g. driver reinstall); fall back to the saved name.
function resolveDevice(id, list, names) {
  if (list.some((d) => d.id === id)) return list.find((d) => d.id === id);
  const name = names && names[id];
  const byName = name && list.find((d) => d.name === name);
  if (byName) return byName;
  throw new sonar.SonarError('DEVICE_NOT_FOUND', `Device not found: ${name || id}`, { device: name || id });
}

function unsupportedMode(mode) {
  return new sonar.SonarError('UNSUPPORTED_MODE', `Sonar is in "${mode}" mode - only classic mode is supported`, { mode });
}

// Applies a plan to Sonar. Returns what was applied (with resolved device ids),
// the names of the devices used and the names of devices that were not
// available (e.g. a headset that is switched off). Those are left out; the
// rest of the plan, mute and volume included, is still applied.
async function applyPlan(plan, names) {
  const mode = await sonar.getMode();
  if (mode !== 'classic') throw unsupportedMode(mode);

  const [devices, current] = await Promise.all([sonar.getAudioDevices(), sonar.getState()]);
  const applied = { devices: {}, mute: { ...plan.mute }, volume: { ...plan.volume } };
  const appliedNames = {};

  // Resolve every device before switching anything, so a missing device never
  // leaves Sonar half switched.
  const targets = {};
  const missing = new Set();
  for (const [ch, id] of Object.entries(plan.devices)) {
    try {
      targets[ch] = resolveDevice(id, ch === 'mic' ? devices.inputs : devices.outputs, names);
    } catch (e) {
      if (e.code !== 'DEVICE_NOT_FOUND') throw e;
      log(`skipping ${ch}:`, e);
      missing.add(e.params.device);
    }
  }

  // Only switch channels whose device actually changes: a switch rebuilds the
  // channel's audio path.
  const switched = [];
  for (const [ch, device] of Object.entries(targets)) {
    if (current.devices[ch] !== device.id) {
      await sonar.setDevice(ch, device.id);
      switched.push(ch);
    }
    applied.devices[ch] = device.id;
    appliedNames[device.id] = device.name;
  }

  if (switched.length > 0) await sonar.waitForRedirections(switched);
  await sonar.setMuteAndVolume({ mute: plan.mute, volume: plan.volume, current, virtual: devices.virtual });

  // After a device switch, send the volumes once more in case the audio path
  // was still settling the first time.
  if (switched.length > 0 && Object.keys(plan.volume).length > 0) {
    await sleep(SETTLE_RESEND_MS);
    await sonar.setMuteAndVolume({ mute: {}, volume: plan.volume, current: await sonar.getState(), virtual: devices.virtual });
  }
  return { applied, names: appliedNames, missing: [...missing] };
}

let restoreCancelled = false;

// Returns the names of skipped devices and, if devices were found under a new
// id, the settings with those ids updated (otherwise null).
function applyProfile(context, settings) {
  // A key press wins over a restore that is still waiting for GG/Sonar.
  restoreCancelled = true;
  return exclusive(async () => {
    const plan = buildPlan(settings);
    const { applied, names, missing } = await applyPlan(plan, settings.names);
    try {
      store.record(applied, names);
    } catch (e) {
      log('could not save state:', e);
    }
    log('applied', context, applied);

    const remap = {};
    for (const [ch, id] of Object.entries(plan.devices)) {
      if (applied.devices[ch] && applied.devices[ch] !== id) remap[id] = applied.devices[ch];
    }
    return { missing, updated: remapDevices(settings, remap, names) };
  });
}

// Errors worth retrying while GG/Sonar is still starting up.
function isRetryable(e) {
  if (!(e instanceof sonar.SonarError)) return !/HTTP \d{3}/.test(e.message);
  return ['GG_NOT_FOUND', 'GG_NOT_RUNNING', 'SONAR_NOT_READY'].includes(e.code);
}

// Re-apply the setup stored by the last key presses, waiting for GG/Sonar if needed.
async function restoreOnStartup() {
  const saved = store.load();
  const plan = { devices: saved.devices, mute: saved.mute, volume: saved.volume };
  if (isEmpty(plan)) {
    log('nothing to restore');
    return;
  }
  for (let attempt = 1; attempt <= RESTORE_MAX_ATTEMPTS; attempt++) {
    try {
      const done = await exclusive(async () => {
        if (restoreCancelled) return false;
        await applyPlan(plan, saved.names);
        return true;
      });
      log(done ? `restored state from ${store.STATE_FILE}` : 'restore skipped: a key was pressed', plan);
      return;
    } catch (e) {
      if (!isRetryable(e)) {
        log('restore failed:', e);
        return;
      }
      if (attempt === 1) log('restore waiting for Sonar:', e);
      await sleep(RESTORE_RETRY_MS);
    }
  }
  log('giving up on restoring state');
}

// ---------------------------------------------------------------- key state

// context -> { settings, state, lastError, lastSkipped }
const visible = new Map();

// The key pressed last (with success) is lit (state 1), all others are not;
// Sonar is not asked. Every successful press stores a stamp both in the key's
// settings (pressedAt) and in the state file; the key whose stamp matches is
// the one pressed last. This survives restarts, page changes and edits in the
// property inspector, and needs no stable key context.
let activeStamp = store.load().active;

function isActive(settings) {
  return activeStamp != null && settings.pressedAt === activeStamp;
}

function setKeyState(context, state) {
  const entry = visible.get(context);
  if (!entry || entry.state === state) return;
  entry.state = state;
  send('setState', context, { state });
}

function refreshKeys() {
  for (const [context, entry] of visible) setKeyState(context, isActive(entry.settings) ? 1 : 0);
}

// Marks the key as the one pressed last; settings are the key's current ones.
function markPressed(context, settings) {
  const stamp = Date.now();
  const marked = { ...settings, pressedAt: stamp };
  send('setSettings', context, marked);
  const entry = visible.get(context);
  if (entry) entry.settings = marked;
  activeStamp = stamp;
  try {
    store.setActive(stamp);
  } catch (e) {
    log('could not save active key:', e);
  }
  refreshKeys();
}

// ---------------------------------------------------------------- property inspector

// Error as sent to the property inspector, which shows it in Stream Deck's language.
function toInspectorError(e) {
  return { code: e.code || 'UNKNOWN', params: e.params || {}, message: e.message };
}

// Device lists, Sonar's current setup, the last error a key press ran into and
// the devices the last key press had to skip.
async function inspectorData(context) {
  const entry = visible.get(context);
  const lastError = entry && entry.lastError ? toInspectorError(entry.lastError) : null;
  const lastSkipped = (entry && entry.lastSkipped) || [];
  try {
    const [mode, { outputs, inputs }, current] = await Promise.all([sonar.getMode(), sonar.getAudioDevices(), sonar.getState()]);
    const error = mode !== 'classic' ? toInspectorError(unsupportedMode(mode)) : null;
    return { type: 'devices', mode, outputs, inputs, current, error, lastError, lastSkipped };
  } catch (e) {
    return { type: 'devices', error: toInspectorError(e), lastError, lastSkipped, outputs: [], inputs: [] };
  }
}

// ---------------------------------------------------------------- events

// Settings in the current format; migrated settings are stored back once.
function currentSettings(context, raw) {
  const { settings, changed } = normalizeSettings(raw);
  if (changed) {
    send('setSettings', context, settings);
    log('migrated settings', context);
  }
  return settings;
}

async function handleEvent(msg) {
  const { event, context, action, payload } = msg;
  if (action && action !== PROFILE_ACTION) return;

  switch (event) {
    case 'willAppear': {
      const settings = currentSettings(context, payload.settings);
      visible.set(context, { settings, state: payload.state });
      setKeyState(context, isActive(settings) ? 1 : 0);
      break;
    }

    case 'willDisappear':
      visible.delete(context);
      break;

    case 'didReceiveSettings':
      if (visible.has(context)) {
        const settings = currentSettings(context, payload.settings);
        visible.get(context).settings = settings;
        setKeyState(context, isActive(settings) ? 1 : 0);
      }
      break;

    case 'keyUp': {
      const entry = visible.get(context);
      const settings = normalizeSettings(payload.settings).settings;
      try {
        const { missing, updated } = await applyProfile(context, settings);
        if (updated) log('updated device ids', context);
        markPressed(context, updated || settings);
        if (entry) {
          entry.lastError = null;
          entry.lastSkipped = missing;
        }
        send('showOk', context);
      } catch (e) {
        log('apply failed:', e);
        if (entry) {
          entry.lastError = e;
          entry.lastSkipped = [];
        }
        send('showAlert', context);
      }
      break;
    }

    case 'sendToPlugin':
      if (payload && payload.cmd === 'getDevices') {
        send('sendToPropertyInspector', context, await inspectorData(context), action);
      }
      break;
  }
}
