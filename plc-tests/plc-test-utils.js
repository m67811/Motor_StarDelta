'use strict';

const NodeS7 = require('../app/node_modules/nodes7');

require('../app/load-local-env');

const TAGS = Object.freeze({
  CmdStart: 'DB1,X0.0',
  CmdStop: 'DB1,X0.1',
  MotorState: 'DB1,BYTE1'
});

const STATES = Object.freeze({
  STOP: 0,
  STAR: 10
});

const CONNECTION = Object.freeze({
  host: process.env.PLC_HOST || '192.168.0.106',
  port: readInteger('PLC_PORT', 102, 1, 65535),
  rack: readInteger('PLC_RACK', 0, 0, 7),
  slot: readInteger('PLC_SLOT', 1, 0, 31)
});

const COMMAND_PULSE_MS = readInteger('PLC_COMMAND_PULSE_MS', 300, 1, 60000);
const POLL_INTERVAL_MS = readInteger('PLC_POLL_INTERVAL_MS', 100, 10, 5000);

function readInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function requireInteger(name, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    throw new Error(`Set ${name} to the value configured in the TIA Portal project`);
  }

  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connect(plc) {
  return new Promise((resolve, reject) => {
    plc.initiateConnection(CONNECTION, (err) => {
      if (err) {
        reject(new Error(`S7 connection failed: ${err.message || err}`));
        return;
      }

      plc.setTranslationCB((tag) => TAGS[tag]);
      plc.addItems(Object.keys(TAGS));
      resolve();
    });
  });
}

function disconnect(plc) {
  return new Promise((resolve) => plc.dropConnection(resolve));
}

function readAll(plc) {
  return new Promise((resolve, reject) => {
    plc.readAllItems((bad, values) => {
      if (bad) {
        reject(new Error('PLC read failed'));
        return;
      }
      resolve(values);
    });
  });
}

function writeItem(plc, tag, value) {
  return new Promise((resolve, reject) => {
    plc.writeItems(tag, value, (bad) => {
      if (bad) {
        reject(new Error(`PLC write failed: ${tag} = ${value}`));
        return;
      }
      resolve();
    });
  });
}

async function withPlc(run) {
  const plc = new NodeS7();
  await connect(plc);
  try {
    await run(plc);
  } finally {
    await disconnect(plc);
  }
}

function assertReady(values) {
  if (values.MotorState !== STATES.STOP ||
      values.CmdStart !== false ||
      values.CmdStop !== false) {
    throw new Error(
      `Unsafe starting state: MotorState=${values.MotorState}, ` +
      `CmdStart=${values.CmdStart}, CmdStop=${values.CmdStop}. ` +
      'Expected STOP (0) with both commands false.'
    );
  }
}

async function pulseStart(plc) {
  await writeItem(plc, 'CmdStart', true);
  try {
    await sleep(COMMAND_PULSE_MS);
  } finally {
    await writeItem(plc, 'CmdStart', false);
  }
}

async function stopAndConfirm(plc, timeoutMs = 3000) {
  await writeItem(plc, 'CmdStart', false);
  await writeItem(plc, 'CmdStop', true);
  try {
    await sleep(COMMAND_PULSE_MS);
  } finally {
    await writeItem(plc, 'CmdStop', false);
  }

  return waitForState(plc, STATES.STOP, timeoutMs);
}

async function waitForState(plc, expectedState, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let latest;

  do {
    const values = await readAll(plc);
    latest = values.MotorState;
    if (latest === expectedState) return values;
    await sleep(POLL_INTERVAL_MS);
  } while (Date.now() < deadline);

  throw new Error(
    `Timed out after ${timeoutMs} ms waiting for MotorState=${expectedState}; ` +
    `last value was ${latest}`
  );
}

module.exports = {
  STATES,
  assertReady,
  readAll,
  requireInteger,
  stopAndConfirm,
  pulseStart,
  waitForState,
  withPlc
};
