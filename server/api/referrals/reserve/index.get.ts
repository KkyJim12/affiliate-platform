import { requireUser } from "../../../utils/auth";
import { evmWalletFor } from "../../../utils/evm-wallet";
import { requireChainClient } from "../../../utils/referral-chain";
import { reserveStatus } from "../../../lib/upgrade-reserve";
import { referralProgram } from "../../../utils/referral";
import { db } from "../../../utils/database";

export default defineEventHandler(async event => {
  const user = await requireUser(event);
  const wallet = await evmWalletFor(user.id);
  if (!wallet) throw createError({ statusCode: 409, statusMessage: "Link a token wallet first." });
  try {
    const program = await referralProgram(user.id);
    const status = await reserveStatus(requireChainClient(), wallet.address, program.currentLevel);
    if (status.automation && status.address) {
      const counts = await db().one<{ queued: number; pending: number }>(`SELECT
        COUNT(*) FILTER (WHERE status='queued') AS queued, COUNT(*) FILTER (WHERE status='pending') AS pending
        FROM referral_reserve_collections WHERE user_id=$1 AND lower(reserve_address)=lower($2)`, user.id, status.address);
      Object.assign(status.automation, counts);
    }
    return status;
  }
  catch { throw createError({ statusCode: 503, statusMessage: "Upgrade reserve is unavailable. Please try again." }); }
});
