import { assertSameOrigin, requireUser, rateLimit } from "../../../utils/auth";
import { connectedAddress } from "../../../utils/external-wallet";
import { db } from "../../../utils/database";

export default defineEventHandler(async event => {
  assertSameOrigin(event);
  const user = await requireUser(event);
  await connectedAddress(user.id);
  await rateLimit(event, `reserve-cancel:${user.id}`, 30);
  const body = await readBody(event);
  const cancelled = await db().one(`UPDATE external_wallet_operations
    SET status='failed',payload=payload || '{"cancelled":true}'::JSONB,updated_at=$3
    WHERE id=$1 AND user_id=$2 AND kind IN ('reserve_deposit','reserve_refund')
      AND status='awaiting_signature' AND transaction_hash IS NULL RETURNING id`, String(body?.id ?? ""), user.id, new Date().toISOString());
  if (!cancelled) throw createError({ statusCode: 409, statusMessage: "Only an unsigned reserve request can be dismissed." });
  return { dismissed: true };
});
