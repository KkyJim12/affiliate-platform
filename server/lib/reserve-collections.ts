import { getAddress } from "ethers";
import { ReferralChainClient } from "./referral-chain.ts";
import { checkedReserve } from "./upgrade-reserve.ts";
import type { ReserveCollectionPayload } from "../../shared/upgrade-reserve.ts";
import type { createDatabase } from "./postgres.ts";

type Database = ReturnType<typeof createDatabase>;
interface CollectionJob {
  id: string; purchase_id: string; user_id: string; member_address: string; source_level: number; target_level: number;
  chain_id: number; contract_address: string; token_address: string; reserve_address: string;
  payload: ReserveCollectionPayload | null; raw_transaction: string | null; transaction_hash: string | null;
  source_hash?: string;
}

/** Called while holding the same cross-instance relayer nonce lock as upgrades. */
export async function processReserveCollections(reader: ReferralChainClient, database: Database) {
  if (await database.one("SELECT id FROM referral_qualification_transactions WHERE status='pending' LIMIT 1")
    || await database.one("SELECT id FROM referral_chain_purchases WHERE signing_mode='automatic' AND status='pending' LIMIT 1")) return;

  async function reconcile(job: CollectionJob) {
    const client = getAddress(job.contract_address) === getAddress(reader.config.contractAddress)
      && getAddress(job.token_address) === getAddress(reader.config.tokenAddress) ? reader
      : new ReferralChainClient({ ...reader.config, chainId: job.chain_id, contractAddress: job.contract_address, tokenAddress: job.token_address });
    try {
      try { await client.broadcast(job.raw_transaction!, job.reserve_address); }
      catch { /* Still inspect receipts: a gas-price replacement may already have mined. */ }
      const result = await client.verifyReserveCollection(job.transaction_hash!, job.payload!);
      if (!result) return false;
      if (result.status === "failed") {
        await database.execute(`UPDATE referral_reserve_collections SET status='queued',payload=NULL,raw_transaction=NULL,
          transaction_hash=NULL,last_error='Collection will retry automatically.',updated_at=CURRENT_TIMESTAMP WHERE id=$1`, job.id);
      } else await database.execute(`UPDATE referral_reserve_collections SET status='confirmed',amount=$2,
        transaction_hash=$3,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1`, job.id, result.amount, result.receipt.hash);
      return true;
    } finally { if (client !== reader) client.provider.destroy(); }
  }

  const pending = await database.one<CollectionJob>("SELECT * FROM referral_reserve_collections WHERE status='pending' LIMIT 1");
  if (pending && !await reconcile(pending)) return;
  const address = reader.config.reserveAddress;
  if (!address) return;
  const reserve = await checkedReserve(reader, address);
  if (await reserve.getFunction("reserveVersion")() !== 2n) return;
  const state = await reader.inspect(undefined, undefined, false);
  if (state.paused) return;
  const started = Number(await reserve.getFunction("deployedAt")());
  // Only confirmed, released last-row entitlements since this reserve was
  // deployed. Registration, pending receipts and held commissions do not count.
  await database.execute(`INSERT INTO referral_reserve_collections
    (id,purchase_id,user_id,member_address,source_level,target_level,chain_id,contract_address,token_address,reserve_address)
    SELECT 'reserve:' || p.id || ':' || $1,p.id,a.recipient_user_id,a.recipient_address,p.level,p.level+1,
      p.chain_id,p.contract_address,p.token_address,$1
    FROM referral_chain_purchases p JOIN referral_chain_allocations a ON a.purchase_id=p.id
    WHERE p.status='confirmed' AND a.status='credited' AND a.kind='direct' AND a.depth=3
      AND a.reason='upline' AND a.recipient_user_id IS NOT NULL AND p.level BETWEEN 1 AND 14
      AND p.block_number >= $2 AND p.chain_id=$3 AND lower(p.contract_address)=lower($4) AND lower(p.token_address)=lower($5)
    ON CONFLICT(purchase_id,reserve_address) DO NOTHING`, getAddress(address), started, reader.chainId, reader.config.contractAddress, reader.config.tokenAddress);

  const jobs = await database.all<CollectionJob>(`SELECT j.*,p.payload->'quote'->>'id' AS source_hash
    FROM referral_reserve_collections j JOIN referral_chain_purchases p ON p.id=j.purchase_id WHERE j.status='queued'
    AND lower(j.reserve_address)=lower($1) AND (j.last_attempt_at IS NULL OR j.last_attempt_at <= CURRENT_TIMESTAMP-INTERVAL '2 seconds')
    ORDER BY j.last_attempt_at NULLS FIRST,j.created_at,j.id LIMIT 20`, address);
  for (const job of jobs) {
    await database.execute("UPDATE referral_reserve_collections SET last_attempt_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=$1", job.id);
    try {
      const access = await database.one("SELECT user_id FROM user_access WHERE user_id=$1 AND status<>'active'", job.user_id);
      if (access) throw new Error("Waiting for an active member account.");
      const program = await database.one<{ level: number }>(`SELECT COALESCE(MAX(level),0) AS level FROM (
        SELECT level FROM referral_purchases WHERE user_id=$1
        UNION ALL SELECT level FROM referral_chain_purchases WHERE user_id=$1 AND status='confirmed' AND rebirth_id IS NULL
        UNION ALL SELECT 1 AS level FROM referral_activations WHERE user_id=$1
      ) paid`, job.user_id);
      const [owned, price, saved, collected]: [bigint, bigint, bigint, boolean] = await Promise.all([
        reader.contract.getFunction("levelOf")(job.member_address), reader.contract.getFunction("priceForLevel")(job.target_level),
        reserve.getFunction("reserved")(job.member_address, job.target_level),
        reserve.getFunction("collected")(job.source_hash!),
      ]);
      if (collected || Number(owned) >= job.target_level || (program?.level ?? 0) >= job.target_level || saved >= price) {
        await database.execute("UPDATE referral_reserve_collections SET status='skipped',last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1", job.id);
        continue;
      }
      const qualified: boolean = await reader.contract.getFunction("commissionQualified")(job.member_address);
      if (!qualified) throw new Error("Waiting for commission qualification.");
      const amount: bigint = price / 8n < price - saved ? price / 8n : price - saved;
      const [balance, allowance] = await Promise.all([
        reader.token.getFunction("balanceOf")(job.member_address), reader.token.getFunction("allowance")(job.member_address, address),
      ]);
      if (allowance < amount) throw new Error("Waiting for automatic reserve approval.");
      if (balance < amount) throw new Error("Waiting for sufficient wallet tokens to lock the commission.");
      const prepared = await reader.prepareReserveCollection(address, job.source_hash!, job.member_address, job.source_level);
      const tx = prepared.transaction;
      // Persist exact signed bytes before broadcast. Indeterminate outcomes never
      // get a new nonce/proof; confirmed reverts alone return to the retry queue.
      await database.execute(`UPDATE referral_reserve_collections SET status='pending',payload=$2,raw_transaction=$3,
        transaction_hash=$4,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1`, job.id, JSON.stringify(prepared.payload), tx.raw, tx.hash);
      const persisted = { ...job, payload: prepared.payload, raw_transaction: tx.raw, transaction_hash: tx.hash };
      if (!await reconcile(persisted)) return;
    } catch (error) {
      // A pending signed transaction continues to reserve the relayer nonce.
      if (await database.one("SELECT id FROM referral_reserve_collections WHERE id=$1 AND status='pending'", job.id)) return;
      const message = error instanceof Error && error.message.startsWith("Waiting for ")
        ? error.message : "Automatic reserve collection will retry when the service is available.";
      await database.execute("UPDATE referral_reserve_collections SET last_error=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1", job.id, message);
    }
  }
}
