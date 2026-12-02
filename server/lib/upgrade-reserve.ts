import { Contract, Interface, ZeroAddress, formatUnits, getAddress, parseUnits } from "ethers";
import { upgradeReserveAbi } from "../../shared/upgrade-reserve.ts";
import type { UpgradeReserveStatus } from "../../shared/upgrade-reserve.ts";
import type { ReferralChainClient } from "./referral-chain.ts";
import { remainingLevelPrice, ledgerScale, programApprovalLimits } from "../../shared/compensation.ts";

export const reserveInterface = new Interface(upgradeReserveAbi);
const approvalInterface = new Interface(["function approve(address,uint256) returns (bool)"]);

export async function distributorApprovalCalls(reader: ReferralChainClient, member: string, level: number) {
  if (!reader.config.reserveAddress || !Number.isInteger(level) || level < 2 || level > 15) throw new Error("Choose a reserve level between 2 and 15.");
  await checkedReserve(reader, reader.config.reserveAddress);
  const price: bigint = await reader.contract.getFunction("priceForLevel")(level);
  const allowance: bigint = await reader.token.getFunction("allowance")(member, reader.config.contractAddress);
  if (allowance >= price) return [];
  const call = (amount: bigint) => ({ from: member, to: getAddress(reader.config.tokenAddress), chainId: reader.chainId, value: "0", gasLimit: "60000",
    data: approvalInterface.encodeFunctionData("approve", [reader.config.contractAddress, amount]) });
  return [...(allowance > 0n ? [call(0n)] : []), call(price)];
}

export async function checkedReserve(reader: ReferralChainClient, address: string) {
  if ((await reader.provider.getNetwork()).chainId !== BigInt(reader.chainId)) throw new Error("Unexpected reserve network.");
  const normalized = getAddress(address);
  if (normalized === ZeroAddress || await reader.provider.getCode(normalized) === "0x") throw new Error("Upgrade reserve is not deployed.");
  const reserve = new Contract(normalized, upgradeReserveAbi, reader.provider);
  const [version, distributor, token] = await Promise.all([reserve.getFunction("reserveVersion")(), reserve.getFunction("distributor")(), reserve.getFunction("paymentToken")()]);
  if (version !== 1n && version !== 2n || getAddress(distributor) !== getAddress(reader.config.contractAddress)
    || getAddress(token) !== getAddress(reader.config.tokenAddress)) throw new Error("Upgrade reserve configuration does not match the distributor.");
  return reserve;
}

/** null means legacy mode; [] means the mandatory program is already authorized. */
export async function requiredPurchaseApprovalCalls(reader: ReferralChainClient, member: string, level: number) {
  if (!reader.config.reserveAddress) return null;
  const reserve = await checkedReserve(reader, reader.config.reserveAddress);
  if (await reserve.getFunction("reserveVersion")() !== 2n) return null;
  const limits = programApprovalLimits(level);
  const decimals: bigint = await reader.token.getFunction("decimals")();
  const multiplier = 10n ** (decimals - 6n);
  const calls: { stage: string; to: string; data: string; gasLimit: bigint }[] = [];
  for (const item of [
    { spender: reader.config.reserveAddress, limit: limits.reserve, stage: "reserve_approval" },
    { spender: reader.config.contractAddress, limit: limits.purchase, stage: "approval" },
  ]) {
    if (item.limit === 0) continue;
    const limit = BigInt(item.limit * ledgerScale) * multiplier;
    const allowance: bigint = await reader.token.getFunction("allowance")(member, item.spender);
    if (allowance >= limit) continue;
    for (const value of allowance > 0n ? [0n, limit] : [limit]) calls.push({
      stage: value === 0n ? `${item.stage}_reset` : item.stage, to: getAddress(reader.config.tokenAddress),
      data: approvalInterface.encodeFunctionData("approve", [item.spender, value]), gasLimit: 60_000n,
    });
  }
  return calls;
}

export async function reserveStatus(reader: ReferralChainClient, member: string, currentLevel?: number): Promise<UpgradeReserveStatus> {
  const address = reader.config.reserveAddress;
  if (!address) return { configured: false, address: null, symbol: "USDT", decimals: 6, levels: [] };
  const reserve = await checkedReserve(reader, address);
  // Read all balances at one block so refunds and upgrades do not mix snapshots.
  const blockTag = await reader.provider.getBlockNumber();
  const [decimals, symbol, owned] = await Promise.all([reader.token.getFunction("decimals")({ blockTag }), reader.token.getFunction("symbol")({ blockTag }), reader.contract.getFunction("levelOf")(member, { blockTag })]);
  const levels = await Promise.all(Array.from({ length: 14 }, async (_, index) => {
    const level = index + 2;
    const [amount, price] = await Promise.all([reserve.getFunction("reserved")(member, level, { blockTag }), reader.contract.getFunction("priceForLevel")(level, { blockTag })]);
    return { level, amount: formatUnits(amount, decimals), price: formatUnits(price, decimals), refundable: amount > 0n && owned >= BigInt(level) };
  }));
  const version: bigint = await reserve.getFunction("reserveVersion")({ blockTag });
  const ownedLevel = Math.max(Number(owned), currentLevel ?? 0);
  const nextLevel = ownedLevel > 0 && ownedLevel < 15 ? ownedLevel + 1 : null;
  const [collectionAllowance, upgradeAllowance] = await Promise.all([
    reader.token.getFunction("allowance")(member, address, { blockTag }),
    reader.token.getFunction("allowance")(member, reader.config.contractAddress, { blockTag }),
  ]);
  const price: bigint = nextLevel ? await reader.contract.getFunction("priceForLevel")(nextLevel, { blockTag }) : 0n;
  const limit = nextLevel ? BigInt(remainingLevelPrice(nextLevel) * ledgerScale) * 10n ** BigInt(Number(decimals) - 6) : 0n;
  return { configured: true, address: getAddress(address), symbol: String(symbol).slice(0,24), decimals: Number(decimals), levels,
    automation: { supported: version === 2n, nextLevel, installment: formatUnits(price / 8n, decimals), approvalLimit: formatUnits(limit, decimals),
      collectionApproved: collectionAllowance >= price / 8n && price > 0n, upgradeApproved: upgradeAllowance >= price && price > 0n, queued: 0, pending: 0 } };
}

export async function automaticReserveApprovalCalls(reader: ReferralChainClient, member: string, nextLevel: number) {
  if (!reader.config.reserveAddress || !Number.isInteger(nextLevel) || nextLevel < 2 || nextLevel > 15)
    throw new Error("Activate level 1 before enabling automatic upgrades.");
  const reserve = await checkedReserve(reader, reader.config.reserveAddress);
  if (await reserve.getFunction("reserveVersion")() !== 2n) throw new Error("Deploy the automatic reserve before enabling collection.");
  const decimals: bigint = await reader.token.getFunction("decimals")();
  // Finite, disclosed approvals cover the remaining upgrade prices. Rebirths
  // share the distributor allowance and may eventually require renewal.
  const limit = BigInt(remainingLevelPrice(nextLevel) * ledgerScale) * 10n ** (decimals - 6n);
  const calls = [];
  for (const spender of [reader.config.reserveAddress, reader.config.contractAddress]) {
    const allowance: bigint = await reader.token.getFunction("allowance")(member, spender);
    if (allowance >= limit) continue;
    for (const value of allowance > 0n ? [0n, limit] : [limit]) calls.push({ from: member, to: getAddress(reader.config.tokenAddress),
      chainId: reader.chainId, value: "0", gasLimit: "60000", data: approvalInterface.encodeFunctionData("approve", [spender, value]) });
  }
  return calls;
}

export async function prepareReserveCall(reader: ReferralChainClient, member: string, kind: "reserve_deposit" | "reserve_refund", level: number, amount?: unknown) {
  if (!reader.config.reserveAddress) throw new Error("Upgrade reserve is not configured.");
  if (!Number.isInteger(level) || level < 2 || level > 15) throw new Error("Choose a reserve level between 2 and 15.");
  const reserve = await checkedReserve(reader, reader.config.reserveAddress);
  const address = getAddress(reader.config.reserveAddress);
  const [decimals, reserved, owned, price] = await Promise.all([reader.token.getFunction("decimals")(), reserve.getFunction("reserved")(member, level), reader.contract.getFunction("levelOf")(member), reader.contract.getFunction("priceForLevel")(level)]);
  const approvals: { stage: "approval_reset" | "approval"; to: string; data: string; gasLimit: string }[] = [];
  let units: bigint;
  if (kind === "reserve_deposit") {
    if (typeof amount !== "string" || !/^\d{1,9}(\.\d{1,6})?$/.test(amount)) throw new Error("Enter a positive amount with up to 6 decimal places.");
    units = parseUnits(amount, decimals);
    if (units <= 0n || owned >= BigInt(level) || reserved + units > price) throw new Error("Deposit must fit the remaining reserve for an unowned level.");
    const [balance, allowance] = await Promise.all([reader.token.getFunction("balanceOf")(member), reader.token.getFunction("allowance")(member, address)]);
    if (balance < units) throw new Error("Insufficient token balance for this deposit.");
    if (allowance < units) {
      if (allowance > 0n) approvals.push({ stage: "approval_reset", to: reader.config.tokenAddress, data: approvalInterface.encodeFunctionData("approve", [address, 0]), gasLimit: "60000" });
      approvals.push({ stage: "approval", to: reader.config.tokenAddress, data: approvalInterface.encodeFunctionData("approve", [address, units]), gasLimit: "60000" });
    }
  } else {
    if (reserved === 0n || owned < BigInt(level)) throw new Error("A reserve can be refunded after that level is purchased.");
    units = reserved;
  }
  return { approvals, amount: formatUnits(units, decimals), units: units.toString(), level,
    call: { from: member, to: address, value: "0", chainId: reader.chainId, gasLimit: "200000",
      data: reserveInterface.encodeFunctionData(kind === "reserve_deposit" ? "deposit" : "refund", kind === "reserve_deposit" ? [level, units] : [level]) } };
}

export async function verifyReserveAction(reader: ReferralChainClient, hash: string, call: { from: string; to: string; data: string }, kind: "reserve_deposit" | "reserve_refund", level: number, units: string) {
  await checkedReserve(reader, call.to);
  const receipt = await reader.finalizedReceipt(hash);
  if (!receipt) return null;
  const tx = await reader.provider.getTransaction(receipt.hash);
  if (!tx || tx.chainId !== BigInt(reader.chainId) || tx.value !== 0n || !tx.to || getAddress(tx.to) !== getAddress(call.to)
    || getAddress(tx.from) !== getAddress(call.from) || tx.data !== call.data) throw new Error("Reserve transaction does not match its authorization.");
  if (receipt.status !== 1) return { status: "failed" as const, receipt };
  const expected = kind === "reserve_deposit" ? "Deposited" : "Refunded";
  const events = receipt.logs.filter(log => getAddress(log.address) === getAddress(call.to)).flatMap(log => {
    try { const event = reserveInterface.parseLog(log); return event?.name === expected ? [event] : []; } catch { return []; }
  });
  if (events.length !== 1 || getAddress(events[0]!.args.member) !== getAddress(call.from) || Number(events[0]!.args.level) !== level
    || events[0]!.args.amount !== BigInt(units)) throw new Error("Invalid reserve receipt.");
  return { status: "confirmed" as const, receipt };
}
