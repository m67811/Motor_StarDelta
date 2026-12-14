'use strict';

const {
  STATES,
  assertReady,
  readAll,
  requireInteger,
  stopAndConfirm,
  pulseStart,
  waitForState,
  withPlc
} = require('./plc-test-utils');

async function main() {
  const deltaState = requireInteger('MOTOR_STATE_DELTA', 1, 255);
  const transitionTimeoutMs = requireInteger('STAR_DELTA_TIMEOUT_MS', 1, 600000);

  await withPlc(async (plc) => {
    const initial = await readAll(plc);
    assertReady(initial);
    console.log('Before start:', initial.MotorState);

    let startAttempted = false;
    try {
      startAttempted = true;
      await pulseStart(plc);

      const star = await waitForState(plc, STATES.STAR, 3000);
      console.log('After start (STAR):', star.MotorState);

      const delta = await waitForState(plc, deltaState, transitionTimeoutMs);
      console.log('After transition (DELTA):', delta.MotorState);
    } finally {
      if (startAttempted) {
        const stopped = await stopAndConfirm(plc);
        console.log('After stop:', stopped.MotorState);
      }
    }
  });
}

main().catch((err) => {
  console.error('Test failed:', err.message);
  process.exitCode = 1;
});
