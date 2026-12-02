import { deployReserve } from './lib/reserve-deployment.mjs';
try {
  let previousReserve;
  const flags = process.argv.slice(2);
  for (let i = 0; i < flags.length; ++i) {
    if (flags[i] === '--previous-reserve' && flags[i + 1]) previousReserve = flags[++i];
    else if (flags[i] !== '--broadcast') throw new Error('Usage: npm run contracts:reserve:deploy -- [--previous-reserve <current reserve>] [--broadcast]');
  }
  console.log(JSON.stringify(await deployReserve({ broadcast: flags.includes('--broadcast'), previousReserve }), null, 2));
} catch (error) {
  console.error(error.code ? 'Reserve deployment could not complete. Check configuration, saved progress and the RPC.' : error.message);
  process.exitCode = 1;
}
