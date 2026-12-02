import { assertSameOrigin, requireUser, rateLimit } from "../../../utils/auth";
import { connectedAddress } from "../../../utils/external-wallet";
import { requireChainClient } from "../../../utils/referral-chain";
import { distributorApprovalCalls } from "../../../lib/upgrade-reserve";

export default defineEventHandler(async event => {
  assertSameOrigin(event);
  const user = await requireUser(event);
  await rateLimit(event, `reserve-approval:${user.id}`, 30);
  const body = await readBody(event);
  try { return { calls: await distributorApprovalCalls(requireChainClient(), await connectedAddress(user.id), body?.level) }; }
  catch { throw createError({ statusCode: 400, statusMessage: "Automatic upgrade approval is unavailable for this level." }); }
});
