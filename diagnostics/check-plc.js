'use strict';

require('../app/load-local-env');

const { readAll, withPlc } = require('../plc-tests/plc-test-utils');

async function main() {
  const host = process.env.PLC_HOST;
  if (!host) throw new Error('PLC_HOST is missing. Run `npm --prefix app run diagnose` first.');

  console.log('[1/3] Target address:');
  console.log(`      ${host}:${process.env.PLC_PORT || '102'} (rack ${process.env.PLC_RACK || '0'}, slot ${process.env.PLC_SLOT || '1'})`);
  console.log('[2/3] Connecting to NetToPLCSim and reading DB1 tags. No PLC commands will be written.');

  await withPlc(async (plc) => {
    const values = await readAll(plc);
    console.log('[3/3] Read-only check passed:');
    console.log(`      CmdStart: ${values.CmdStart}`);
    console.log(`      CmdStop: ${values.CmdStop}`);
    console.log(`      MotorState: ${values.MotorState}`);
  });
}

main().catch((err) => {
  console.error('Connection check failed:', err.message);
  process.exitCode = 1;
});
