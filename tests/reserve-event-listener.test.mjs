import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Interface, id } from 'ethers';
import * as ethers from 'ethers';
import ts from 'typescript';
import { referralContractAbi } from '../shared/referral-contract.ts';
import { startReserveEventListener } from '../server/lib/reserve-event-listener.ts';
import { network } from 'hardhat';

const source = ts.transpileModule(readFileSync(new URL('../server/lib/reserve-event-listener.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const distributor = '0x1111111111111111111111111111111111111111';
const member = '0x2222222222222222222222222222222222222222';
const events = new Interface(referralContractAbi);

function fixture() {
  const sockets = [], timeouts = [], intervals = [];
  let activity = 0, now = 0;
  class Socket {
    sent = [];
    closed = false;
    constructor(url) { assert.equal(url, 'ws://localhost:8545'); sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    open() { this.onopen?.(); }
    receive(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
    respond(method, result) {
      const request = this.sent.findLast(item => item.method === method);
      assert.ok(request, `No ${method} request`);
      this.receive({ jsonrpc: '2.0', id: request.id, result });
    }
    subscribe() {
      this.open(); this.respond('eth_chainId', '0x13882');
      for (const request of this.sent.filter(item => item.method === 'eth_subscribe')) {
        this.receive({ jsonrpc: '2.0', id: request.id, result: request.params[0] });
      }
    }
    notify(subscription, result) { this.receive({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription, result } }); }
  }
  const timer = (queue, callback, milliseconds) => {
    const item = { callback, milliseconds, cleared: false, unref() {} };
    queue.push(item); return item;
  };
  const context = { exports: {}, URL, WebSocket: Socket, Date: { now: () => now },
    require: name => name === 'ethers' ? ethers : { referralContractAbi },
    setTimeout: (callback, ms) => timer(timeouts, callback, ms), clearTimeout: timer => { timer.cleared = true; },
    setInterval: (callback, ms) => timer(intervals, callback, ms), clearInterval: timer => { timer.cleared = true; },
  };
  runInNewContext(source, context);
  const start = config => context.exports.startReserveEventListener({ url: 'ws://localhost:8545', chainId: 80002, distributorAddress: distributor, ...config }, () => { activity++; });
  const stop = start();
  return { sockets, timeouts, intervals, stop, start, advance: ms => { now += ms; }, get activity() { return activity; } };
}

function log(name, values, changes = {}) {
  return { address: distributor, ...events.encodeEventLog(events.getEvent(name), values), removed: false, ...changes };
}
const payout = (changes = {}, kind = 0, depth = 3, redirected = false, amount = 5_000_000n) =>
  log('SharePaid', [id('purchase'), kind, depth, member, amount, redirected], changes);

test('listener validates the chain, subscribes to payout events and wakes on last-row payments and released commissions', () => {
  const f = fixture(), socket = f.sockets[0];
  socket.open();
  assert.deepEqual(socket.sent.map(item => item.method), ['eth_chainId']);
  socket.respond('eth_chainId', '0x13882');
  const subscriptions = socket.sent.filter(item => item.method === 'eth_subscribe');
  assert.deepEqual(subscriptions.map(item => item.params[0]), ['logs', 'newHeads']);
  assert.equal(subscriptions[0].params[1].address, distributor);
  assert.deepEqual(subscriptions[0].params[1].topics, [[events.getEvent('SharePaid').topicHash, events.getEvent('HeldCommissionReleased').topicHash]]);
  for (const request of subscriptions) socket.receive({ id: request.id, result: request.params[0] });
  assert.equal(f.activity, 1); // Reconnect/startup catch-up.
  socket.notify('logs', payout());
  socket.notify('logs', log('HeldCommissionReleased', [member, 5_000_000n]));
  socket.notify('newHeads', { number: '0x100' });
  assert.equal(f.activity, 4);
  f.stop();
});

test('other rows, bonus/fee shares, redirections, held payouts, removed and malformed logs never trigger collection', () => {
  const f = fixture(), socket = f.sockets[0]; socket.subscribe();
  for (const item of [payout({}, 0, 1), payout({}, 0, 2), payout({}, 1), payout({}, 2),
    payout({}, 0, 3, true), payout({}, 0, 3, false, 0n), payout({ removed: true }), payout({ address: member }),
    log('ShareHeld', [id('held'), 0, 3, member, 5_000_000n]), log('HeldCommissionReleased', [member, 0n]),
    { address: distributor, topics: [], data: 'invalid' }, null]) socket.notify('logs', item);
  socket.notify('unknown-subscription', payout());
  socket.onmessage({ data: 'invalid json' });
  assert.equal(f.activity, 1);
  f.stop();
});

test('wrong-chain sockets do not subscribe; failures back off and reconnect with a catch-up pass', () => {
  const f = fixture(), first = f.sockets[0];
  first.open(); first.respond('eth_chainId', '0x89');
  assert.equal(f.activity, 0);
  assert.equal(first.closed, true);
  assert.equal(first.sent.length, 1);
  assert.equal(f.timeouts[0].milliseconds, 1000);
  f.timeouts[0].callback();
  const second = f.sockets[1]; second.open(); second.respond('eth_chainId', '0x89');
  assert.equal(f.timeouts[1].milliseconds, 2000);
  f.timeouts[1].callback();
  const third = f.sockets[2]; third.subscribe();
  assert.equal(f.activity, 1);
  third.onclose();
  assert.equal(f.timeouts[2].milliseconds, 1000);
  f.stop();
  assert.equal(f.timeouts[2].cleared, true);
  f.timeouts[2].callback();
  assert.equal(f.sockets.length, 3);
});

test('subscription errors, failed handshakes and unanswered heartbeats reconnect without authorizing transfers', () => {
  const f = fixture(), first = f.sockets[0];
  first.open(); first.respond('eth_chainId', '0x13882');
  first.receive({ id: first.sent[1].id, error: { code: -32601, message: 'Subscriptions unavailable' } });
  assert.equal(first.closed, true); assert.equal(f.activity, 0);
  f.timeouts[0].callback();
  const second = f.sockets[1];
  f.advance(30_000); f.intervals[0].callback();
  assert.equal(second.closed, true);
  f.timeouts[1].callback();
  const third = f.sockets[2]; third.subscribe();
  f.intervals[0].callback();
  assert.equal(third.sent.at(-1).method, 'eth_blockNumber');
  f.advance(30_000); f.intervals[0].callback();
  assert.equal(third.closed, true);
  assert.equal(f.activity, 1);
  f.stop();
  assert.equal(f.intervals[0].cleared, true);
});

test('invalid WebSocket URLs fail before starting a connection', () => {
  const f = fixture();
  assert.throws(() => f.start({ url: 'https://localhost:8545' }), /Invalid reserve WebSocket/);
  assert.throws(() => f.start({ url: 'ws://localhost:8545/#fragment' }), /Invalid reserve WebSocket/);
  assert.equal(f.sockets.length, 1);
  f.stop();
});

test('native WebSocket transport connects to a disposable chain and wakes on a mined block', { timeout: 15_000 }, async () => {
  const server = await network.createServer(undefined, '127.0.0.1', 0);
  let stop, provider, deadline;
  try {
    const { port } = await server.listen();
    provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, undefined, { cacheTimeout: -1 });
    let wake = Promise.withResolvers();
    deadline = setTimeout(() => wake.reject(new Error('WebSocket notification timed out')), 10_000);
    stop = startReserveEventListener({ url: `ws://127.0.0.1:${port}`, chainId: 80002, distributorAddress: distributor }, () => wake.resolve());
    await wake.promise;
    wake = Promise.withResolvers();
    await provider.send('evm_mine', []);
    await wake.promise;
  } finally { clearTimeout(deadline); stop?.(); provider?.destroy(); await server.close(); }
});
