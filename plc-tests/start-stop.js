'use strict';

const {
  STATES,
  assertReady,
  readAll,
  stopAndConfirm,
  pulseStart,
  waitForState,
  withPlc
} = require('./plc-test-utils');

async function main() {
  await withPlc(async (plc) => {
    const initial = await readAll(plc);
    assertReady(initial);
    console.log('Before start:', initial.MotorState);

    let startAttempted = false;
    try {
      startAttempted = true;
      await pulseStart(plc);
      const started = await waitForState(plc, STATES.STAR, 3000);
      console.log('After start:', started.MotorState);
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
