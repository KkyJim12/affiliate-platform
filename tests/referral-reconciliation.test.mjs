import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Execute the actual Nitro plugin with controlled timers and service boundaries.
const source = ts.transpileModule(readFileSync(new URL('../server/plugins/referral-reconciliation.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture({ ready = async () => ({ name: 'evm_sends' }), chain = async () => {}, websocket = false } = {}) {
  const calls = { database: 0, chain: 0, sends: 0, external: 0, ledger: 0 };
  let tick, interval, close, cleared = false, unreferenced = false;
  let notify, listenerConfig, listenerStopped = false;
  const timer = { unref() { unreferenced = true; } };
  const services = {
    '../utils/database': { db: () => ({ one: async () => { calls.database++; return ready(); } }) },
    '../utils/referral-chain': { reconcilePendingChainOperations: async () => { calls.chain++; await chain(); } },
    '../utils/evm-send': { reconcilePendingEvmSends: async () => { calls.sends++; } },
    '../utils/external-wallet': { reconcileExternalOperations: async () => { calls.external++; } },
    '../utils/compensation': { processLedgerReferralUpgrades: async () => { calls.ledger++; } },
    '../utils/network': { appNetwork: () => ({ chainId: 80002 }) },
    '../lib/reserve-event-listener': { startReserveEventListener(config, callback) {
      listenerConfig = config; notify = callback;
      return () => { listenerStopped = true; };
    } },
  };
  const context = {
    exports: {}, require: name => { assert.ok(services[name], `Unexpected service: ${name}`); return services[name]; },
    defineNitroPlugin: callback => callback,
    useRuntimeConfig: () => ({ evm: { wsRpcUrl: websocket ? 'ws://127.0.0.1:8545' : '' },
      referral: { paymentMode: 'contract', reserveAddress: 'reserve', contractAddress: 'distributor' } }),
    setInterval(callback, milliseconds) { tick = callback; interval = milliseconds; return timer; },
    clearInterval(value) { assert.equal(value, timer); cleared = true; },
  };
  runInNewContext(source, context);
  context.exports.default({ hooks: { hook(name, callback) { assert.equal(name, 'close'); close = callback; } } });
  return { calls, tick: () => tick(), notify: () => notify(), close: () => close(), interval, listenerConfig,
    get listenerStopped() { return listenerStopped; },
    get cleared() { return cleared; }, get unreferenced() { return unreferenced; } };
}

test('two-second worker waits for database readiness, runs every service and clears its timer on shutdown', async () => {
  let ready = false;
  const worker = fixture({ ready: async () => ({ name: ready ? 'evm_sends' : null }) });
  assert.equal(worker.interval, 2000);
  assert.equal(worker.unreferenced, true);
  worker.tick(); await flush();
  assert.equal(worker.calls.chain, 0);
  ready = true;
  worker.tick(); await flush();
  assert.deepEqual(worker.calls, { database: 2, chain: 1, sends: 1, external: 1, ledger: 1 });
  worker.close(); assert.equal(worker.cleared, true);
});

test('a payout notification reconciles immediately and shuts down the listener with the worker', async () => {
  const worker = fixture({ websocket: true });
  assert.equal(worker.listenerConfig.url, 'ws://127.0.0.1:8545');
  assert.equal(worker.listenerConfig.chainId, 80002);
  assert.equal(worker.listenerConfig.distributorAddress, 'distributor');
  worker.notify(); await flush();
  assert.equal(worker.calls.chain, 1);
  worker.close();
  assert.equal(worker.listenerStopped, true);
  worker.notify(); worker.tick(); await flush();
  assert.equal(worker.calls.chain, 1);
});

test('notifications during a slow pass coalesce into a follow-up without overlapping work', async () => {
  let finish, passes = 0, active = 0, maximum = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const worker = fixture({ websocket: true, chain: async () => {
    maximum = Math.max(maximum, ++active);
    if (++passes === 1) await pending;
    active--;
  } });
  worker.tick(); await flush();
  worker.notify(); worker.notify(); worker.notify(); await flush();
  assert.equal(passes, 1);
  finish(); await flush();
  assert.equal(passes, 2);
  assert.equal(maximum, 1);
  worker.close();
});

test('worker skips overlapping ticks until slow blockchain reconciliation completes', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const worker = fixture({ chain: () => pending });
  worker.tick(); await flush();
  worker.tick(); worker.tick(); await flush();
  assert.equal(worker.calls.database, 1);
  assert.equal(worker.calls.chain, 1);
  finish(); await flush();
  worker.tick(); await flush();
  assert.equal(worker.calls.chain, 2);
});

test('worker retries after database and individual service failures without stopping other services', async () => {
  let ready = false;
  const worker = fixture({ ready: async () => {
    if (!ready) throw new Error('Database starting');
    return { name: 'evm_sends' };
  }, chain: async () => { throw new Error('RPC unavailable'); } });
  worker.tick(); await flush();
  ready = true;
  worker.tick(); await flush();
  worker.tick(); await flush();
  assert.deepEqual(worker.calls, { database: 3, chain: 2, sends: 2, external: 2, ledger: 2 });
});
