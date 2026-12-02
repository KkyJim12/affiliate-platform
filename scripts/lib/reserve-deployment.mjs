import fs from 'node:fs';
import path from 'node:path';
import { AbiCoder, Contract, ContractFactory, FetchRequest, JsonRpcProvider, Transaction, Wallet, formatEther, getAddress, getCreateAddress, keccak256, parseEther, toUtf8Bytes } from 'ethers';
import { compileContracts } from './compile-contracts.mjs';
import { polygonNetwork } from '../../shared/evm-wallet.ts';
import { POLYGON_USDT } from './mainnet-deployment.mjs';

export async function deployReserve({ broadcast = false, previousReserve, env = process.env, provider: suppliedProvider, root = process.cwd(), artifact: suppliedArtifact } = {}) {
  const network = polygonNetwork(env.NUXT_EVM_CHAIN_ID || env.NUXT_PUBLIC_CHAIN_ID);
  if (env.NUXT_PUBLIC_CHAIN_ID && Number(env.NUXT_PUBLIC_CHAIN_ID) !== network.chainId) throw new Error('Public and server chain IDs must match.');
  const distributor = getAddress(env.NUXT_REFERRAL_CONTRACT_ADDRESS || '');
  const tokenAddress = getAddress(env.NUXT_EVM_TOKEN_ADDRESS || '');
  if (network.chainId === 137 && tokenAddress !== POLYGON_USDT) throw new Error('Mainnet reserve requires the existing canonical USDT token.');
  const confirmations = Number(env.NUXT_REFERRAL_MIN_CONFIRMATIONS || (network.chainId === 137 ? 3 : 2));
  if (!Number.isSafeInteger(confirmations) || confirmations < (network.chainId === 137 ? 2 : 1) || confirmations > 100) throw new Error('Invalid reserve confirmation policy.');
  const directory = path.join(root, '.data/contracts/upgrade-reserve', `${network.chainId}-${distributor}`, 'v2');
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, 'deployment.lock');
  let locked = false, provider;
  try {
    if (broadcast) {
      const descriptor = fs.openSync(lock, 'wx', 0o600); locked = true;
      fs.closeSync(descriptor);
    }
    const filename = path.join(directory, 'deployment-progress.json');
    let progress = fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, 'utf8')) : null;
    const request = new FetchRequest(env.NUXT_EVM_RPC_URL || network.rpcUrl); request.timeout = 10000;
    provider = suppliedProvider ?? new JsonRpcProvider(request, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
    if ((await provider.getNetwork()).chainId !== BigInt(network.chainId)) throw new Error('Reserve RPC chain does not match configuration.');
    const old = new Contract(distributor, ['function distributionVersion() view returns(uint256)', 'function paymentToken() view returns(address)'], provider);
    const version = await old.distributionVersion();
    if (version !== 5n) throw new Error(`Configured distributor ${distributor} reports version ${version}; UpgradeReserve requires version 5. Deploy or select a version-5 distributor first and set NUXT_REFERRAL_CONTRACT_ADDRESS to its address. ${network.chainId === 80002 ? 'Preview an Amoy replacement with: npm.cmd run contracts:deploy -- --replace-distributor. ' : ''}Retrying reserve deployment cannot change the existing distributor version.`);
    const actualToken = getAddress(await old.paymentToken());
    if (actualToken !== tokenAddress) throw new Error(`Distributor payment token is ${actualToken}, but NUXT_EVM_TOKEN_ADDRESS is ${tokenAddress}. Configure the distributor's actual payment token before deploying the reserve.`);
    const artifact = suppliedArtifact ?? compileContracts({ distributorOnly: true, includeReserve: true }).UpgradeReserve;
    if (!env.REFERRAL_DEPLOYER_PRIVATE_KEY) throw new Error('Set REFERRAL_DEPLOYER_PRIVATE_KEY to preview the gas cost or deploy.');
    const wallet = new Wallet(env.REFERRAL_DEPLOYER_PRIVATE_KEY, provider);
    const replaces = progress?.replaces ?? (previousReserve ? getAddress(previousReserve) : null);
    if (previousReserve && getAddress(previousReserve) !== replaces) throw new Error('Replacement address differs from the saved reserve plan.');
    const fingerprint = { chainId: network.chainId, distributor, tokenAddress, deployer: wallet.address, bytecodeHash: keccak256(artifact.bytecode), replaces };
    if (progress && Object.entries(fingerprint).some(([key, value]) => progress[key] !== value)) throw new Error('Saved reserve deployment differs from this build/configuration. Preserve its records and resolve the mismatch.');
    const deployment = await new ContractFactory(artifact.abi, artifact.bytecode, wallet).getDeployTransaction(distributor);
    let pending = progress?.transaction;
    let previousReserved = 0n;
    if (env.NUXT_REFERRAL_RESERVE_ADDRESS && (!pending || getAddress(env.NUXT_REFERRAL_RESERVE_ADDRESS) !== getAddress(pending.address))) {
      if (!replaces || getAddress(env.NUXT_REFERRAL_RESERVE_ADDRESS) !== replaces) throw new Error('A reserve is already configured. To replace only the reserve, pass --previous-reserve <current reserve address>.');
      const previous = new Contract(replaces, ['function totalReserved() view returns(uint256)', 'function distributor() view returns(address)', 'function paymentToken() view returns(address)'], provider);
      if (getAddress(await previous.distributor()) !== distributor || getAddress(await previous.paymentToken()) !== tokenAddress) throw new Error('Previous reserve does not match the existing distributor/token.');
      previousReserved = await previous.totalReserved();
      if (broadcast && previousReserved > 0n) throw new Error('The previous reserve still holds member deposits. Resolve those deposits before changing its configured address.');
    }
    if (pending) {
      const tx = Transaction.from(pending.raw);
      if (tx.to !== null || tx.chainId !== BigInt(network.chainId) || tx.from !== wallet.address || tx.hash !== pending.hash || tx.data !== deployment.data
        || getCreateAddress({ from: wallet.address, nonce: tx.nonce }) !== pending.address) throw new Error('Saved reserve transaction does not match the deployment.');
    }
    const receipt = pending ? await provider.getTransactionReceipt(pending.hash) : null;
    const fees = await provider.getFeeData(), balance = await provider.getBalance(wallet.address);
    const fee = fees.maxFeePerGas ?? fees.gasPrice;
    if (!fee) throw new Error('Reserve deployment gas price is unavailable.');
    const gasLimit = pending ? Transaction.from(pending.raw).gasLimit : (await provider.estimateGas({ ...deployment, from: wallet.address })) * 120n / 100n;
    const gasCap = pending ? (Transaction.from(pending.raw).maxFeePerGas ?? Transaction.from(pending.raw).gasPrice) : fee * 115n / 100n;
    const budget = gasLimit * gasCap;
    const ceiling = parseEther(env.RESERVE_MAX_DEPLOYMENT_COST_POL || '1');
    const plan = { ...fingerprint, reserveVersion: 2, previousReserved: previousReserved.toString(), broadcast: false, deploys: ['UpgradeReserve'], gasBudgetPol: formatEther(budget), funded: balance >= budget, withinGasLimit: ceiling > 0n && budget <= ceiling };
    fs.writeFileSync(path.join(directory, 'deployment-plan.json'), JSON.stringify(plan, null, 2) + '\n');
    // Separate artifacts preserve the distributor's original verification records.
    fs.writeFileSync(path.join(directory, 'UpgradeReserve.json'), JSON.stringify(artifact, null, 2) + '\n');
    fs.writeFileSync(path.join(directory, 'constructor-args.txt'), AbiCoder.defaultAbiCoder().encode(['address'], [distributor]).slice(2) + '\n');
    const sources = {};
    for (const [name, expected] of Object.entries(artifact.metadata.sources)) {
      const base = path.resolve(name.startsWith('@openzeppelin/') ? 'node_modules' : '.');
      const filename = path.resolve(base, name);
      if (!filename.startsWith(base + path.sep)) throw new Error('Invalid reserve verification source path.');
      const content = fs.readFileSync(filename, 'utf8');
      if (keccak256(toUtf8Bytes(content)) !== expected.keccak256) throw new Error('Reserve source differs from its build.');
      sources[name] = { content };
    }
    const { compilationTarget, ...settings } = artifact.metadata.settings;
    settings.outputSelection = { '*': { '*': ['abi', 'evm.bytecode.object'] } };
    fs.writeFileSync(path.join(directory, 'standard-input.json'), JSON.stringify({ language: 'Solidity', sources, settings }, null, 2) + '\n');
    if (!broadcast) return plan;
    if (!receipt && (!plan.funded || !plan.withinGasLimit)) throw new Error('Fund the deployer or review RESERVE_MAX_DEPLOYMENT_COST_POL before broadcasting.');
    if (!pending) {
      const nonce = await provider.getTransactionCount(wallet.address, 'pending');
      if (nonce !== await provider.getTransactionCount(wallet.address, 'latest')) throw new Error('Wait for the deployer outstanding transactions before deploying.');
      const tx = await wallet.populateTransaction({ ...deployment, nonce, gasLimit, ...(fees.maxFeePerGas ? { type: 2, maxFeePerGas: gasCap, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n } : { type: 0, gasPrice: gasCap }) });
      const raw = await wallet.signTransaction(tx);
      pending = { raw, hash: keccak256(raw), address: getCreateAddress({ from: wallet.address, nonce }), nonce };
      progress = { ...fingerprint, transaction: pending };
      fs.writeFileSync(filename, JSON.stringify(progress, null, 2) + '\n', { mode: 0o600 });
    }
    if (!receipt) {
      try { await provider.broadcastTransaction(pending.raw); }
      catch { if (!await provider.getTransaction(pending.hash)) throw new Error('Reserve broadcast is indeterminate. Retry the same command; signed bytes are saved.'); }
    }
    const confirmed = receipt && await receipt.confirmations() >= confirmations ? receipt : await provider.waitForTransaction(pending.hash, confirmations, 120000);
    if (!confirmed) throw new Error('Reserve deployment is pending. Retry the same command.');
    if (confirmed.status !== 1 || await provider.getCode(pending.address) === '0x') throw new Error('Reserve deployment reverted. Inspect the saved transaction.');
    const reserve = new Contract(pending.address, artifact.abi, provider);
    if (await reserve.reserveVersion() !== 2n || getAddress(await reserve.distributor()) !== distributor || getAddress(await reserve.paymentToken()) !== tokenAddress) throw new Error('Deployed reserve does not match configuration.');
    const envFile = path.join(root, network.chainId === 137 ? '.env.mainnet' : '.env');
    let source = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    source = /^NUXT_REFERRAL_RESERVE_ADDRESS=.*$/m.test(source)
      ? source.replace(/^NUXT_REFERRAL_RESERVE_ADDRESS=[^\r\n]*/m, () => `NUXT_REFERRAL_RESERVE_ADDRESS=${pending.address}`)
      : `${source}${source && !source.endsWith('\n') ? newline : ''}NUXT_REFERRAL_RESERVE_ADDRESS=${pending.address}${newline}`;
    fs.writeFileSync(envFile, source, { mode: 0o600 });
    const result = { ...fingerprint, reserveAddress: pending.address, transactionHash: pending.hash, confirmed: true };
    fs.writeFileSync(path.join(directory, 'deployment-result.json'), JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally { if (locked) fs.unlinkSync(lock); if (!suppliedProvider) provider?.destroy(); }
}
