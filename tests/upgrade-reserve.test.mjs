import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { network } from 'hardhat';
import { BrowserProvider, ContractFactory, Transaction, Wallet, ZeroAddress, ZeroHash, id, parseEther, toBeHex } from 'ethers';
import { compileContracts } from '../scripts/lib/compile-contracts.mjs';
import { deployReserve } from '../scripts/lib/reserve-deployment.mjs';
import { ReferralChainClient, uplineHash } from '../server/lib/referral-chain.ts';
import { distributorApprovalCalls, prepareReserveCall, reserveStatus, verifyReserveAction } from '../server/lib/upgrade-reserve.ts';

const artifacts = compileContracts({ includeTests: true, includeReserve: true });
async function fixture(decimals = 6) {
  const connection = await network.create();
  const provider = new BrowserProvider(connection.provider, undefined, { cacheTimeout: -1 }); provider.pollingInterval = 10;
  const owner = await provider.getSigner(0), buyer = await provider.getSigner(1), stranger = await provider.getSigner(2);
  const member = await buyer.getAddress(), authority = Wallet.createRandom(), fee = await stranger.getAddress();
  const deploy = async (name, args) => {
    const contract = await new ContractFactory(artifacts[name].abi, artifacts[name].bytecode, owner).deploy(...args);
    await contract.waitForDeployment(); return contract;
  };
  const token = await deploy('TestPaymentToken', [decimals]);
  const distributor = await deploy('ReferralDistributor', [await token.getAddress(), await owner.getAddress(), fee, authority.address]);
  const reserve = await deploy('UpgradeReserve', [await distributor.getAddress()]);
  const config = { rpcUrl: 'http://127.0.0.1:8545', contractAddress: await distributor.getAddress(), tokenAddress: await token.getAddress(), reserveAddress: await reserve.getAddress(), authorityPrivateKey: authority.privateKey, minConfirmations: 1 };
  const client = new ReferralChainClient(config, provider), unit = 10n ** BigInt(decimals);
  const uplines = Array(18).fill(ZeroAddress);
  await (await token.mint(member, 100n * unit)).wait();
  await provider.send('hardhat_setBalance', [authority.address, toBeHex(parseEther('100'))]);
  async function payload(level, automatic = true) {
    const block = await provider.getBlock('latest');
    const quote = { id: id(`reserve-${Math.random()}`), buyer: member, level, previousLevel: level - 1, uplinesHash: uplineHash(uplines),
      feeRecipient: fee, configNonce: '0', deadline: block.timestamp + 3600, matrixCycle: automatic ? id(`completion-${Math.random()}`) : ZeroHash,
      sponsor: ZeroAddress, qualifiedMask: 0, sponsorExempt: true };
    return { createdBlock: block.number, quote, uplines, recipients: uplines.map(() => ({ userId: null, reason: 'missing_upline' })), signature: await client.sign(quote) };
  }
  async function buy(level) {
    const p = await payload(level, false);
    const price = await distributor.priceForLevel(level), allowance = await token.allowance(member, config.contractAddress);
    if (allowance < price) {
      if (allowance > 0n) await (await token.connect(buyer).approve(config.contractAddress, 0)).wait();
      await (await token.connect(buyer).approve(config.contractAddress, price)).wait();
    }
    await (await distributor.connect(buyer).purchase(p.quote, p.uplines, p.signature)).wait();
  }
  async function deposit(amount, level = 2) {
    await (await token.connect(buyer).approve(config.reserveAddress, amount)).wait();
    return (await reserve.connect(buyer).deposit(level, amount)).wait();
  }
  await buy(1);
  return { connection, provider, owner, buyer, stranger, member, fee, token, distributor, reserve, config, client, unit, payload, buy, deposit,
    close: async () => { provider.destroy(); await connection.close(); } };
}

test('a full reserve upgrades the original member with no wallet funds and verifies/replays through the existing outbox', async () => {
  const f = await fixture();
  try {
    await f.deposit(20n * f.unit);
    const remaining = await f.token.balanceOf(f.member);
    await (await f.token.connect(f.buyer).transfer(f.fee, remaining)).wait();
    await (await f.token.connect(f.buyer).approve(f.config.contractAddress, 20n * f.unit)).wait();
    const p = await f.payload(2);
    const batch = await f.client.prepareAutoUpgrade(p, 6);
    assert.deepEqual(p.reserveFunding, { address: f.config.reserveAddress, amount: String(20n * f.unit) });
    assert.equal(Transaction.from(batch[0].raw).to, f.config.reserveAddress);
    await f.client.broadcast(batch[0].raw, p.reserveFunding.address);
    const result = await f.client.verifyPurchase(batch[0].hash, p);
    assert.equal(result.status, 'confirmed'); assert.equal(result.allocations.length, 19);
    assert.equal(await f.distributor.levelOf(f.member), 2n);
    assert.equal(await f.token.balanceOf(f.member), 0n);
    assert.equal(await f.reserve.totalReserved(), 0n);
    assert.equal(await f.distributor.upgradedCycles(p.quote.matrixCycle), true);
    await f.client.broadcast(batch[0].raw, p.reserveFunding.address);
    assert.equal((await f.client.verifyPurchase(null, p)).status, 'confirmed');
    const recovered = new ReferralChainClient({ ...f.config, reserveAddress: undefined }, f.provider);
    assert.equal((await recovered.verifyPurchase(batch[0].hash, p)).status, 'confirmed');
    await assert.rejects(recovered.verifyPurchase(batch[0].hash, { ...p, reserveFunding: undefined }), /authorization/);
    await assert.rejects(f.reserve.fundUpgrade(p.quote, p.uplines, p.signature));
  } finally { await f.close(); }
});

for (const decimals of [6, 18]) test(`partial ${decimals}-decimal savings combine with wallet funds and rollback on failed upgrades`, async () => {
  const f = await fixture(decimals);
  try {
    const amount = 5n * f.unit;
    await f.deposit(amount);
    const p = await f.payload(2), balance = await f.token.balanceOf(f.member);
    // No distributor allowance: sending the reserve to the member must revert too.
    await assert.rejects(f.reserve.connect(f.stranger).fundUpgrade(p.quote, p.uplines, p.signature));
    assert.equal(await f.reserve.reserved(f.member, 2), amount);
    assert.equal(await f.reserve.totalReserved(), amount);
    assert.equal(await f.token.balanceOf(f.member), balance);
    assert.equal(await f.distributor.upgradedCycles(p.quote.matrixCycle), false);
    await (await f.token.connect(f.buyer).approve(f.config.contractAddress, 20n * f.unit)).wait();
    await (await f.token.setBlocked(f.fee)).wait();
    await assert.rejects(f.reserve.fundUpgrade(p.quote, p.uplines, p.signature));
    assert.equal(await f.reserve.reserved(f.member, 2), amount);
    await (await f.token.setBlocked(ZeroAddress)).wait();
    await (await f.reserve.connect(f.stranger).fundUpgrade(p.quote, p.uplines, p.signature)).wait();
    assert.equal(await f.token.balanceOf(f.member), balance - 15n * f.unit);
    assert.equal(await f.reserve.reserved(f.member, 2), 0n);
  } finally { await f.close(); }
});

test('deposits cannot be overfunded, stolen, spent with forged quotes or refunded before owning the target', async () => {
  const f = await fixture();
  try {
    await f.deposit(5n * f.unit);
    await assert.rejects(f.deposit(16n * f.unit));
    await assert.rejects(f.reserve.connect(f.buyer).deposit(1, 1));
    await assert.rejects(f.reserve.connect(f.buyer).deposit(16, 1));
    await assert.rejects(f.reserve.connect(f.buyer).refund(2));
    await assert.rejects(f.reserve.connect(f.stranger).refund(2));
    const p = await f.payload(2);
    await (await f.token.connect(f.buyer).approve(f.config.contractAddress, 20n * f.unit)).wait();
    await assert.rejects(f.reserve.fundUpgrade({ ...p.quote, buyer: f.fee }, p.uplines, p.signature));
    await assert.rejects(f.reserve.fundUpgrade({ ...p.quote, id: id('forged') }, p.uplines, p.signature));
    const manual = await f.payload(2, false);
    await assert.rejects(f.reserve.fundUpgrade(manual.quote, manual.uplines, manual.signature));
    assert.equal(await f.reserve.reserved(f.member, 2), 5n * f.unit);
    await f.buy(2);
    const before = await f.token.balanceOf(f.member);
    await (await f.reserve.connect(f.buyer).refund(2)).wait();
    assert.equal(await f.token.balanceOf(f.member), before + 5n * f.unit);
    assert.equal(await f.reserve.totalReserved(), 0n);
    await assert.rejects(f.reserve.connect(f.buyer).refund(2));
    await assert.rejects(f.deposit(f.unit, 2));
  } finally { await f.close(); }
});

test('reserve planning supports zero-first approvals, exact receipt checks, refundable balances and wallet-only rebirths', async () => {
  const f = await fixture();
  try {
    await (await f.token.setZeroFirst(true)).wait();
    await (await f.token.connect(f.buyer).approve(f.config.reserveAddress, 1)).wait();
    const plan = await prepareReserveCall(f.client, f.member, 'reserve_deposit', 2, '2.5');
    assert.deepEqual(plan.approvals.map(row => row.stage), ['approval_reset', 'approval']);
    for (const call of plan.approvals) await (await f.buyer.sendTransaction({ to: call.to, data: call.data })).wait();
    const tx = await f.buyer.sendTransaction({ to: plan.call.to, data: plan.call.data }); await tx.wait();
    assert.equal((await verifyReserveAction(f.client, tx.hash, plan.call, 'reserve_deposit', 2, plan.units)).status, 'confirmed');
    await assert.rejects(verifyReserveAction(f.client, tx.hash, plan.call, 'reserve_deposit', 2, '1'), /receipt/);
    const status = await reserveStatus(f.client, f.member);
    assert.equal(status.levels[0].amount, '2.5'); assert.equal(status.levels[0].refundable, false);
    const approvals = await distributorApprovalCalls(f.client, f.member, 2);
    assert.equal(approvals.length, 1);
    for (const call of approvals) await (await f.buyer.sendTransaction({ to: call.to, data: call.data })).wait();
    const rebirth = await f.payload(1); rebirth.quote.previousLevel = 1; rebirth.rebirth = true; rebirth.signature = await f.client.sign(rebirth.quote);
    const batch = await f.client.prepareAutoUpgrade(rebirth, 6);
    assert.equal(rebirth.reserveFunding, undefined); assert.equal(Transaction.from(batch[0].raw).to, f.config.contractAddress);
    await f.buy(2);
    assert.equal((await reserveStatus(f.client, f.member)).levels[0].refundable, true);
    const refund = await prepareReserveCall(f.client, f.member, 'reserve_refund', 2);
    const returned = await f.buyer.sendTransaction({ to: refund.call.to, data: refund.call.data }); await returned.wait();
    assert.equal((await verifyReserveAction(f.client, returned.hash, refund.call, 'reserve_refund', 2, refund.units)).status, 'confirmed');
  } finally { await f.close(); }
});

test('reserve deployment previews without transactions and resumes one persisted deployment without replacing the distributor', async () => {
  const f = await fixture();
  const root = await fs.mkdtemp(path.join(process.cwd(), '.data/reserve-deployment-test-'));
  try {
    const deployer = Wallet.createRandom();
    await f.provider.send('hardhat_setBalance', [deployer.address, toBeHex(parseEther('100'))]);
    const original = `NUXT_REFERRAL_CONTRACT_ADDRESS=${f.config.contractAddress}\nNUXT_EVM_TOKEN_ADDRESS=${f.config.tokenAddress}\n`;
    await fs.writeFile(path.join(root, '.env'), original);
    const env = { NUXT_EVM_CHAIN_ID: '80002', NUXT_EVM_TOKEN_ADDRESS: f.config.tokenAddress, NUXT_REFERRAL_CONTRACT_ADDRESS: f.config.contractAddress, REFERRAL_DEPLOYER_PRIVATE_KEY: deployer.privateKey, NUXT_REFERRAL_MIN_CONFIRMATIONS: '1', RESERVE_MAX_DEPLOYMENT_COST_POL: '10' };
    const options = { env, provider: f.provider, root, artifact: artifacts.UpgradeReserve };
    assert.equal((await deployReserve(options)).broadcast, false);
    assert.equal(await f.provider.getTransactionCount(deployer.address), 0);
    assert.equal(await fs.readFile(path.join(root, '.env'), 'utf8'), original);
    const deployed = await deployReserve({ ...options, broadcast: true });
    assert.equal(deployed.confirmed, true);
    const verified = execFileSync(process.execPath, [path.join(process.cwd(), 'scripts/verify-reserve.mjs'), '--dry-run'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, ...env, NUXT_REFERRAL_RESERVE_ADDRESS: deployed.reserveAddress },
    });
    assert.match(verified, /verification inputs validated/);
    assert.equal(await f.distributor.levelOf(f.member), 1n);
    const resumed = await deployReserve({ ...options, env: { ...env, NUXT_REFERRAL_RESERVE_ADDRESS: deployed.reserveAddress }, broadcast: true });
    assert.equal(resumed.transactionHash, deployed.transactionHash);
    assert.equal(await f.provider.getTransactionCount(deployer.address), 1);
    assert.match(await fs.readFile(path.join(root, '.env'), 'utf8'), /NUXT_REFERRAL_RESERVE_ADDRESS=0x/);
  } finally {
    await f.close();
    if (path.dirname(root) !== path.join(process.cwd(), '.data') || !path.basename(root).startsWith('reserve-deployment-test-')) throw new Error('Unexpected test directory');
    await fs.rm(root, { recursive: true, force: true });
  }
});
