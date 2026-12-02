import { deployReserve } from './lib/reserve-deployment.mjs';
try {
  if (process.argv.slice(2).some(arg => arg !== '--broadcast')) throw new Error('Usage: npm run contracts:reserve:deploy -- [--broadcast]');
  console.log(JSON.stringify(await deployReserve({ broadcast: process.argv.includes('--broadcast') }), null, 2));
} catch (error) {
  console.error(error.code ? 'Reserve deployment could not complete. Check configuration, saved progress and the RPC.' : error.message);
  process.exitCode = 1;
}
