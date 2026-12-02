import { processLedgerReferralUpgrades } from "../utils/compensation";
import { db } from "../utils/database";
import { reconcilePendingChainOperations } from "../utils/referral-chain";
import { reconcilePendingEvmSends } from "../utils/evm-send";
import { reconcileExternalOperations } from "../utils/external-wallet";

export default defineNitroPlugin(nitro => {
  let running = false;
  // Wait for database plugin migrations before the first pass. Pending signed
  // transactions survive restarts and do not require an unlocked wallet.
  async function reconcile() {
    if (running) return;
    running = true;
    try {
      const row = await db().one("SELECT to_regclass('evm_sends') AS name");
      if (row?.name) await Promise.allSettled([
        reconcilePendingChainOperations(), reconcilePendingEvmSends(),
        reconcileExternalOperations(), processLedgerReferralUpgrades(),
      ]);
    } catch { /* Retry on the next tick after database startup or a transient failure. */ }
    finally { running = false; }
  }
  const timer = setInterval(() => { void reconcile(); }, 2_000);
  timer.unref();
  nitro.hooks.hook("close", () => clearInterval(timer));
});
