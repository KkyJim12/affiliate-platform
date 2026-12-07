import { processLedgerReferralUpgrades } from "../utils/compensation";
import { db } from "../utils/database";
import { reconcilePendingChainOperations } from "../utils/referral-chain";
import { reconcilePendingEvmSends } from "../utils/evm-send";
import { reconcileExternalOperations } from "../utils/external-wallet";
import { startReserveEventListener } from "../lib/reserve-event-listener";
import { appNetwork } from "../utils/network";

export default defineNitroPlugin(nitro => {
  let running = false;
  let rerun = false;
  let closed = false;
  // Wait for database plugin migrations before the first pass. Pending signed
  // transactions survive restarts and do not require an unlocked wallet.
  async function reconcile(fromEvent = false) {
    if (closed) return;
    if (running) {
      if (fromEvent) rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        try {
          const row = await db().one("SELECT to_regclass('evm_sends') AS name");
          if (row?.name) await Promise.allSettled([
            reconcilePendingChainOperations(), reconcilePendingEvmSends(),
            reconcileExternalOperations(), processLedgerReferralUpgrades(),
          ]);
        } catch { /* Retry after database startup or a transient failure. */ }
      } while (rerun && !closed);
    }
    finally { running = false; }
  }
  const config = useRuntimeConfig();
  let stopListener: (() => void) | undefined;
  if (config.evm.wsRpcUrl && config.referral.reserveAddress && config.referral.contractAddress
    && config.referral.paymentMode === "contract") {
    try {
      stopListener = startReserveEventListener({ url: config.evm.wsRpcUrl, chainId: appNetwork().chainId,
        distributorAddress: config.referral.contractAddress }, () => { void reconcile(true); });
    } catch { console.warn("Reserve WebSocket listener could not start; polling recovery remains active. Check NUXT_EVM_WS_RPC_URL and the configured network."); }
  }
  const timer = setInterval(() => { void reconcile(); }, 2_000);
  timer.unref();
  nitro.hooks.hook("close", () => {
    closed = true;
    stopListener?.();
    clearInterval(timer);
  });
});
