import { assertSameOrigin, requireUser, rateLimit } from "../../../utils/auth";
import { connectedAddress } from "../../../utils/external-wallet";
import { requireChainClient } from "../../../utils/referral-chain";
import { automaticReserveApprovalCalls, distributorApprovalCalls } from "../../../lib/upgrade-reserve";
import { referralProgram } from "../../../utils/referral";

export default defineEventHandler(async event => {
  assertSameOrigin(event);
  const user = await requireUser(event);
  await rateLimit(event, `reserve-approval:${user.id}`, 30);
  const body = await readBody(event);
  try {
    const reader = requireChainClient(), address = await connectedAddress(user.id);
    if (body?.automatic === true) {
      const program = await referralProgram(user.id);
      return { calls: await automaticReserveApprovalCalls(reader, address, program.nextLevel ?? 0) };
    }
    return { calls: await distributorApprovalCalls(reader, address, body?.level) };
  }
  catch { throw createError({ statusCode: 400, statusMessage: "Automatic upgrade approval is unavailable for this level." }); }
});
