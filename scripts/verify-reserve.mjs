import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';
import { AbiCoder, FetchRequest, JsonRpcProvider, Transaction, getAddress, getCreateAddress, keccak256, toUtf8Bytes } from 'ethers';
import { polygonNetwork } from '../shared/evm-wallet.ts';
import { EtherscanVerifier, safeVerificationMessage } from './lib/referral-verification.mjs';

const apiKey = process.env.ETHERSCAN_API_KEY || process.env.NUXT_EVM_EXPLORER_API_KEY || '';
let provider;
try {
  if (process.argv.slice(2).some(arg => arg !== '--dry-run')) throw new Error('Usage: reserve verify -- [--dry-run]');
  const network = polygonNetwork(process.env.NUXT_EVM_CHAIN_ID || process.env.NUXT_PUBLIC_CHAIN_ID);
  const distributor = getAddress(process.env.NUXT_REFERRAL_CONTRACT_ADDRESS || ''), address = getAddress(process.env.NUXT_REFERRAL_RESERVE_ADDRESS || '');
  const base = path.join('.data/contracts/upgrade-reserve', `${network.chainId}-${distributor}`);
  const directory = [path.join(base, 'v2'), base].find(candidate => {
    try { return getAddress(JSON.parse(fs.readFileSync(path.join(candidate, 'deployment-progress.json'), 'utf8')).transaction.address) === address; }
    catch { return false; }
  });
  if (!directory) throw new Error('No matching reserve deployment record. Preserve the original deployment files.');
  const progress = JSON.parse(fs.readFileSync(path.join(directory, 'deployment-progress.json'), 'utf8'));
  const artifact = JSON.parse(fs.readFileSync(path.join(directory, 'UpgradeReserve.json'), 'utf8'));
  const input = JSON.parse(fs.readFileSync(path.join(directory, 'standard-input.json'), 'utf8'));
  if (artifact.compilerVersion !== solc.version()) throw new Error('Restore the reserve deployment compiler before verification.');
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  if ('0x' + output.contracts?.['contracts/UpgradeReserve.sol']?.UpgradeReserve?.evm?.bytecode?.object !== artifact.bytecode) throw new Error('Reserve verification bytecode mismatch.');
  const args = AbiCoder.defaultAbiCoder().encode(['address'], [distributor]).slice(2);
  const tx = Transaction.from(progress.transaction.raw);
  if (tx.chainId !== BigInt(network.chainId) || tx.to !== null || tx.hash !== progress.transaction.hash || tx.data !== artifact.bytecode + args
    || getCreateAddress({ from: tx.from, nonce: tx.nonce }) !== address) throw new Error('Saved reserve deployment does not match configuration.');
  const job = { name: 'UpgradeReserve', address, input, compilerVersion: 'v' + artifact.metadata.compiler.version, contractName: 'contracts/UpgradeReserve.sol:UpgradeReserve', constructorArguments: args };
  if (process.argv.includes('--dry-run')) console.log('Reserve verification inputs validated. No explorer requests or transactions were sent.');
  else {
    const request = new FetchRequest(process.env.NUXT_EVM_RPC_URL || network.rpcUrl); request.timeout = 10000;
    provider = new JsonRpcProvider(request, undefined, { batchMaxCount: 1 });
    if ((await provider.getNetwork()).chainId !== BigInt(network.chainId) || await provider.getCode(address) === '0x') throw new Error('Reserve is not deployed on the configured network.');
    const filename = path.join(directory, 'verification-status.json'), fingerprint = keccak256(toUtf8Bytes(JSON.stringify(job)));
    const previous = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : {};
    const verifier = new EtherscanVerifier({ apiKey, chainId: network.chainId });
    const result = await verifier.verify(job, { guid: previous.fingerprint === fingerprint && previous.status === 'pending' ? previous.guid : undefined,
      onSubmitted(guid) { fs.writeFileSync(filename, JSON.stringify({ fingerprint, status: 'pending', guid }, null, 2) + '\n'); } });
    fs.writeFileSync(filename, JSON.stringify({ fingerprint, ...result }, null, 2) + '\n');
    console.log(`UpgradeReserve ${result.status}: ${network.explorerUrl}/address/${address}#code`);
  }
} catch (error) {
  console.error(error.code ? 'Reserve verification failed. Check deployment records and configuration.' : safeVerificationMessage(error.message, apiKey)); process.exitCode = 1;
} finally { provider?.destroy(); }
