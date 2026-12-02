import { requireUser } from "../../../utils/auth";
import { evmWalletFor } from "../../../utils/evm-wallet";
import { requireChainClient } from "../../../utils/referral-chain";
import { reserveStatus } from "../../../lib/upgrade-reserve";

export default defineEventHandler(async event => {
  const user = await requireUser(event);
  const wallet = await evmWalletFor(user.id);
  if (!wallet) throw createError({ statusCode: 409, statusMessage: "Link a token wallet first." });
  try { return await reserveStatus(requireChainClient(), wallet.address); }
  catch { throw createError({ statusCode: 503, statusMessage: "Upgrade reserve is unavailable. Please try again." }); }
});
